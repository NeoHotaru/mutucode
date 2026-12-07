import type { AgentMember, MessageAttachment, PermissionMode, TokenUsage, ToolActivity } from '../../../shared/types';

export interface AgentRunRequest {
  member: AgentMember;
  sessionOwner?: { canvasId: string; nodeId: string };
  cwd: string;
  /** Warm/delta prompt used when the driver successfully resumes member.sessionId */
  prompt: string;
  /** Full cold-start prompt fallback used whenever the provider is stateless or session resume did not occur */
  coldPrompt?: string;
  /** Validated user-uploaded files/images attached to this turn */
  attachments?: MessageAttachment[];
  /** Existing upload directories referenced anywhere in this node's thread so resumed CLIs keep read access */
  attachmentDirs?: string[];
  permissionMode?: PermissionMode;
  signal: AbortSignal;
  onDelta: (delta: string) => void;
  onActivity?: (activity: ToolActivity) => void;
}

export interface AgentRunResult {
  sessionId?: string;
  output?: string;
  /** True when the provider actually resumed member.sessionId; false when a fresh session was used */
  resumed?: boolean;
  /** Real per-turn token/cache telemetry reported by the provider (omitted when unavailable) */
  usage?: TokenUsage;
  /** Running session cumulative usage for CLIs that report session-wide totals (e.g. Codex) */
  cumulativeUsage?: TokenUsage;
}

export interface AgentDriver {
  run(request: AgentRunRequest): Promise<AgentRunResult>;
}
