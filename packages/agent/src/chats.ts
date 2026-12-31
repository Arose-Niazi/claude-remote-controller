import fs from 'fs';
import path from 'path';
import os from 'os';
import { execFile } from 'child_process';
import { promisify } from 'util';
import type {
  ChatInfo,
  ChatLaunchPayload,
  ChatLaunchResultPayload,
  ChatMessage,
  ChatPermissionMode,
  ChatProject,
} from '@crc/shared';
import { findBinary } from './find-binary.js';
import { getLiveClaudeSessions, isAlive, type LiveClaudeSession } from './claude-live.js';
import { logger } from './logger.js';

// Starts and resumes Claude Code chats with Remote Control on, so they can be
// driven from the Claude app. The app itself can't resume a chat that isn't
// already running on the machine; `claude --bg --resume` can, with no terminal.

const execFileAsync = promisify(execFile);

const CLAUDE_DIR = path.join(os.homedir(), '.claude');
const PROJECTS_DIR = path.join(CLAUDE_DIR, 'projects');
const JOBS_DIR = path.join(CLAUDE_DIR, 'jobs');

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MODES: ChatPermissionMode[] = ['manual', 'acceptEdits', 'auto', 'plan', 'bypassPermissions'];

const CLI_TIMEOUT_MS = 20_000;
const EXIT_TIMEOUT_MS = 8_000;
const REMOTE_TIMEOUT_MS = 20_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- listing ---

// Transcripts run to hundreds of MB. Folder, branch and first message are at the
// start; Claude re-appends title and permission mode near the end as it goes. So
// both ends are enough, and listing stays instant however big the history gets.
const END_BYTES = 64 * 1024;

interface Transcript {
  title: string;
  cwd: string;
  lastActive: number;
  permissionMode?: string;
  gitBranch?: string;
}

function parseLines(text: string): any[] {
  const out: any[] = [];
  for (const line of text.split('\n')) {
    if (!line) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      /* cut off by the byte window */
    }
  }
  return out;
}

function readEnds(file: string): { head: any[]; tail: any[]; mtime: number } {
  const fd = fs.openSync(file, 'r');
  try {
    const { size, mtimeMs } = fs.fstatSync(fd);
    const read = (start: number) => {
      const buf = Buffer.alloc(Math.min(END_BYTES, size - start));
      fs.readSync(fd, buf, 0, buf.length, start);
      return parseLines(buf.toString('utf-8'));
    };
    const head = read(0);
    return { head, tail: size > END_BYTES ? read(size - END_BYTES) : head, mtime: mtimeMs };
  } finally {
    fs.closeSync(fd);
  }
}

/** Text the user typed, or '' for injected context, commands and tool results. */
function typedText(entry: any): string {
  if (entry?.type !== 'user' || entry.isMeta) return '';
  const content = entry.message?.content;
  const texts: unknown[] = Array.isArray(content)
    ? content.filter((b) => b?.type === 'text').map((b) => b.text)
    : [content];
  const text = texts.find((t) => typeof t === 'string' && t.trim() && !t.trimStart().startsWith('<'));
  return typeof text === 'string' ? text.trim().replace(/\s+/g, ' ').slice(0, 120) : '';
}

function readTranscript(file: string): Transcript | null {
  try {
    const { head, tail, mtime } = readEnds(file);
    const last = <T>(pick: (e: any) => T | undefined): T | undefined => {
      for (let i = tail.length - 1; i >= 0; i--) {
        const v = pick(tail[i]);
        if (v) return v;
      }
      return undefined;
    };
    const cwd = head.find((e) => typeof e.cwd === 'string')?.cwd;
    if (!cwd) return null;

    const timestamp = Date.parse(last((e) => e.timestamp as string) || '');
    return {
      cwd,
      title:
        last((e) => (e.type === 'custom-title' ? e.customTitle : undefined)) ||
        last((e) => (e.type === 'ai-title' ? e.aiTitle : undefined)) ||
        head.map(typedText).find(Boolean) ||
        last((e) => typedText(e) || undefined) ||
        '',
      lastActive: Number.isNaN(timestamp) ? mtime : timestamp,
      permissionMode: last((e) => (e.type === 'permission-mode' ? e.permissionMode : undefined)),
      gitBranch: last((e) => e.gitBranch),
    };
  } catch {
    return null; // rotated or unreadable, skip it
  }
}

function transcriptFiles(): string[] {
  const files: string[] = [];
  let dirs: string[] = [];
  try {
    dirs = fs.readdirSync(PROJECTS_DIR);
  } catch {
    return files; // Claude Code has never run here
  }
  for (const dir of dirs) {
    if (dir.startsWith('-private-')) continue; // temp folders
    try {
      for (const f of fs.readdirSync(path.join(PROJECTS_DIR, dir))) {
        if (f.endsWith('.jsonl') && UUID.test(f.slice(0, -6))) {
          files.push(path.join(PROJECTS_DIR, dir, f));
        }
      }
    } catch {
      /* not a directory */
    }
  }
  return files;
}

function toChat(sessionId: string, t: Transcript | null, live?: LiveClaudeSession): ChatInfo {
  return {
    sessionId,
    title: live?.name || t?.title || 'New chat',
    // Where the chat started, which is the folder its transcript is filed under.
    projectPath: t?.cwd || live?.cwd || '',
    state: !live
      ? 'stopped'
      : live.remoteUrl
        ? 'remote'
        : live.background
          ? 'background'
          : 'terminal',
    busy: !!live?.status && live.status !== 'idle',
    background: !!live?.background,
    lastActive: t?.lastActive || live?.updatedAt || 0,
    url: live?.remoteUrl,
    permissionMode: t?.permissionMode,
    gitBranch: t?.gitBranch,
  };
}

function liveById(): Map<string, LiveClaudeSession> {
  return new Map(
    getLiveClaudeSessions()
      .filter((s) => s.sessionId)
      .map((s) => [s.sessionId!, s])
  );
}

const READ_MESSAGES = 30;
const READ_START_BYTES = 512 * 1024;
const READ_MAX_BYTES = 8 * 1024 * 1024;
const READ_MAX_TEXT = 20_000;

/** What was said in one transcript entry. Tool calls, results and injected context are left out. */
function toMessage(entry: any): ChatMessage | null {
  if ((entry?.type !== 'user' && entry?.type !== 'assistant') || entry.isMeta || entry.isSidechain) return null;
  if (entry.isCompactSummary) return null; // filed as the user's, but Claude Code wrote it
  const content = entry.message?.content;
  const text = (Array.isArray(content) ? content.filter((b) => b?.type === 'text').map((b) => b.text) : [content])
    .filter((t) => typeof t === 'string' && t.trim())
    .filter((t) => entry.type === 'assistant' || !t.trimStart().startsWith('<'))
    .join('\n\n')
    .trim();
  if (!text) return null;
  const at = Date.parse(entry.timestamp || '');
  return {
    from: entry.type === 'user' ? 'user' : 'claude',
    text: text.length > READ_MAX_TEXT ? `${text.slice(0, READ_MAX_TEXT)}…` : text,
    at: Number.isNaN(at) ? undefined : at,
  };
}

/** The end of a chat. Reads back from the end of the file, since transcripts can be hundreds of MB. */
export function readChat(sessionId: string): { chat?: ChatInfo; messages: ChatMessage[]; error?: string } {
  const file = transcriptFiles().find((f) => path.basename(f, '.jsonl') === sessionId);
  const live = liveById().get(sessionId);
  if (!file) return live ? { chat: toChat(sessionId, null, live), messages: [] } : { messages: [], error: 'That chat is no longer on this machine.' };

  let messages: ChatMessage[] = [];
  const fd = fs.openSync(file, 'r');
  try {
    const { size } = fs.fstatSync(fd);
    for (let window = READ_START_BYTES; ; window *= 4) {
      const buf = Buffer.alloc(Math.min(window, READ_MAX_BYTES, size));
      fs.readSync(fd, buf, 0, buf.length, size - buf.length);
      messages = parseLines(buf.toString('utf-8')).map(toMessage).filter((m): m is ChatMessage => !!m);
      if (messages.length >= READ_MESSAGES || buf.length === size || buf.length === READ_MAX_BYTES) break;
    }
  } finally {
    fs.closeSync(fd);
  }
  return { chat: toChat(sessionId, readTranscript(file), live), messages: messages.slice(-READ_MESSAGES) };
}

/** Every chat on this machine, running ones included, most recent first. */
export function listChats(): ChatInfo[] {
  const live = liveById();
  const chats: ChatInfo[] = [];
  for (const file of transcriptFiles()) {
    const sessionId = path.basename(file, '.jsonl');
    const t = readTranscript(file);
    // No title means nothing was ever said in it: skip unless it's running now.
    if (t && (t.title || live.has(sessionId))) chats.push(toChat(sessionId, t, live.get(sessionId)));
    live.delete(sessionId);
  }
  // Just started, nothing written to disk yet.
  for (const [sessionId, s] of live) chats.push(toChat(sessionId, null, s));
  return chats.sort((a, b) => b.lastActive - a.lastActive);
}

/** Folders Claude Code has been used in, most recently used first. */
export function listProjects(chats: ChatInfo[]): ChatProject[] {
  let known: Record<string, any> = {};
  try {
    known = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude.json'), 'utf-8')).projects || {};
  } catch {
    /* fall back to the folders the chats ran in */
  }
  const isTrusted = (dir: string): boolean => {
    // Trusting a folder covers everything below it.
    for (let d = dir; ; d = path.dirname(d)) {
      if (known[d]?.hasTrustDialogAccepted) return true;
      if (d === path.dirname(d)) return false;
    }
  };
  return [...new Set([...chats.map((c) => c.projectPath), ...Object.keys(known)])]
    .filter((p) => p && !p.startsWith('/private/') && isDirectory(p))
    .map((p) => ({ path: p, trusted: isTrusted(p) }));
}

function isDirectory(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

// -------------------------------------------------------------- launching ---

type LaunchResult = Omit<ChatLaunchResultPayload, 'requestId' | 'agentId'>;

class LaunchError extends Error {
  constructor(
    readonly code: NonNullable<ChatLaunchResultPayload['code']>,
    message: string
  ) {
    super(message);
  }
}

async function runClaude(args: string[], cwd: string): Promise<string> {
  const bin = findBinary(process.platform === 'win32' ? 'claude.exe' : 'claude');
  if (!bin) throw new LaunchError('failed', 'Claude Code is not installed on this machine.');
  try {
    // No shell: prompts and paths are passed as plain arguments.
    const run = execFileAsync(bin, args, { cwd, timeout: CLI_TIMEOUT_MS });
    run.child.stdin?.end();
    const { stdout, stderr } = await run;
    return stripAnsi(stdout + stderr);
  } catch (err: any) {
    const output = stripAnsi(`${err?.stderr || ''}${err?.stdout || ''}`).trim();
    if (/not trusted/i.test(output)) {
      throw new LaunchError('untrusted', `Claude hasn't been allowed to work in ${cwd} yet.`);
    }
    throw new LaunchError('failed', output || err?.message || 'claude failed to start');
  }
}

function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '');
}

async function waitFor<T>(probe: () => T | undefined, timeoutMs: number): Promise<T | undefined> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) return undefined;
    await sleep(300);
  }
}

function waitForExit(pid: number): Promise<true | undefined> {
  return waitFor(() => (isAlive(pid) ? undefined : true), EXIT_TIMEOUT_MS);
}

/**
 * Stop a background chat and wait for its process to end. `claude stop` returns
 * about a second before that, and a resume in between is silently lost.
 */
async function stopBackground(live: LiveClaudeSession): Promise<void> {
  await runClaude(['stop', live.jobId || live.sessionId!.slice(0, 8)], os.homedir());
  if (!(await waitForExit(live.pid))) {
    throw new LaunchError('failed', 'The chat is still shutting down. Try again in a moment.');
  }
}

interface SavedJob {
  sessionId?: string;
  flags: string[];
  worktree: boolean;
  failure?: string; // set when Claude gave up on starting it
}

/** What Claude saved about a background chat; undefined if it never was one. */
function savedJob(shortId: string): SavedJob | undefined {
  try {
    const raw = fs.readFileSync(path.join(JOBS_DIR, shortId, 'state.json'), 'utf-8');
    const job = JSON.parse(raw);
    return {
      sessionId: job.sessionId,
      flags: Array.isArray(job.respawnFlags) ? job.respawnFlags : [],
      worktree: raw.includes('/.claude/worktrees/'),
      failure: job.state === 'failed' ? String(job.detail || 'Claude exited') : undefined,
    };
  } catch {
    return undefined;
  }
}

/** End a chat that is open in a terminal. Claude saves and exits on SIGTERM. */
async function closeInTerminal(live: LiveClaudeSession): Promise<void> {
  if (process.platform !== 'win32') {
    // The session file can outlive its process and the PID can be reused, so
    // make sure this really is Claude before signalling it.
    const command = await execFileAsync('ps', ['-p', String(live.pid), '-o', 'command='])
      .then((r) => r.stdout)
      .catch(() => '');
    if (!/\bclaude\b/.test(command)) {
      throw new LaunchError('failed', 'Could not identify the terminal this chat is open in.');
    }
  }
  process.kill(live.pid, 'SIGTERM');
  if (!(await waitForExit(live.pid))) {
    throw new LaunchError('failed', 'The chat did not close in its terminal. It was left running there.');
  }
}

async function resumeArgs(chat: ChatInfo, payload: ChatLaunchPayload): Promise<string[]> {
  const live = liveById().get(chat.sessionId);
  if (live && !live.background && !payload.takeover) {
    throw new LaunchError('needs-takeover', 'This chat is open in a terminal on the machine.');
  }
  // Turning Remote Control on means restarting the chat, whichever way it runs.
  if (live && chat.busy && !payload.force) {
    throw new LaunchError('busy', 'Claude is in the middle of a task in this chat.');
  }
  if (live && !live.background) await closeInTerminal(live);

  // Claude keeps launch options per background chat. Passing any flag to one
  // that has them silently starts a COPY under a new id, so wake it bare when
  // Remote Control is already among them, and otherwise drop the saved options
  // first (`claude rm` keeps the conversation).
  const shortId = chat.sessionId.slice(0, 8);
  const job = savedJob(shortId);
  const saved = job?.sessionId === chat.sessionId ? job : undefined;
  if (saved?.flags.includes('--remote-control')) return ['--bg', '--resume', chat.sessionId];
  if (saved) {
    if (saved.worktree) {
      // `claude rm` would also delete the worktree the chat has been working in.
      throw new LaunchError('failed', 'This chat works in its own git worktree. Open it from a terminal instead.');
    }
    if (live) await stopBackground(live);
    await runClaude(['rm', shortId], os.homedir());
  }

  return ['--bg', '--resume', chat.sessionId, ...launchFlags(payload, chat.permissionMode)];
}

function launchFlags(payload: ChatLaunchPayload, fallbackMode?: string): string[] {
  const flags = ['--remote-control'];
  // Transcripts call it 'default', the flag calls it 'manual'.
  const mode = payload.permissionMode || (fallbackMode === 'default' ? 'manual' : fallbackMode);
  if (mode && (MODES as string[]).includes(mode)) flags.push('--permission-mode', mode);
  return flags;
}

async function launch(payload: ChatLaunchPayload): Promise<LaunchResult> {
  let cwd = payload.projectPath || '';
  let args: string[];

  if (payload.sessionId) {
    const chat = UUID.test(payload.sessionId)
      ? listChats().find((c) => c.sessionId === payload.sessionId)
      : undefined;
    if (!chat) throw new LaunchError('not-found', 'That chat no longer exists on this machine.');
    if (chat.url) return { ok: true, sessionId: chat.sessionId, url: chat.url };
    cwd = chat.projectPath;
    if (!isDirectory(cwd)) throw new LaunchError('not-found', `The folder ${cwd} no longer exists.`);
    args = await resumeArgs(chat, payload);
  } else {
    if (!path.isAbsolute(cwd) || !isDirectory(cwd)) {
      throw new LaunchError('not-found', `The folder ${cwd || '(none)'} does not exist.`);
    }
    args = ['--bg', ...launchFlags(payload)];
  }

  const prompt = payload.prompt?.trim();
  if (prompt) args.push('--', prompt); // `--` so a prompt can start with a dash
  const output = await runClaude(args, cwd);

  const shortId = output.match(/backgrounded\W+([0-9a-f]{8})\b/)?.[1];
  if (!shortId) throw new LaunchError('failed', output.trim() || 'Claude gave no session id.');

  let session: LiveClaudeSession | undefined;
  const url = await waitFor(() => {
    session = getLiveClaudeSessions().find((s) => s.jobId === shortId);
    const failure = !session && savedJob(shortId)?.failure;
    if (failure) throw new LaunchError('failed', `Claude could not start this chat: ${failure}`);
    return session?.remoteUrl;
  }, REMOTE_TIMEOUT_MS);

  if (!url && !session) {
    throw new LaunchError('failed', 'Claude did not start this chat in time. Try again.');
  }
  if (!url) {
    return {
      ok: false,
      code: 'no-remote',
      sessionId: session?.sessionId,
      error: 'The chat is running, but Remote Control did not connect. Check that Claude Code is signed in to your claude.ai account.',
    };
  }
  return { ok: true, sessionId: session!.sessionId, url };
}

// Two taps on the same chat must not start it twice.
const inFlight = new Map<string, Promise<LaunchResult>>();

export async function launchChat(payload: ChatLaunchPayload): Promise<LaunchResult> {
  const key = payload.sessionId;
  const running = key && inFlight.get(key);
  if (running) return running;

  const run = launch(payload).catch((err: any): LaunchResult => {
    const code = err instanceof LaunchError ? err.code : 'failed';
    logger.warn({ code, error: err?.message, sessionId: key }, 'Chat launch failed');
    return { ok: false, code, error: err?.message || 'Launch failed', sessionId: key };
  });
  if (!key) return run;
  inFlight.set(key, run);
  return run.finally(() => inFlight.delete(key));
}

/** Stop a background chat. The conversation is kept and can be resumed. */
export async function stopChat(sessionId: string): Promise<{ ok: boolean; error?: string }> {
  const live = liveById().get(sessionId);
  if (!live) return { ok: true };
  if (!live.background) {
    return { ok: false, error: 'This chat is open in a terminal on the machine.' };
  }
  try {
    await stopBackground(live);
    return { ok: true };
  } catch (err: any) {
    return { ok: false, error: err?.message || 'Could not stop the chat' };
  }
}

/** claude.ai link of a running chat, for notification deep links. */
export function remoteUrlOf(sessionId?: string): string | undefined {
  return sessionId ? liveById().get(sessionId)?.remoteUrl : undefined;
}

/** What the chat is called in Claude, so a notification says which one it's from. */
export function chatTitleOf(sessionId?: string, transcript?: string): string | undefined {
  const name = sessionId ? liveById().get(sessionId)?.name : undefined;
  return name || (transcript && readTranscript(transcript)?.title) || undefined;
}
