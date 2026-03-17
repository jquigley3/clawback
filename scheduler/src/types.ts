export type SessionStatus = 'starting' | 'running' | 'completed' | 'failed' | 'rate_limited' | 'queued' | 'stopped';

export interface Session {
  id: string;
  name: string;
  ncgSessionId: string | null;
  containerId: string | null;
  containerName: string;
  status: SessionStatus;
  mode: 'auto' | 'interactive';
  prompt: string | null;
  args: string[];
  workspaceHostPath: string | null;
  worktreeHostPath: string | null;
  worktreeCreated: boolean;
  volumeName: string | null;
  output: string;
  exitCode: number | null;
  createdAt: string;
  completedAt: string | null;
  error: string | null;
  retryCount: number;
}

export interface CreateSessionRequest {
  name?: string;
  workspace?: string;
  prompt?: string;
  args?: string[];
  mode?: 'auto' | 'interactive';
  useWorktree?: boolean;
}

export interface Mount {
  Source: string;
  Destination: string;
  Mode: string;
  RW: boolean;
  Propagation: string;
}

export interface PathMap {
  hostToInternal: Map<string, string>;
  internalToHost: Map<string, string>;
}

export interface ContainerSummary {
  Id: string;
  Names: string[];
  Status: string;
  State: string;
  Labels: Record<string, string>;
}

export interface NcgSession {
  id: string;
  name: string;
  status: string;
}

export interface RateLimitInfo {
  isRateLimited: boolean;
  retryAfterMs: number;
}
