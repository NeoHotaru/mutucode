/**
 * Pure reducer that folds REST results and WebSocket events into one canvas state.
 * Unchanged nodes keep their object identity so React Flow only re-renders what moved.
 */
import type {
  CanvasDocument,
  CanvasNodeData,
  CanvasSummary,
  NodeMessage,
  ServerWsEvent,
} from '../../shared/types';

export interface MeshState {
  summaries: CanvasSummary[];
  summariesLoaded: boolean;
  activeCanvasId: string | null;
  canvas: CanvasDocument | null;
  activeEdges: Record<string, boolean>;
}

export type MeshAction =
  | { type: 'summaries'; summaries: CanvasSummary[] }
  | { type: 'select'; canvasId: string | null }
  | { type: 'loadCanvas'; canvas: CanvasDocument }
  | { type: 'removeCanvas'; canvasId: string }
  | { type: 'ws'; event: ServerWsEvent };

export const initialMeshState: MeshState = {
  summaries: [],
  summariesLoaded: false,
  activeCanvasId: null,
  canvas: null,
  activeEdges: {},
};

const FINISHED = new Set(['done', 'error', 'stopped', 'idle']);

export function summarize(canvas: CanvasDocument): CanvasSummary {
  return {
    id: canvas.id,
    name: canvas.name,
    workspaceDir: canvas.workspaceDir,
    nodeCount: canvas.nodes.length,
    runningCount: canvas.nodes.filter((n) => n.status === 'running').length,
    updatedAt: canvas.updatedAt,
  };
}

function upsertSummary(list: CanvasSummary[], s: CanvasSummary): CanvasSummary[] {
  const idx = list.findIndex((x) => x.id === s.id);
  if (idx === -1) return [...list, s];
  const next = list.slice();
  next[idx] = s;
  return next;
}

function patchNode(
  canvas: CanvasDocument,
  nodeId: string,
  fn: (n: CanvasNodeData) => CanvasNodeData,
): CanvasDocument {
  const idx = canvas.nodes.findIndex((n) => n.id === nodeId);
  if (idx === -1) return canvas;
  const nodes = canvas.nodes.slice();
  nodes[idx] = fn(nodes[idx]);
  return { ...canvas, nodes };
}

/** Keep locally-streamed text & activities if a stale snapshot would shorten a live message. */
function reconcileMessage(local: NodeMessage | undefined, incoming: NodeMessage): NodeMessage {
  if (!local || !incoming.streaming) return incoming;
  let merged = incoming;
  if (local.content.length > incoming.content.length && local.content.startsWith(incoming.content)) {
    merged = { ...merged, content: local.content };
  }
  if ((local.activities?.length ?? 0) > (incoming.activities?.length ?? 0)) {
    merged = { ...merged, activities: local.activities };
  }
  return merged;
}

function reconcileCanvas(local: CanvasDocument | null, incoming: CanvasDocument): CanvasDocument {
  if (!local || local.id !== incoming.id) return incoming;
  const localNodes = new Map(local.nodes.map((n) => [n.id, n]));
  const nodes = incoming.nodes.map((inc) => {
    const prev = localNodes.get(inc.id);
    if (!prev) return inc;
    const prevMsgs = new Map(prev.messages.map((m) => [m.id, m]));
    let changed = false;
    const messages = inc.messages.map((m) => {
      const r = reconcileMessage(prevMsgs.get(m.id), m);
      if (r !== m) changed = true;
      return r;
    });
    return changed ? { ...inc, messages } : inc;
  });
  return { ...incoming, nodes };
}

function applyWs(state: MeshState, ev: ServerWsEvent): MeshState {
  if (ev.type === 'providers:updated') return state;

  if (ev.type === 'canvas:updated') {
    const summaries = upsertSummary(state.summaries, summarize(ev.canvas));
    if (ev.canvas.id !== state.activeCanvasId) return { ...state, summaries };
    return { ...state, summaries, canvas: reconcileCanvas(state.canvas, ev.canvas) };
  }

  if (ev.type === 'edge:active') {
    if (ev.canvasId !== state.activeCanvasId) return state;
    if (!!state.activeEdges[ev.edgeId] === ev.active) return state;
    const activeEdges = { ...state.activeEdges };
    if (ev.active) activeEdges[ev.edgeId] = true;
    else delete activeEdges[ev.edgeId];
    return { ...state, activeEdges };
  }

  const canvas = state.canvas;
  if (!canvas || ev.canvasId !== canvas.id) return state;

  switch (ev.type) {
    case 'node:status': {
      const next = patchNode(canvas, ev.nodeId, (n) => {
        const finished = FINISHED.has(ev.status);
        return {
          ...n,
          status: ev.status,
          livePreview: ev.livePreview ?? n.livePreview,
          errorMessage: ev.errorMessage ?? (ev.status === 'error' ? n.errorMessage : undefined),
          startedAt: ev.startedAt ?? n.startedAt,
          finishedAt: ev.finishedAt ?? (ev.status === 'running' || ev.status === 'waiting' ? undefined : n.finishedAt),
          worktreePath: ev.worktreePath ?? n.worktreePath,
          worktreeBranch: ev.worktreeBranch ?? n.worktreeBranch,
          messages:
            finished && n.messages.some((m) => m.streaming)
              ? n.messages.map((m) => (m.streaming ? { ...m, streaming: false } : m))
              : n.messages,
        };
      });
      const summaries = upsertSummary(state.summaries, summarize(next));
      return { ...state, canvas: next, summaries };
    }
    case 'node:message': {
      const next = patchNode(canvas, ev.nodeId, (n) => {
        const idx = n.messages.findIndex((m) => m.id === ev.message.id);
        if (idx === -1) return { ...n, messages: [...n.messages, ev.message] };
        const messages = n.messages.slice();
        messages[idx] = reconcileMessage(messages[idx], ev.message);
        return { ...n, messages };
      });
      return { ...state, canvas: next };
    }
    case 'node:chunk': {
      const next = patchNode(canvas, ev.nodeId, (n) => {
        const idx = n.messages.findIndex((m) => m.id === ev.messageId);
        let messages: NodeMessage[];
        if (idx === -1) {
          messages = [
            ...n.messages,
            {
              id: ev.messageId,
              role: 'assistant',
              senderLabel: '',
              content: ev.delta,
              streaming: true,
              createdAt: new Date().toISOString(),
            },
          ];
        } else {
          messages = n.messages.slice();
          const m = messages[idx];
          messages[idx] = { ...m, content: m.content + ev.delta, streaming: true };
        }
        return { ...n, messages, livePreview: ev.livePreview };
      });
      return { ...state, canvas: next };
    }
    case 'node:activity': {
      const next = patchNode(canvas, ev.nodeId, (n) => {
        const idx = n.messages.findIndex((m) => m.id === ev.messageId);
        if (idx === -1) return n;
        const messages = n.messages.slice();
        const m = messages[idx];
        const prevList = m.activities ?? [];
        const aIdx = prevList.findIndex((a) => a.id === ev.activity.id);
        const activities =
          aIdx === -1
            ? [...prevList, ev.activity]
            : prevList.map((a, i) => (i === aIdx ? ev.activity : a));
        messages[idx] = { ...m, activities };
        return {
          ...n,
          messages,
          livePreview: ev.livePreview !== undefined ? ev.livePreview : n.livePreview,
        };
      });
      return { ...state, canvas: next };
    }
    default:
      return state;
  }
}

export function meshReducer(state: MeshState, action: MeshAction): MeshState {
  switch (action.type) {
    case 'summaries':
      return { ...state, summaries: action.summaries, summariesLoaded: true };
    case 'select':
      if (action.canvasId === state.activeCanvasId) return state;
      return { ...state, activeCanvasId: action.canvasId, canvas: null, activeEdges: {} };
    case 'loadCanvas': {
      const summaries = upsertSummary(state.summaries, summarize(action.canvas));
      if (action.canvas.id !== state.activeCanvasId) return { ...state, summaries };
      return { ...state, summaries, canvas: reconcileCanvas(state.canvas, action.canvas) };
    }
    case 'removeCanvas': {
      const summaries = state.summaries.filter((s) => s.id !== action.canvasId);
      if (state.activeCanvasId !== action.canvasId) return { ...state, summaries };
      return { ...state, summaries, activeCanvasId: summaries[0]?.id ?? null, canvas: null, activeEdges: {} };
    }
    case 'ws':
      return applyWs(state, action.event);
    default:
      return state;
  }
}
