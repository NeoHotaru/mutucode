/**
 * Typed REST helpers + auto-reconnecting WebSocket client.
 * Every route and payload mirrors shared/API_SPEC.md and shared/types.ts exactly.
 */
import type {
  AgentMember,
  AppSettings,
  CanvasDocument,
  CanvasEdgeData,
  CanvasNodeData,
  CanvasSummary,
  CreateCanvasRequest,
  CreateNodeRequest,
  DetectedProvider,
  ExtensionsResponse,
  FsBrowseResponse,
  MergeNodesRequest,
  PreviewPortInfo,
  PreviewProbeResult,
  ProviderDiagnosticSnapshot,
  ProviderId,
  ProviderJobStatus,
  SendNodeChatRequest,
  ServerWsEvent,
  UpdateNodeRequest,
  UploadAttachmentRequest,
  UploadAttachmentResponse,
  WorkspaceChangesResponse,
  WorkspaceDiffResponse,
  WorkspaceFileContentResponse,
  WorkspaceFilesResponse,
} from '../../shared/types';

export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

function pickMessage(body: unknown): string | null {
  if (body && typeof body === 'object') {
    const rec = body as Record<string, unknown>;
    for (const key of ['error', 'message', 'reason']) {
      const v = rec[key];
      if (typeof v === 'string' && v.trim()) return v;
      if (v && typeof v === 'object' && typeof (v as Record<string, unknown>).message === 'string') {
        return (v as Record<string, string>).message;
      }
    }
  }
  return null;
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api${path}`, {
      method,
      headers: body !== undefined || method === 'POST' ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError(0, 'network');
  }
  const text = await res.text();
  let parsed: unknown = null;
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = null;
    }
  }
  if (!res.ok) {
    const msg = pickMessage(parsed) ?? (text && text.length < 300 ? text : res.statusText || `HTTP ${res.status}`);
    throw new ApiError(res.status, msg);
  }
  return parsed as T;
}

const enc = encodeURIComponent;
const c = (canvasId: string) => `/canvases/${enc(canvasId)}`;
const n = (canvasId: string, nodeId: string) => `${c(canvasId)}/nodes/${enc(nodeId)}`;

type CanvasResult = { canvas: CanvasDocument };
type NodeResult = { node: CanvasNodeData; canvas: CanvasDocument };

export const api = {
  // Providers
  providers: (refresh = false) =>
    request<{ providers: DetectedProvider[] }>('GET', refresh ? '/providers?refresh=1' : '/providers'),
  providerJobs: () => request<{ jobs: ProviderJobStatus[] }>('GET', '/providers/jobs'),
  installProvider: (providerId: ProviderId, update = false) =>
    request<{ ok: true; job: ProviderJobStatus }>('POST', `/providers/${enc(providerId)}/install`, { update }),
  loginProvider: (providerId: ProviderId) =>
    request<{ ok: true; job: ProviderJobStatus }>('POST', `/providers/${enc(providerId)}/login`, {}),
  submitProviderLoginInput: (providerId: ProviderId, input: string) =>
    request<{ ok: true; job: ProviderJobStatus }>('POST', `/providers/${enc(providerId)}/login/input`, { input }),
  cancelProviderJob: (providerId: ProviderId) =>
    request<{ ok: true }>('POST', `/providers/${enc(providerId)}/cancel`, {}),
  saveProviderApiConfig: (
    providerId: ProviderId,
    body: { apiKey?: string; baseUrl?: string; clearKey?: boolean; test?: boolean },
  ) =>
    request<{
      ok: true;
      info: { configured: boolean; apiBaseUrl: string; apiKeyMasked?: string };
      testResult?: { ok: boolean; modelCount?: number; error?: string };
      providers: DetectedProvider[];
    }>('POST', `/providers/${enc(providerId)}/api-config`, body),
  providerDiagnostics: (providerId: ProviderId) =>
    request<{ diagnostic: ProviderDiagnosticSnapshot | null; markdown: string }>(
      'GET',
      `/providers/${enc(providerId)}/diagnostics`,
    ),
  smokeTestProvider: (providerId: ProviderId, body?: { model?: string; effort?: string }) =>
    request<{
      ok: boolean;
      output?: string;
      error?: string;
      diagnostic: ProviderDiagnosticSnapshot | null;
      markdown: string;
    }>('POST', `/providers/${enc(providerId)}/smoke-test`, body ?? {}),

  // Canvases
  listCanvases: () => request<{ canvases: CanvasSummary[] }>('GET', '/canvases'),
  createCanvas: (body: CreateCanvasRequest) => request<CanvasResult>('POST', '/canvases', body),
  getCanvas: (canvasId: string) => request<CanvasResult>('GET', c(canvasId)),
  updateCanvas: (canvasId: string, body: { name?: string; workspaceDir?: string; autoCascade?: boolean }) =>
    request<CanvasResult>('PATCH', c(canvasId), body),
  deleteCanvas: (canvasId: string) => request<{ ok: true }>('DELETE', c(canvasId)),

  // Nodes
  createNode: (canvasId: string, body: CreateNodeRequest) =>
    request<NodeResult>('POST', `${c(canvasId)}/nodes`, body),
  updateNode: (canvasId: string, nodeId: string, body: UpdateNodeRequest) =>
    request<NodeResult>('PATCH', n(canvasId, nodeId), body),
  deleteNode: (canvasId: string, nodeId: string) =>
    request<{ ok: true; canvas: CanvasDocument }>('DELETE', n(canvasId, nodeId)),
  mergeNodes: (canvasId: string, body: MergeNodesRequest) =>
    request<NodeResult>('POST', `${c(canvasId)}/nodes/merge`, body),

  // Edges
  createEdge: (canvasId: string, body: { source: string; target: string }) =>
    request<{ edge: CanvasEdgeData; canvas: CanvasDocument }>('POST', `${c(canvasId)}/edges`, body),
  deleteEdge: (canvasId: string, edgeId: string) =>
    request<{ ok: true; canvas: CanvasDocument }>('DELETE', `${c(canvasId)}/edges/${enc(edgeId)}`),

  // Execution & steering
  runCanvas: (canvasId: string, nodeIds?: string[]) =>
    request<{ ok: true; startedNodeIds: string[]; waitingNodeIds: string[] }>(
      'POST',
      `${c(canvasId)}/run`,
      nodeIds ? { nodeIds } : {},
    ),
  stopCanvas: (canvasId: string) => request<{ ok: true }>('POST', `${c(canvasId)}/stop`),
  approveAll: (canvasId: string) =>
    request<{ ok: true; approvedNodeIds: string[]; startedNodeIds: string[] }>('POST', `${c(canvasId)}/approve-all`),
  runNode: (canvasId: string, nodeId: string, options?: { fresh?: boolean }) =>
    request<{ ok: true }>('POST', `${n(canvasId, nodeId)}/run`, options?.fresh ? { fresh: true } : undefined),
  approveNode: (canvasId: string, nodeId: string) =>
    request<{ ok: true; startedNodeIds: string[] }>('POST', `${n(canvasId, nodeId)}/approve`),
  reworkNode: (canvasId: string, nodeId: string, body?: { parentNodeId?: string; reason?: string }) =>
    request<{ ok: true; parentNodeId: string }>('POST', `${n(canvasId, nodeId)}/rework`, body ?? {}),
  stopNode: (canvasId: string, nodeId: string) => request<{ ok: true }>('POST', `${n(canvasId, nodeId)}/stop`),
  chat: (canvasId: string, nodeId: string, body: SendNodeChatRequest) =>
    request<{ ok: true; queued?: boolean }>('POST', `${n(canvasId, nodeId)}/chat`, body),
  uploadAttachment: (canvasId: string, body: UploadAttachmentRequest) =>
    request<UploadAttachmentResponse>('POST', `${c(canvasId)}/attachments`, body),
  cancelQueuedMessage: (canvasId: string, nodeId: string, queuedId: string) =>
    request<{ ok: true; canvas: CanvasDocument }>('DELETE', `${n(canvasId, nodeId)}/queue/${enc(queuedId)}`),
  promoteQueuedMessage: (canvasId: string, nodeId: string, queuedId: string) =>
    request<{ ok: true }>('POST', `${n(canvasId, nodeId)}/queue/${enc(queuedId)}/steer`),

  // Workspace inspector (Git changes, diffs, files)
  workspaceChanges: (canvasId: string, nodeId?: string) =>
    request<WorkspaceChangesResponse>(
      'GET',
      `${c(canvasId)}/workspace/changes${nodeId ? `?nodeId=${enc(nodeId)}` : ''}`,
    ),
  workspaceDiff: (canvasId: string, file: string, nodeId?: string) =>
    request<WorkspaceDiffResponse>(
      'GET',
      `${c(canvasId)}/workspace/diff?file=${enc(file)}${nodeId ? `&nodeId=${enc(nodeId)}` : ''}`,
    ),
  workspaceFiles: (canvasId: string, dir = '', nodeId?: string) =>
    request<WorkspaceFilesResponse>(
      'GET',
      `${c(canvasId)}/workspace/files?dir=${enc(dir)}${nodeId ? `&nodeId=${enc(nodeId)}` : ''}`,
    ),
  workspaceFile: (canvasId: string, path: string, nodeId?: string) =>
    request<WorkspaceFileContentResponse>(
      'GET',
      `${c(canvasId)}/workspace/file?path=${enc(path)}${nodeId ? `&nodeId=${enc(nodeId)}` : ''}`,
    ),
  workspaceRevert: (canvasId: string, file: string, nodeId?: string) =>
    request<{ ok: true }>(
      'POST',
      `${c(canvasId)}/workspace/revert${nodeId ? `?nodeId=${enc(nodeId)}` : ''}`,
      { file },
    ),
  workspaceOpenEditor: (canvasId: string, file?: string, nodeId?: string) =>
    request<{ ok: true; editor: string }>(
      'POST',
      `${c(canvasId)}/workspace/open-editor${nodeId ? `?nodeId=${enc(nodeId)}` : ''}`,
      file ? { file } : {},
    ),

  // Global settings & local filesystem picker
  getSettings: () => request<{ settings: AppSettings }>('GET', '/settings'),
  updateSettings: (patch: Partial<AppSettings>) =>
    request<{ settings: AppSettings }>('PATCH', '/settings', patch),
  resetSettings: () => request<{ settings: AppSettings }>('POST', '/settings/reset'),
  clearProviderCache: () =>
    request<{ providers: DetectedProvider[] }>('POST', '/settings/clear-provider-cache'),
  fsList: (path?: string) =>
    request<FsBrowseResponse>('GET', path ? `/fs/list?path=${enc(path)}` : '/fs/list'),
  fsPickNative: (initialDir?: string) =>
    request<{ path: string | null }>('POST', '/fs/pick-native', initialDir ? { initialDir } : {}),

  // Built-in preview browser helpers
  previewPorts: () => request<{ ports: PreviewPortInfo[] }>('GET', '/preview/ports'),
  previewProbe: (url: string) =>
    request<PreviewProbeResult>('POST', '/preview/probe', { url }),

  // Local CLI MCP servers & Skills discovery
  extensions: (workspaceDir?: string) =>
    request<ExtensionsResponse>(
      'GET',
      workspaceDir ? `/extensions?workspaceDir=${enc(workspaceDir)}` : '/extensions',
    ),
};

/* ===========================
 * Member helpers
 * =========================== */

export function newMemberId(): string {
  return `m-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

export function kindForMembers(members: AgentMember[]): CanvasNodeData['kind'] {
  if (members.length === 0) return 'blank';
  return members.length === 1 ? 'agent' : 'council';
}

/* ===========================
 * WebSocket client
 * =========================== */

export type WsStatus = 'connecting' | 'open' | 'closed';
type EventListener = (event: ServerWsEvent) => void;
type StatusListener = (status: WsStatus) => void;

const WS_TYPES = new Set([
  'canvas:updated',
  'node:status',
  'node:message',
  'node:chunk',
  'node:activity',
  'edge:active',
  'providers:updated',
]);

function isServerEvent(value: unknown): value is ServerWsEvent {
  return (
    !!value &&
    typeof value === 'object' &&
    typeof (value as { type?: unknown }).type === 'string' &&
    WS_TYPES.has((value as { type: string }).type)
  );
}

class MeshSocket {
  private ws: WebSocket | null = null;
  private listeners = new Set<EventListener>();
  private statusListeners = new Set<StatusListener>();
  private retry = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private users = 0;
  status: WsStatus = 'closed';

  /** Ref-counted so React StrictMode double-mounts don't thrash the socket. */
  acquire(): () => void {
    this.users += 1;
    if (this.users === 1) {
      clearTimeout(this.timer);
      if (!this.ws) this.open();
    }
    return () => {
      this.users = Math.max(0, this.users - 1);
      if (this.users === 0) {
        // Defer so a StrictMode remount reuses the live socket.
        clearTimeout(this.timer);
        this.timer = setTimeout(() => {
          if (this.users === 0) this.close();
        }, 250);
      }
    };
  }

  subscribe(fn: EventListener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  onStatus(fn: StatusListener): () => void {
    this.statusListeners.add(fn);
    return () => this.statusListeners.delete(fn);
  }

  private setStatus(s: WsStatus) {
    if (this.status === s) return;
    this.status = s;
    for (const l of this.statusListeners) l(s);
  }

  private open() {
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    let ws: WebSocket;
    try {
      ws = new WebSocket(`${proto}://${location.host}/ws`);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;
    this.setStatus('connecting');
    ws.onopen = () => {
      this.retry = 0;
      this.setStatus('open');
    };
    ws.onmessage = (ev) => {
      if (typeof ev.data !== 'string') return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (!isServerEvent(parsed)) return;
      for (const l of this.listeners) l(parsed);
    };
    ws.onerror = () => ws.close();
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.setStatus('closed');
      if (this.users > 0) this.scheduleReconnect();
    };
  }

  private scheduleReconnect() {
    clearTimeout(this.timer);
    const delay = Math.min(5000, 400 * 2 ** this.retry);
    this.retry += 1;
    this.timer = setTimeout(() => {
      if (this.users > 0 && !this.ws) this.open();
    }, delay);
  }

  private close() {
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      ws.onclose = null;
      ws.onerror = null;
      ws.onmessage = null;
      ws.close();
    }
    this.setStatus('closed');
  }
}

export const meshSocket = new MeshSocket();
