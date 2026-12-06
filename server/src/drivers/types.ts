import type { AgentMember, PermissionMode, ToolActivity } from '../../../shared/types';

export interface AgentRunRequest {
  member: AgentMember;
  sessionOwner?: { canvasId: string; nodeId: string };
  cwd: string;
  prompt: string;
  permissionMode?: PermissionMode;
  signal: AbortSignal;
  onDelta: (delta: string) => void;
  onActivity?: (activity: ToolActivity) => void;
}

export interface AgentRunResult {
  sessionId?: string;
  output?: string;
}

export interface AgentDriver {
  run(request: AgentRunRequest): Promise<AgentRunResult>;
}
