import { useCallback, useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import type { Socket } from 'socket.io-client';
import {
  CHATS_LIST,
  CHATS_LIST_RESULT,
  CHAT_LAUNCH,
  CHAT_LAUNCH_RESULT,
  CHAT_STOP,
  CHAT_STOP_RESULT,
} from '@crc/shared';
import type {
  ChatInfo,
  ChatLaunchPayload,
  ChatLaunchResultPayload,
  ChatPermissionMode,
  ChatProject,
  ChatStopResultPayload,
  ChatsListResultPayload,
} from '@crc/shared';
import { request } from '../api/rpc';
import { timeAgo } from '../lib/timeAgo';

interface ChatsPanelProps {
  socket: Socket | null;
  agentId: string;
  homeDir: string;
}

const LIST_TIMEOUT_MS = 15_000;
// Closing a terminal chat, starting Claude and connecting can each take a while.
const LAUNCH_TIMEOUT_MS = 90_000;
const REFRESH_MS = 15_000;
const RECENT_PAGE = 10;
const NEW_CHAT = 'new';
const MODE_KEY = 'crc-chat-mode';

const MODES: { value: ChatPermissionMode | ''; label: string }[] = [
  { value: '', label: "This machine's default" },
  { value: 'manual', label: 'Ask before acting' },
  { value: 'acceptEdits', label: 'Accept edits' },
  { value: 'auto', label: 'Auto' },
  { value: 'plan', label: 'Plan only' },
  { value: 'bypassPermissions', label: 'Bypass permissions' },
];

const primaryButton =
  'px-3 py-2 text-xs font-medium bg-claude hover:bg-claude-hover disabled:opacity-50 text-white rounded-lg transition-colors';
const quietButton =
  'px-3 py-2 text-xs bg-surface-overlay hover:bg-surface-overlay/80 border border-border-subtle text-text-secondary rounded-lg transition-colors';
const field =
  'w-full px-3 py-2 text-base sm:text-sm bg-surface-deep border border-border text-text rounded-lg focus:outline-none focus:border-claude placeholder:text-text-muted';

interface Problem {
  message: string;
  terminal?: { label: string; cmd: string };
}

export default function ChatsPanel({ socket, agentId, homeDir }: ChatsPanelProps) {
  const navigate = useNavigate();
  const [chats, setChats] = useState<ChatInfo[] | null>(null);
  const [projects, setProjects] = useState<ChatProject[]>([]);
  const [filter, setFilter] = useState('');
  const [recentShown, setRecentShown] = useState(RECENT_PAGE);
  const [starting, setStarting] = useState<string | null>(null);
  const [takeover, setTakeover] = useState<ChatInfo | null>(null);
  const [composing, setComposing] = useState(false);
  const [ready, setReady] = useState<{ title: string; url: string } | null>(null);
  const [problem, setProblem] = useState<Problem | null>(null);

  const refresh = useCallback(async () => {
    if (!socket) return;
    try {
      const r = await request<ChatsListResultPayload>(
        socket, CHATS_LIST, CHATS_LIST_RESULT, { agentId }, LIST_TIMEOUT_MS
      );
      if (r.error) throw new Error(r.error);
      setChats(r.chats);
      setProjects(r.projects);
    } catch (err) {
      setChats((prev) => prev ?? []);
      setProblem({ message: (err as Error).message });
    }
  }, [socket, agentId]);

  useEffect(() => {
    const refreshIfVisible = () => {
      if (document.visibilityState === 'visible') void refresh();
    };
    void refresh();
    const timer = setInterval(refreshIfVisible, REFRESH_MS);
    document.addEventListener('visibilitychange', refreshIfVisible);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', refreshIfVisible);
    };
  }, [refresh]);

  const openTerminal = (cmd: string) =>
    navigate(`/terminal/${agentId}/new?cmd=${encodeURIComponent(cmd)}`);

  async function launch(title: string, payload: ChatLaunchPayload) {
    if (!socket || starting) return;
    setStarting(payload.sessionId ?? NEW_CHAT);
    setProblem(null);
    try {
      const r = await request<ChatLaunchResultPayload>(
        socket, CHAT_LAUNCH, CHAT_LAUNCH_RESULT, { ...payload, agentId }, LAUNCH_TIMEOUT_MS
      );
      if (r.ok && r.url) {
        // A link to tap, not window.open(): phones block popups this long after a tap.
        setReady({ title, url: r.url });
        setComposing(false);
      } else {
        setProblem({
          message: r.error || 'The chat could not be started.',
          terminal:
            r.code === 'untrusted' && payload.projectPath
              ? { label: 'Open Claude there to allow it', cmd: `cd ${JSON.stringify(payload.projectPath)}; claude` }
              : r.code === 'no-remote' && r.sessionId
                ? { label: 'Open in terminal', cmd: `claude attach ${r.sessionId.slice(0, 8)}` }
                : undefined,
        });
      }
    } catch (err) {
      setProblem({ message: (err as Error).message });
    } finally {
      setStarting(null);
      void refresh();
    }
  }

  async function stop(chat: ChatInfo) {
    if (!socket) return;
    if (chat.busy && !window.confirm('Claude is still working in this chat. Stop it anyway?')) return;
    try {
      const r = await request<ChatStopResultPayload>(
        socket, CHAT_STOP, CHAT_STOP_RESULT, { agentId, sessionId: chat.sessionId }, LIST_TIMEOUT_MS
      );
      if (!r.ok) setProblem({ message: r.error || 'The chat could not be stopped.' });
    } catch (err) {
      setProblem({ message: (err as Error).message });
    }
    void refresh();
  }

  const shortPath = (p: string) => (homeDir && p.startsWith(homeDir) ? `~${p.slice(homeDir.length)}` : p);

  const query = filter.trim().toLowerCase();
  const matching = (chats ?? []).filter(
    (c) => !query || c.title.toLowerCase().includes(query) || c.projectPath.toLowerCase().includes(query)
  );
  const inApp = matching.filter((c) => c.state === 'remote');
  const onMachine = matching.filter((c) => c.state === 'terminal' || c.state === 'background');
  const recent = matching.filter((c) => c.state === 'stopped');

  const row = (chat: ChatInfo) => {
    const isStarting = starting === chat.sessionId;
    return (
      <div key={chat.sessionId} data-chat={chat.sessionId} className="px-4 py-3 flex items-center gap-3">
        <div className="min-w-0 flex-1">
          <div className="text-sm text-text line-clamp-2 break-words">{chat.title}</div>
          <div className="text-[11px] text-text-muted mt-0.5 truncate">
            {chat.busy && <span className="text-green-400">working · </span>}
            {[
              chat.projectPath.split(/[\\/]/).filter(Boolean).pop(),
              timeAgo(chat.lastActive),
              chat.permissionMode === 'bypassPermissions' ? 'bypass' : '',
              chat.gitBranch && chat.gitBranch !== 'HEAD' ? chat.gitBranch : '',
            ]
              .filter(Boolean)
              .join(' · ')}
          </div>
        </div>
        <div className="flex gap-1.5 flex-shrink-0">
          {chat.background && (
            <button onClick={() => void stop(chat)} className={quietButton}>
              Stop
            </button>
          )}
          {chat.state === 'remote' ? (
            <a href={chat.url} target="_blank" rel="noopener noreferrer" className={primaryButton}>
              Open
            </a>
          ) : (
            <button
              disabled={!!starting}
              onClick={() =>
                chat.state === 'terminal' || chat.busy
                  ? setTakeover(chat)
                  : void launch(chat.title, { sessionId: chat.sessionId })
              }
              className={primaryButton}
            >
              {isStarting
                ? 'Starting…'
                : chat.state === 'terminal'
                  ? 'Take over'
                  : chat.state === 'background'
                    ? 'Connect'
                    : 'Resume'}
            </button>
          )}
        </div>
      </div>
    );
  };

  const section = (title: string, items: ChatInfo[], footer?: ReactNode) =>
    items.length > 0 && (
      <section>
        <h3 className="text-xs font-medium text-text-muted uppercase tracking-wider mb-2">{title}</h3>
        <div className="rounded-2xl border border-border bg-surface-raised divide-y divide-border-subtle overflow-hidden">
          {items.map(row)}
          {footer}
        </div>
      </section>
    );

  return (
    <>
      <div className="space-y-4 mb-8">
        <button
          onClick={() => setComposing(true)}
          className="w-full py-2.5 bg-claude hover:bg-claude-hover text-white rounded-xl text-sm font-medium transition-colors"
        >
          + New chat
        </button>

        {problem && (
          <div role="alert" className="rounded-xl border border-red-500/30 bg-red-500/10 px-4 py-3 text-xs text-red-300">
            <div className="flex items-start justify-between gap-3">
              <span className="break-words min-w-0">{problem.message}</span>
              <button onClick={() => setProblem(null)} className="text-text-muted hover:text-text flex-shrink-0">
                Dismiss
              </button>
            </div>
            {problem.terminal && (
              <button onClick={() => openTerminal(problem.terminal!.cmd)} className={`${quietButton} mt-2`}>
                {problem.terminal.label}
              </button>
            )}
          </div>
        )}

        {chats === null ? (
          <div className="text-center text-text-muted text-sm py-6">Loading chats…</div>
        ) : chats.length === 0 ? (
          !problem && <div className="text-center text-text-muted text-sm py-6">No chats on this machine yet.</div>
        ) : (
          <>
            <input
              type="search"
              aria-label="Search chats"
              placeholder="Search chats or projects"
              value={filter}
              onChange={(e) => {
                setFilter(e.target.value);
                setRecentShown(RECENT_PAGE);
              }}
              className={field}
            />
            {matching.length === 0 && (
              <div className="text-center text-text-muted text-sm py-4">Nothing matches "{filter}".</div>
            )}
            {section('In the Claude app', inApp)}
            {section('Open on this machine only', onMachine)}
            {section(
              'Recent',
              recent.slice(0, recentShown),
              recent.length > recentShown && (
                <button
                  onClick={() => setRecentShown((n) => n + RECENT_PAGE * 2)}
                  className="w-full py-2.5 text-xs text-text-secondary hover:text-text"
                >
                  Show more ({recent.length - recentShown})
                </button>
              )
            )}
          </>
        )}
      </div>

      {takeover && (
        <Sheet title="Continue this chat on your phone?" onClose={() => setTakeover(null)}>
          <p className="text-sm text-text mb-2 break-words">{takeover.title}</p>
          <p className="text-xs text-text-secondary mb-3">
            {takeover.background
              ? 'It restarts with Remote Control on and keeps its history.'
              : 'It closes in the terminal on this machine and carries on in the background with the same history.'}{' '}
            To pick it up at the machine again, run{' '}
            <code className="text-accent">claude attach {takeover.sessionId.slice(0, 8)}</code>.
          </p>
          {takeover.busy && (
            <p className="text-xs text-amber-400 mb-3">
              Claude is working in this chat, or has a command running. Taking over interrupts it.
            </p>
          )}
          <button
            onClick={() => {
              const chat = takeover;
              setTakeover(null);
              void launch(chat.title, { sessionId: chat.sessionId, takeover: true, force: chat.busy });
            }}
            className={`${primaryButton} w-full py-2.5`}
          >
            {takeover.busy ? 'Interrupt and take over' : 'Take over'}
          </button>
        </Sheet>
      )}

      {composing && (
        <NewChat
          projects={projects}
          shortPath={shortPath}
          starting={starting === NEW_CHAT}
          onClose={() => setComposing(false)}
          onStart={(p) => void launch(p.prompt || 'New chat', p)}
          problem={problem?.message}
        />
      )}

      {ready && (
        <Sheet title="Ready in the Claude app" onClose={() => setReady(null)}>
          <p className="text-sm text-text mb-4 line-clamp-3 break-words">{ready.title}</p>
          <a
            href={ready.url}
            target="_blank"
            rel="noopener noreferrer"
            onClick={() => setReady(null)}
            className={`${primaryButton} block text-center py-3 text-sm`}
          >
            Open in Claude
          </a>
        </Sheet>
      )}
    </>
  );
}

function Sheet({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  return (
    <div
      className="fixed inset-0 z-50 bg-black/60 backdrop-blur-sm flex items-end sm:items-center justify-center p-4"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-label={title}
        onClick={(e) => e.stopPropagation()}
        className="bg-surface border border-border rounded-2xl w-full max-w-md shadow-2xl p-5 max-h-[85vh] overflow-y-auto"
      >
        <h3 className="text-sm font-semibold text-text mb-3">{title}</h3>
        {children}
        <button onClick={onClose} className="w-full mt-3 py-1.5 text-xs text-text-muted hover:text-text">
          Close
        </button>
      </div>
    </div>
  );
}

interface NewChatProps {
  projects: ChatProject[];
  shortPath: (p: string) => string;
  starting: boolean;
  problem?: string;
  onClose: () => void;
  onStart: (payload: ChatLaunchPayload) => void;
}

function NewChat({ projects, shortPath, starting, problem, onClose, onStart }: NewChatProps) {
  const OTHER = '';
  const trusted = projects.filter((p) => p.trusted);
  const untrusted = projects.filter((p) => !p.trusted);
  const [project, setProject] = useState(trusted[0]?.path ?? OTHER);
  const [otherPath, setOtherPath] = useState('');
  const [prompt, setPrompt] = useState('');
  const [mode, setMode] = useState(() => (localStorage.getItem(MODE_KEY) ?? '') as ChatPermissionMode | '');
  const projectPath = project === OTHER ? otherPath.trim() : project;

  return (
    <Sheet title="New chat" onClose={onClose}>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          localStorage.setItem(MODE_KEY, mode);
          onStart({ projectPath, prompt: prompt.trim() || undefined, permissionMode: mode || undefined });
        }}
        className="space-y-3"
      >
        <label className="block text-xs text-text-secondary">
          Project
          <select value={project} onChange={(e) => setProject(e.target.value)} className={`${field} mt-1`}>
            {trusted.map((p) => (
              <option key={p.path} value={p.path}>
                {shortPath(p.path)}
              </option>
            ))}
            {untrusted.length > 0 && (
              <optgroup label="Not allowed in Claude yet">
                {untrusted.map((p) => (
                  <option key={p.path} value={p.path}>
                    {shortPath(p.path)}
                  </option>
                ))}
              </optgroup>
            )}
            <option value={OTHER}>Another folder…</option>
          </select>
        </label>
        {project === OTHER && (
          <input
            aria-label="Folder path"
            placeholder="/full/path/to/folder"
            value={otherPath}
            onChange={(e) => setOtherPath(e.target.value)}
            autoCapitalize="off"
            autoCorrect="off"
            className={field}
          />
        )}
        <label className="block text-xs text-text-secondary">
          First message (optional)
          <textarea rows={3} value={prompt} onChange={(e) => setPrompt(e.target.value)} className={`${field} mt-1`} />
        </label>
        <label className="block text-xs text-text-secondary">
          Permissions
          <select
            value={mode}
            onChange={(e) => setMode(e.target.value as ChatPermissionMode | '')}
            className={`${field} mt-1`}
          >
            {MODES.map((m) => (
              <option key={m.value} value={m.value}>
                {m.label}
              </option>
            ))}
          </select>
        </label>
        {problem && <p className="text-xs text-red-300 break-words">{problem}</p>}
        <button type="submit" disabled={starting || !projectPath} className={`${primaryButton} w-full py-2.5`}>
          {starting ? 'Starting…' : 'Start chat'}
        </button>
      </form>
    </Sheet>
  );
}
