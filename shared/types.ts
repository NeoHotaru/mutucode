/**
 * NodeMesh Shared Contract (Single Source of Truth between Server & Web Frontend)
 * DO NOT break these shapes without updating both server/ and web/.
 */

export const ALL_PROVIDER_IDS = [
  'antigravity',
  'claude',
  'codex',
  'cursor',
  'opencode',
  'deepseek',
  'devin',
  'kiro',
  'gemini',
  'copilot',
  'kimi',
  'qwen',
  'amp',
  'goose',
  'droid',
  'auggie',
  'kilo',
] as const;

export type ProviderId = (typeof ALL_PROVIDER_IDS)[number];

export type NodeKind = 'blank' | 'agent' | 'council';

export type NodeStatus =
  | 'idle'
  | 'waiting' // waiting for upstream DAG dependencies
  | 'running'
  | 'done'
  | 'error'
  | 'stopped';

export type CouncilMode = 'debate' | 'relay';

export type PermissionMode = 'plan' | 'workspace' | 'full';
export type UpstreamContextMode = 'smart' | 'full';
export type ConsensusVoteThreshold = 'unanimous' | 'majority';

export interface TokenUsage {
  inputTokens: number;
  cachedInputTokens?: number;
  outputTokens: number;
  costUsd?: number;
}

export type AttachmentKind = 'image' | 'text' | 'file';

export interface MessageAttachment {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  kind: AttachmentKind;
  /** Server-side absolute path inside MutuCode's canvas upload directory */
  path: string;
  /** Safe raster image preview URL (/api/media?path=...) when kind === 'image' */
  previewUrl?: string;
}

export interface UploadAttachmentRequest {
  name: string;
  mimeType?: string;
  dataBase64: string;
}

export interface UploadAttachmentResponse {
  attachment: MessageAttachment;
}

export type ActivityKind = 'thinking' | 'command' | 'read' | 'edit' | 'search' | 'tool';
export type ActivityStatus = 'running' | 'done' | 'error';

export interface ToolActivity {
  id: string;
  kind: ActivityKind;
  title: string;
  detail?: string;
  filePath?: string;
  status: ActivityStatus;
  startedAt: string;
  finishedAt?: string;
}

export interface GitChangedFile {
  path: string;
  status: 'M' | 'A' | 'D' | 'R' | '?' | string;
  added?: number;
  deleted?: number;
}

export interface WorkspaceChangesResponse {
  cwd: string;
  isGit: boolean;
  branch?: string;
  files: GitChangedFile[];
}

export interface WorkspaceDiffResponse {
  path: string;
  status: string;
  diff: string;
  truncated?: boolean;
}

export interface WorkspaceFileEntry {
  name: string;
  relPath: string;
  isDir: boolean;
  size?: number;
}

export interface WorkspaceFilesResponse {
  cwd: string;
  dir: string;
  entries: WorkspaceFileEntry[];
}

export interface WorkspaceFileContentResponse {
  path: string;
  content: string;
  truncated: boolean;
  binary: boolean;
}

export interface FsBrowseEntry {
  name: string;
  path: string;
  isDir: boolean;
}

export interface FsBrowseResponse {
  path: string;
  parent: string | null;
  homeDir: string;
  drives: string[];
  entries: FsBrowseEntry[];
}

export type ColorThemeId = 'zinc' | 'ocean' | 'grove' | 'ember' | 'iris' | 'rose';
export type AppIconId = 'noir' | 'ivory' | 'coral' | 'pop';
export type ChatWidthMode = 'compact' | 'comfortable' | 'wide' | 'full';
export type PreferredEditor = 'auto' | 'cursor' | 'code' | 'explorer';
export type BrowserViewportMode = 'desktop' | 'tablet' | 'mobile';

export interface PreviewPortInfo {
  port: number;
  url: string;
}

export interface PreviewProbeResult {
  url: string;
  reachable: boolean;
  embeddable: boolean;
  status?: number;
  reason?: string;
}

export interface DetectedMcpServer {
  id: string;
  name: string;
  provider: ProviderId;
  scope: 'global' | 'workspace';
  transport: 'stdio' | 'http' | 'sse' | 'unknown';
  detail: string; // sanitized command or origin (never tokens/secrets)
  enabled: boolean;
  sourcePath: string;
}

export interface DetectedSkill {
  id: string;
  name: string;
  description: string;
  provider: ProviderId;
  scope: 'global' | 'workspace' | 'system';
  sourcePath: string;
}

export interface ExtensionsResponse {
  mcpServers: DetectedMcpServer[];
  skills: DetectedSkill[];
}

export interface AppSettings {
  // General & Workspaces
  defaultWorkspaceDir: string;
  recentWorkspaces: string[];
  autoNameCanvasFromDir: boolean;
  notificationsEnabled: boolean;
  browserNotifications: boolean;
  notificationSound: boolean;
  confirmDeleteRunning: boolean;
  confirmDeleteCanvas: boolean;
  confirmRevertFile: boolean;

  // Appearance & Canvas
  appIcon: AppIconId;
  colorTheme: ColorThemeId;
  contrast: number; // 85..125 (100 default)
  fontSize: number; // 12 | 13 | 14 | 15
  chatWidth: ChatWidthMode;
  canvasBackground: 'dots' | 'lines' | 'none';
  showMiniMap: boolean;
  cardPreviewLines: number; // 2 | 3 | 4
  edgeAnimation: boolean;

  // Chat & Activity
  sendShortcut: 'enter' | 'ctrl_enter';
  autoFocusComposer: boolean;
  autoTitleNodes: boolean;
  thinkingDisplay: 'streaming' | 'expanded' | 'collapsed';
  autoScrollOnStream: boolean;
  showTimestamps: boolean;
  codeWordWrap: boolean;
  activityFoldThreshold: number;
  showUpstreamActivity: boolean;

  // Nodes & Defaults
  defaultProvider: ProviderId;
  defaultModel: string;
  defaultEffort: string;
  defaultPermissionMode: PermissionMode;
  defaultUseWorktree: boolean;
  customInstructions: string;

  // Orchestration & Debate
  defaultCouncilMode: CouncilMode;
  defaultCouncilRounds: number;
  debateEarlyConsensus: boolean;
  /** Optional ratification vote by the remaining council members whenever early [CONSENSUS] triggers */
  debateConsensusVote?: boolean;
  /** Threshold for early-consensus ratification vote: unanimous (single-veto) or majority (>50%) */
  debateVoteThreshold?: ConsensusVoteThreshold;
  /** Encourage concise delta-focused critiques during debate review rounds to cut output token burn */
  conciseDebate?: boolean;
  /** Smart slimmed upstream handoff vs full verbatim upstream injection */
  upstreamContextMode?: UpstreamContextMode;
  autoCascadeDownstream: boolean;
  maxReworkRounds: number; // 0..5, default 2
  maxConcurrentNodes?: number; // 0 = unlimited, 1..16, default 6
  upstreamMaxChars: number;
  injectUpstreamGitStatus: boolean;
  nodeTimeoutMinutes: number; // 0 = no timeout

  // Code & Worktrees
  preferredEditor: PreferredEditor;
  worktreeBranchPrefix: string;
  autoRefreshDiff: boolean;

  // Built-in Preview Browser
  browserDefaultUrl: string;
  browserDefaultViewport: BrowserViewportMode;
  browserAutoDetectPorts: boolean;
}

export interface ProviderModelOption {
  id: string;
  label: string;
  /** Per-model reasoning/thinking levels. Empty array [] means this model has no separate effort selector. */
  efforts?: string[];
  defaultEffort?: string;
  /** Optional map from effort -> concrete CLI model ID (e.g. Cursor 'grok-4.7' + 'high' -> 'grok-4.7-high'). */
  effortModelIds?: Record<string, string>;
}

export type ProviderAuthStatus = 'authenticated' | 'unauthenticated' | 'unknown';
export type ProviderSupportTier = 'verified' | 'experimental';

export interface ProviderDiagnosticSnapshot {
  providerId: ProviderId;
  protocol: 'stream-json' | 'acp' | 'jsonl' | 'api';
  ok: boolean;
  timestamp: string;
  durationMs: number;
  os: string;
  cliVersion?: string;
  command?: string;
  args?: string[];
  exitCode?: number | null;
  error?: string;
  stdoutTail: string[];
  stderrTail: string[];
}

export interface ProviderJobStatus {
  providerId: ProviderId;
  action: 'install' | 'update' | 'login';
  status: 'running' | 'done' | 'error';
  log: string;
  authUrl?: string;
  deviceCode?: string;
  needsInput?: boolean;
  error?: string;
  startedAt: string;
  finishedAt?: string;
}

export interface DetectedProvider {
  id: ProviderId;
  displayName: string;
  command: string;
  available: boolean;
  authStatus?: ProviderAuthStatus;
  authAccount?: string;
  version?: string;
  binaryPath?: string;
  protocol?: 'stream-json' | 'acp' | 'jsonl' | 'api';
  supportTier?: ProviderSupportTier;
  apiBaseUrl?: string;
  apiKeyMasked?: string;
  apiKeySource?: 'file' | 'env' | 'none';
  installHint?: string;
  authHint?: string;
  defaultModel: string;
  models: ProviderModelOption[];
  efforts?: string[];
  defaultEffort?: string;
}

export interface AgentMember {
  id: string; // e.g. 'm-1'
  provider: ProviderId;
  model: string;
  effort?: string; // e.g. 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra'
  label: string; // e.g. 'Claude Opus 5.5' or custom role 'Reviewer'
  sessionId?: string; // native CLI session id for resume
  /** Last cumulative session usage for providers whose CLI reports running session totals (e.g. Codex) */
  lastCumulativeUsage?: TokenUsage;
}

export interface NodeMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  /** Present on assistant messages to identify which provider/member spoke */
  memberId?: string;
  provider?: ProviderId;
  model?: string;
  senderLabel: string;
  content: string;
  attachments?: MessageAttachment[];
  activities?: ToolActivity[];
  round?: number;
  /** Present when this message was an early-consensus ratification vote */
  vote?: 'approve' | 'reject';
  /** Real token/cache telemetry reported by the provider for this turn (omitted when unavailable) */
  usage?: TokenUsage;
  streaming?: boolean;
  createdAt: string;
}

export interface CouncilCheckpoint {
  round: number;
  totalRounds: number;
  memberIndex: number;
  memberId: string;
  memberLabel: string;
  transcript: string[];
  /** Per-member transcript cursor keyed by memberId so warm resumes only send delta turns */
  memberLastSeenIndex?: Record<string, number>;
  roundFinal: string[];
  /** Raw speaker outputs for the current round, aligned with members[0..k] for accurate handoff on checkpoint resume */
  roundRawOutputs?: string[];
  roundReviewers: number;
  roundAgreements: number;
  wasChat: boolean;
}

export type ChatDeliveryMode = 'auto' | 'queue' | 'steer';

export interface QueuedNodeMessage {
  id: string;
  message: string;
  attachments?: MessageAttachment[];
  targetMemberId?: string;
  createdAt: string;
}

export interface CanvasNodeData {
  id: string;
  kind: NodeKind;
  title: string;
  position: { x: number; y: number };
  /** 0 members when blank; 1 member for single agent; 2+ members for merged council/group chat */
  members: AgentMember[];
  /** Main task prompt assigned to this node */
  prompt: string;
  /** Optional files/images attached to the initial task prompt */
  promptAttachments?: MessageAttachment[];
  /** Optional override cwd; defaults to canvas.workspaceDir */
  cwd?: string;
  /** Optional isolated git worktree per node */
  useWorktree: boolean;
  worktreePath?: string;
  worktreeBranch?: string;
  /** Execution permission tier for CLI agents (defaults to 'workspace', never 'full') */
  permissionMode?: PermissionMode;
  lastRunPermissionMode?: PermissionMode;
  lastRunWorkspace?: string;
  /** When true, upstream completion will never auto-start this node until the user runs it manually */
  manualTrigger?: boolean;
  /** Council settings (when kind === 'council') */
  councilRounds: number; // default 2
  councilMode: CouncilMode; // default 'debate'
  /** Saved interruption point for multi-model council so retry/chat resumes from the interrupted model */
  councilCheckpoint?: CouncilCheckpoint;
  status: NodeStatus;
  errorMessage?: string;
  /** Last final output summary shown in deliverables */
  lastOutput: string;
  /** Slimmed converged synthesis passed downstream in 'smart' upstream mode */
  handoffOutput?: string;
  /** Hash of the upstream outputs/delegations last injected into active member sessions (excludes git_status) */
  lastInjectedContextHash?: string;
  /** Per-member injected upstream hash so @member chats or warm council rounds never miss or double-inject upstream */
  memberInjectedContextHash?: Record<string, string>;
  /** Cumulative token usage across messages in this node (present only when providers report usage) */
  usage?: TokenUsage;
  /** Optional per-child tailored tasks delegated by this node (<delegate to="..."> blocks), keyed by target child nodeId */
  delegatedTasks?: Record<string, string>;
  /** True when this node finished in manual-approval mode and is waiting for the user to approve advancing to downstream nodes */
  awaitingApproval?: boolean;
  /** Present when this downstream node requested rework from an upstream parent via <rework> */
  reworkRequest?: {
    targetParentId: string;
    targetParentTitle: string;
    reason: string;
    createdAt: string;
  };
  /** Short live preview shown on the canvas card */
  livePreview: string;
  messages: NodeMessage[];
  /** Pending follow-up messages queued while this node is running */
  queuedMessages?: QueuedNodeMessage[];
  startedAt?: string;
  finishedAt?: string;
}

export interface CanvasEdgeData {
  id: string;
  source: string;
  target: string;
}

export interface CanvasDocument {
  id: string;
  name: string;
  workspaceDir: string;
  /** When false (safe default for 1+N drafting), only explicitly queued ('waiting') downstream nodes auto-start on upstream completion */
  autoCascade?: boolean;
  nodes: CanvasNodeData[];
  edges: CanvasEdgeData[];
  createdAt: string;
  updatedAt: string;
}

export interface CanvasSummary {
  id: string;
  name: string;
  workspaceDir: string;
  nodeCount: number;
  runningCount: number;
  updatedAt: string;
}

/* ===========================
 * REST API Payloads
 * =========================== */

export interface CreateCanvasRequest {
  name?: string;
  workspaceDir?: string;
  autoCascade?: boolean;
}

export interface CreateNodeRequest {
  position: { x: number; y: number };
  kind?: NodeKind;
  title?: string;
  members?: AgentMember[];
  prompt?: string;
  useWorktree?: boolean;
  permissionMode?: PermissionMode;
  manualTrigger?: boolean;
}

export interface UpdateNodeRequest {
  kind?: NodeKind;
  title?: string;
  position?: { x: number; y: number };
  members?: AgentMember[];
  prompt?: string;
  promptAttachments?: MessageAttachment[];
  cwd?: string;
  useWorktree?: boolean;
  permissionMode?: PermissionMode;
  manualTrigger?: boolean;
  councilRounds?: number;
  councilMode?: CouncilMode;
}

export interface MergeNodesRequest {
  sourceNodeId: string;
  targetNodeId: string;
  title?: string;
  prompt?: string;
  councilRounds?: number;
  councilMode?: CouncilMode;
}

export interface SendNodeChatRequest {
  message: string;
  /** Optional uploaded files/images attached to this message */
  attachments?: MessageAttachment[];
  /** Optional memberId to @mention a specific model inside a council node */
  targetMemberId?: string;
  /** When node is running: 'queue' runs after current turn/speaker, 'steer' interrupts immediately and steers now. */
  mode?: ChatDeliveryMode;
}

/* ===========================
 * WebSocket Realtime Events (Server -> Web)
 * =========================== */

export type ServerWsEvent =
  | { type: 'canvas:updated'; canvas: CanvasDocument }
  | {
      type: 'node:status';
      canvasId: string;
      nodeId: string;
      status: NodeStatus;
      livePreview?: string;
      errorMessage?: string;
      startedAt?: string;
      finishedAt?: string;
      worktreePath?: string;
      worktreeBranch?: string;
    }
  | {
      type: 'node:message';
      canvasId: string;
      nodeId: string;
      message: NodeMessage;
    }
  | {
      type: 'node:chunk';
      canvasId: string;
      nodeId: string;
      messageId: string;
      delta: string;
      livePreview: string;
    }
  | {
      type: 'node:activity';
      canvasId: string;
      nodeId: string;
      messageId: string;
      activity: ToolActivity;
      livePreview?: string;
    }
  | {
      type: 'edge:active';
      canvasId: string;
      edgeId: string;
      active: boolean;
    }
  | {
      type: 'providers:updated';
      providers: DetectedProvider[];
    };
