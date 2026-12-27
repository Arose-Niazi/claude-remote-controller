// --- Core ---

export interface AgentCapabilities {
  terminal: boolean;
  fileTransfer: boolean;
  chats?: boolean; // agent understands CHATS_LIST / CHAT_LAUNCH (>= 1.1.0)
}

export interface AgentInfo {
  id: string;
  name: string;
  hostname: string;
  platform: 'win32' | 'darwin' | 'linux';
  arch: string;
  status: 'online' | 'offline';
  cpuUsage: number;
  memoryUsage: number;
  uptime: number;
  activeSessions: number;
  lastSeen: number;
  pathSeparator: '\\' | '/';
  homeDirectory: string;
  rootPaths: string[];
  capabilities: AgentCapabilities;
}

export type SessionStatus = 'attached' | 'detached' | 'dead';

export interface TerminalSession {
  id: string;
  agentId: string;
  name: string;
  status: SessionStatus;
  cols: number;
  rows: number;
  createdAt: number;
  lastAttachedAt: number;
}

export interface HeartbeatPayload {
  hostname: string;
  platform: 'win32' | 'darwin' | 'linux';
  arch: string;
  cpuUsage: number;
  memoryUsage: number;
  uptime: number;
  activeSessions: number;
  pathSeparator: '\\' | '/';
  homeDirectory: string;
  rootPaths: string[];
  capabilities: AgentCapabilities;
}

// --- VPN ---

export type VpnType = 'wireguard' | 'openvpn' | 'azure';
export type VpnStatus = 'connected' | 'disconnected' | 'connecting' | 'disconnecting' | 'error';

export interface VpnProfile {
  id: string;
  name: string;
  type: VpnType;
  status: VpnStatus;
  error?: string;
}

// --- File Explorer ---

export interface FileEntry {
  name: string;
  isDirectory: boolean;
  size: number;
  modified: number;
}

// --- Claude Sessions ---

export interface ClaudeSessionInfo {
  sessionId: string;
  projectPath: string;
  firstMessage: string;      // first user message (truncated)
  lastTimestamp: string;      // ISO 8601
  messageCount: number;
  model?: string;
  slug?: string;
  gitBranch?: string;
}

// --- Chats ---

// remote:     running with Remote Control on, open it from the Claude app
// terminal:   open in a terminal on the machine, not reachable from the app
// background: running in the background without Remote Control
// stopped:    not running
export type ChatState = 'remote' | 'terminal' | 'background' | 'stopped';

export type ChatPermissionMode = 'manual' | 'acceptEdits' | 'auto' | 'plan' | 'bypassPermissions';

export interface ChatInfo {
  sessionId: string;
  title: string;
  projectPath: string;
  state: ChatState;
  busy: boolean; // running and mid-task
  background: boolean; // running detached from any terminal, so it can be stopped remotely
  lastActive: number; // unix ms
  url?: string; // claude.ai link, when state is 'remote'
  permissionMode?: string;
  gitBranch?: string;
}

export interface ChatMessage {
  from: 'user' | 'claude';
  text: string;
  at?: number; // unix ms
}

export interface ChatProject {
  path: string;
  trusted: boolean;
}
