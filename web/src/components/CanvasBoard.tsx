import { createContext, memo, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { MouseEvent as ReactMouseEvent } from 'react';
import {
  Background,
  BackgroundVariant,
  BaseEdge,
  Controls,
  EdgeLabelRenderer,
  MarkerType,
  MiniMap,
  ReactFlow,
  ReactFlowProvider,
  applyEdgeChanges,
  applyNodeChanges,
  getBezierPath,
  useReactFlow,
} from '@xyflow/react';
import type {
  Connection,
  Edge,
  EdgeChange,
  EdgeProps,
  NodeChange,
  OnBeforeDelete,
  OnNodeDrag,
  Viewport,
  XYPosition,
} from '@xyflow/react';
import { CheckCheck, ExternalLink, Globe, LayoutGrid, Lock, Maximize2, PackageCheck, PanelRight, Pencil, Play, Plus, Square, Trash2, Users, Zap } from 'lucide-react';
import type { CanvasDocument, CanvasNodeData, DetectedProvider, PermissionMode, ProviderId } from '../../../shared/types';
import { api } from '../api';
import { useI18n } from '../i18n';
import { cn } from '../lib/cn';
import { useSettings } from '../settings';
import { useTheme } from '../theme';
import { errorText, formatUsageParts, sumUsage } from '../util';
import { useToast } from './Toast';
import { AgentNodeCard, NodeCardContext } from './AgentNodeCard';
import type { MeshFlowNode, NodeCardActions, UpstreamProgress } from './AgentNodeCard';
import { isBlankNode } from './NodeBits';
import { PermissionPicker } from './PermissionPicker';
import { PROVIDER_META, ProviderIcon } from './ProviderIcon';
import { Button, IconButton } from './ui/button';

type MeshFlowEdge = Edge<{ active: boolean }, 'mesh'>;

const CARD_W = 280;
const CARD_H = 150;
const MERGE_OVERLAP = 0.28;

/* ===========================
 * Edge
 * =========================== */

const EdgeActionsContext = createContext<{ removeEdge: (id: string) => void; deleteLabel: string } | null>(null);

function MeshEdgeImpl({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  selected,
  data,
  markerEnd,
}: EdgeProps<MeshFlowEdge>) {
  const ctx = useContext(EdgeActionsContext);
  const [path, lx, ly] = getBezierPath({
    sourceX,
    sourceY,
    targetX,
    targetY,
    sourcePosition,
    targetPosition,
    curvature: 0.32,
  });
  const active = !!data?.active;
  return (
    <>
      <BaseEdge
        id={id}
        path={path}
        markerEnd={markerEnd}
        interactionWidth={22}
        className={cn('mesh-edge', active && 'is-active', selected && 'is-selected')}
      />
      {selected && ctx && (
        <EdgeLabelRenderer>
          <div
            className="nodrag nopan pointer-events-auto absolute"
            style={{ transform: `translate(-50%, -50%) translate(${lx}px, ${ly}px)` }}
          >
            <button
              type="button"
              onClick={() => ctx.removeEdge(id)}
              className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-strong)] bg-[var(--popover)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--foreground)] shadow-lg transition-colors hover:border-[var(--destructive)]/40 hover:text-[var(--destructive)]"
            >
              <Trash2 size={12} /> {ctx.deleteLabel}
            </button>
          </div>
        </EdgeLabelRenderer>
      )}
    </>
  );
}
const MeshEdge = memo(MeshEdgeImpl);

const nodeTypes = { mesh: AgentNodeCard };
const edgeTypes = { mesh: MeshEdge };

/* ===========================
 * Board
 * =========================== */

interface BoardProps {
  canvas: CanvasDocument;
  providers: DetectedProvider[];
  activeEdges: Record<string, boolean>;
  initialViewport?: Viewport;
  inspectorOpen: boolean;
  onToggleInspector: () => void;
  onOpenBrowser: () => void;
  onOpenDeliverables: () => void;
  onViewport: (v: Viewport) => void;
  onCanvas: (c: CanvasDocument) => void;
  onOpenNode: (nodeId: string) => void;
}

export function CanvasBoard(props: BoardProps) {
  return (
    <ReactFlowProvider>
      <Board {...props} />
    </ReactFlowProvider>
  );
}

function near(a: XYPosition, b: XYPosition) {
  return Math.abs(a.x - b.x) < 0.5 && Math.abs(a.y - b.y) < 0.5;
}

function Board({
  canvas,
  providers,
  activeEdges,
  initialViewport,
  inspectorOpen,
  onToggleInspector,
  onOpenBrowser,
  onOpenDeliverables,
  onViewport,
  onCanvas,
  onOpenNode,
}: BoardProps) {
  const rf = useReactFlow<MeshFlowNode, MeshFlowEdge>();
  const { t } = useI18n();
  const { settings } = useSettings();
  const { resolvedTheme } = useTheme();
  const toast = useToast();
  const cid = canvas.id;

  const [nodes, setNodes] = useState<MeshFlowNode[]>(() =>
    canvas.nodes.map((cn) => ({ id: cn.id, type: 'mesh' as const, position: cn.position, data: { node: cn } })),
  );
  const [edges, setEdges] = useState<MeshFlowEdge[]>([]);
  const [mergeTargetId, setMergeTargetId] = useState<string | null>(null);
  const [editingTitleNodeId, setEditingTitleNodeId] = useState<string | null>(null);
  const [modelPickerNodeId, setModelPickerNodeId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [ctxMenu, setCtxMenu] = useState<
    | { kind: 'pane'; x: number; y: number; flowPos: XYPosition }
    | { kind: 'node'; x: number; y: number; nodeId: string }
    | null
  >(null);

  const wrapperRef = useRef<HTMLDivElement>(null);
  const ctxMenuRef = useRef<HTMLDivElement>(null);
  const draggingRef = useRef(new Set<string>());
  const dragStartRef = useRef(new Map<string, XYPosition>());
  const pendingPosRef = useRef(new Map<string, XYPosition>());
  const mergeTargetRef = useRef<string | null>(null);
  const lastDragEndRef = useRef(0);
  const createCountRef = useRef(0);

  const fail = useCallback((title: string, err: unknown) => toast.push('error', title, errorText(err, t)), [toast, t]);

  /* ---- sync server nodes → React Flow nodes ---- */
  useEffect(() => {
    setNodes((prev) => {
      const prevMap = new Map(prev.map((n) => [n.id, n]));
      return canvas.nodes.map((cn) => {
        const p = prevMap.get(cn.id);
        let position = cn.position;
        if (draggingRef.current.has(cn.id) && p) {
          position = p.position;
        } else {
          const pending = pendingPosRef.current.get(cn.id);
          if (pending) {
            if (near(pending, cn.position)) pendingPosRef.current.delete(cn.id);
            else position = pending;
          }
        }
        if (p && p.data.node === cn && near(p.position, position)) return p;
        return p
          ? { ...p, position, data: { node: cn } }
          : { id: cn.id, type: 'mesh' as const, position, data: { node: cn } };
      });
    });
  }, [canvas.nodes]);

  const nodeById = useMemo(() => new Map(canvas.nodes.map((n) => [n.id, n])), [canvas.nodes]);

  /* ---- sync edges (strict monochrome arrows) ---- */
  useEffect(() => {
    setEdges((prev) => {
      const selected = new Set(prev.filter((e) => e.selected).map((e) => e.id));
      const activeColor = resolvedTheme === 'light' ? '#18181b' : '#fafafa';
      const idleColor = resolvedTheme === 'light' ? 'rgba(113,113,122,0.55)' : 'rgba(161,161,170,0.5)';
      return canvas.edges.map((e) => {
        const s = nodeById.get(e.source)?.status;
        const tg = nodeById.get(e.target)?.status;
        const active = !!activeEdges[e.id] || s === 'running' || (tg === 'waiting' && s !== 'done' && s !== 'error');
        const color = active ? activeColor : idleColor;
        return {
          id: e.id,
          source: e.source,
          target: e.target,
          type: 'mesh' as const,
          selected: selected.has(e.id),
          data: { active },
          zIndex: active ? 1 : 0,
          markerEnd: { type: MarkerType.ArrowClosed, color, width: 15, height: 15 },
        };
      });
    });
  }, [canvas.edges, nodeById, activeEdges, resolvedTheme]);

  const onNodesChange = useCallback((changes: NodeChange<MeshFlowNode>[]) => {
    setNodes((ns) => applyNodeChanges(changes.filter((c) => c.type !== 'remove'), ns));
  }, []);
  const onEdgesChange = useCallback((changes: EdgeChange<MeshFlowEdge>[]) => {
    setEdges((es) => applyEdgeChanges(changes.filter((c) => c.type !== 'remove'), es));
  }, []);

  /* ---- node CRUD ---- */
  const createNodeAt = useCallback(
    async (flowPos: XYPosition) => {
      try {
        const r = await api.createNode(cid, {
          position: { x: Math.round(flowPos.x - CARD_W / 2), y: Math.round(flowPos.y - 50) },
          kind: 'blank',
        });
        onCanvas(r.canvas);
        setModelPickerNodeId(null);
        setEditingTitleNodeId(r.node.id);
      } catch (err) {
        fail(t('requestFailed'), err);
      }
    },
    [cid, onCanvas, fail, t],
  );

  const createNodeAtCenter = useCallback(() => {
    const rect = wrapperRef.current?.getBoundingClientRect();
    if (!rect) return;
    const k = createCountRef.current++ % 6;
    const p = rf.screenToFlowPosition({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
    void createNodeAt({ x: p.x + k * 28, y: p.y + k * 28 });
  }, [rf, createNodeAt]);

  const removeNode = useCallback(
    async (nodeId: string) => {
      try {
        const r = await api.deleteNode(cid, nodeId);
        onCanvas(r.canvas);
      } catch (err) {
        fail(t('requestFailed'), err);
      }
    },
    [cid, onCanvas, fail, t],
  );

  const removeEdge = useCallback(
    async (edgeId: string) => {
      try {
        const r = await api.deleteEdge(cid, edgeId);
        onCanvas(r.canvas);
      } catch (err) {
        fail(t('requestFailed'), err);
      }
    },
    [cid, onCanvas, fail, t],
  );

  const providerMap = useMemo(
    () => new Map(providers.map((p) => [p.id, p] as [ProviderId, DetectedProvider])),
    [providers],
  );

  const delegatedByNodeId = useMemo(() => {
    const map = new Map<string, { fromTitle: string; task: string }>();
    for (const e of canvas.edges) {
      const parent = nodeById.get(e.source);
      const task = parent?.delegatedTasks?.[e.target];
      if (parent && task?.trim()) {
        map.set(e.target, { fromTitle: parent.title || t('untitledNode'), task: task.trim() });
      }
    }
    return map;
  }, [canvas.edges, nodeById, t]);

  const upstreamProgressByNodeId = useMemo(() => {
    const map = new Map<string, UpstreamProgress>();
    for (const n of canvas.nodes) {
      const parentEdges = canvas.edges.filter((e) => e.target === n.id);
      if (parentEdges.length === 0) continue;
      let ready = 0;
      let awaiting = 0;
      let failed = 0;
      for (const e of parentEdges) {
        const p = nodeById.get(e.source);
        if (!p) continue;
        if (p.status === 'error') failed += 1;
        else if (p.status === 'done' && !p.awaitingApproval && !p.reworkRequest) ready += 1;
        else if (p.status === 'done' && p.awaitingApproval) awaiting += 1;
      }
      map.set(n.id, { total: parentEdges.length, ready, awaiting, failed });
    }
    return map;
  }, [canvas.nodes, canvas.edges, nodeById]);

  const upstreamReadyIds = useMemo(() => {
    const ready = new Set<string>();
    for (const n of canvas.nodes) {
      if (n.status !== 'idle' || isBlankNode(n)) continue;
      const parentEdges = canvas.edges.filter((e) => e.target === n.id);
      if (parentEdges.length === 0) continue;
      if (
        parentEdges.every((e) => {
          const p = nodeById.get(e.source);
          return p?.status === 'done' && !p.awaitingApproval && !p.reworkRequest;
        })
      ) {
        ready.add(n.id);
      }
    }
    return ready;
  }, [canvas.nodes, canvas.edges, nodeById]);

  const renameNode = useCallback(
    async (nodeId: string, title: string) => {
      setEditingTitleNodeId(null);
      const trimmed = title.trim();
      if (!trimmed) return;
      try {
        const r = await api.updateNode(cid, nodeId, { title: trimmed });
        onCanvas(r.canvas);
      } catch (err) {
        fail(t('requestFailed'), err);
      }
    },
    [cid, onCanvas, fail, t],
  );

  const setNodeModel = useCallback(
    async (nodeId: string, pick: { provider: ProviderId; model: string; effort?: string }) => {
      const existing = nodeById.get(nodeId);
      const prov = providerMap.get(pick.provider);
      const modelOpt = prov?.models.find((m) => m.id === pick.model);
      const provLabel = prov?.displayName ?? PROVIDER_META[pick.provider]?.name ?? pick.provider;
      const memberLabel = `${provLabel} ${modelOpt?.label ?? pick.model}`.trim();
      const firstId = existing?.members[0]?.id ?? `m-${Date.now().toString(36)}`;
      const isDefaultTitle =
        !existing?.title?.trim() ||
        existing.title === 'Untitled Node' ||
        existing.title === 'Blank Node' ||
        existing.title === provLabel ||
        (existing.members[0] && existing.title === existing.members[0].label) ||
        Object.values(PROVIDER_META).some((m) => m.name === existing.title);
      const wasBlank = !existing || isBlankNode(existing);
      try {
        const r = await api.updateNode(cid, nodeId, {
          kind: 'agent',
          members: [
            {
              id: firstId,
              provider: pick.provider,
              model: pick.model,
              ...(pick.effort ? { effort: pick.effort } : {}),
              label: memberLabel,
            },
          ],
          ...(wasBlank && isDefaultTitle ? { title: provLabel } : {}),
        });
        onCanvas(r.canvas);
        // After picking a model on a fresh/default-named card, immediately focus inline naming so you can label its role!
        if (isDefaultTitle) {
          setTimeout(() => setEditingTitleNodeId(nodeId), 40);
        }
      } catch (err) {
        fail(t('requestFailed'), err);
      }
    },
    [cid, nodeById, providerMap, onCanvas, fail, t],
  );

  const setNodePermission = useCallback(
    async (nodeId: string, permissionMode: PermissionMode) => {
      try {
        const r = await api.updateNode(cid, nodeId, { permissionMode });
        onCanvas(r.canvas);
      } catch (err) {
        fail(t('requestFailed'), err);
      }
    },
    [cid, onCanvas, fail, t],
  );

  const cardActions = useMemo<NodeCardActions>(
    () => ({
      providers: providerMap,
      providersList: providers,
      mergeTargetId,
      upstreamReadyIds,
      delegatedByNodeId,
      upstreamProgressByNodeId,
      editingTitleNodeId,
      modelPickerNodeId,
      startRename: (id) => {
        setModelPickerNodeId(null);
        setEditingTitleNodeId(id);
      },
      stopRename: () => setEditingTitleNodeId(null),
      rename: (id, title) => void renameNode(id, title),
      setModelPickerNodeId,
      setNodeModel: (id, pick) => void setNodeModel(id, pick),
      setNodePermission: (id, mode) => void setNodePermission(id, mode),
      open: onOpenNode,
      run: (id) => api.runNode(cid, id).catch((err) => fail(t('requestFailed'), err)),
      approve: (id) =>
        api
          .approveNode(cid, id)
          .then((r) => toast.push('success', t('approvedNextToast', { n: r.startedNodeIds.length })))
          .catch((err) => fail(t('requestFailed'), err)),
      stop: (id) => api.stopNode(cid, id).catch((err) => fail(t('requestFailed'), err)),
      remove: (id) => void removeNode(id),
    }),
    [
      providerMap,
      providers,
      mergeTargetId,
      upstreamReadyIds,
      delegatedByNodeId,
      upstreamProgressByNodeId,
      editingTitleNodeId,
      modelPickerNodeId,
      renameNode,
      setNodeModel,
      setNodePermission,
      onOpenNode,
      cid,
      fail,
      t,
      toast,
      removeNode,
    ],
  );

  const edgeActions = useMemo(
    () => ({ removeEdge: (id: string) => void removeEdge(id), deleteLabel: t('deleteEdge') }),
    [removeEdge, t],
  );

  /* ---- wiring ---- */
  const onConnect = useCallback(
    async (conn: Connection) => {
      if (!conn.source || !conn.target || conn.source === conn.target) return;
      try {
        const r = await api.createEdge(cid, { source: conn.source, target: conn.target });
        onCanvas(r.canvas);
      } catch (err) {
        fail(t('edgeRejected'), err);
      }
    },
    [cid, onCanvas, fail, t],
  );

  const isValidConnection = useCallback(
    (c: Connection | MeshFlowEdge) =>
      !!c.source &&
      !!c.target &&
      c.source !== c.target &&
      !canvas.edges.some((e) => e.source === c.source && e.target === c.target),
    [canvas.edges],
  );

  const onBeforeDelete = useCallback<OnBeforeDelete<MeshFlowNode, MeshFlowEdge>>(
    async ({ nodes: delNodes, edges: delEdges }) => {
      const nodeIds = new Set(delNodes.map((n) => n.id));
      const live = delNodes.some((n) => n.data.node.status === 'running' || n.data.node.status === 'waiting');
      if (live && settings.confirmDeleteRunning && !window.confirm(t('confirmDeleteRunning'))) return false;
      for (const n of delNodes) await removeNode(n.id);
      for (const e of delEdges) {
        if (nodeIds.has(e.source) || nodeIds.has(e.target)) continue;
        await removeEdge(e.id);
      }
      return false;
    },
    [removeNode, removeEdge, t, settings.confirmDeleteRunning],
  );

  /* ---- drag-to-merge ---- */
  const findMergeTarget = useCallback(
    (dragged: MeshFlowNode): string | null => {
      if (isBlankNode(dragged.data.node)) return null;
      const aw = dragged.measured?.width ?? CARD_W;
      const ah = dragged.measured?.height ?? CARD_H;
      const ax = dragged.position.x;
      const ay = dragged.position.y;
      let best: string | null = null;
      let bestRatio = MERGE_OVERLAP;
      for (const other of rf.getNodes()) {
        if (other.id === dragged.id || isBlankNode(other.data.node)) continue;
        const bw = other.measured?.width ?? CARD_W;
        const bh = other.measured?.height ?? CARD_H;
        const ix = Math.max(0, Math.min(ax + aw, other.position.x + bw) - Math.max(ax, other.position.x));
        const iy = Math.max(0, Math.min(ay + ah, other.position.y + bh) - Math.max(ay, other.position.y));
        const ratio = (ix * iy) / Math.min(aw * ah, bw * bh);
        if (ratio > bestRatio) {
          bestRatio = ratio;
          best = other.id;
        }
      }
      return best;
    },
    [rf],
  );

  const onNodeDragStart = useCallback<OnNodeDrag<MeshFlowNode>>((_e, _node, dragged) => {
    for (const n of dragged) {
      draggingRef.current.add(n.id);
      dragStartRef.current.set(n.id, { ...n.position });
    }
  }, []);

  const onNodeDrag = useCallback<OnNodeDrag<MeshFlowNode>>(
    (_e, node, dragged) => {
      const target = dragged.length === 1 ? findMergeTarget(node) : null;
      if (target !== mergeTargetRef.current) {
        mergeTargetRef.current = target;
        setMergeTargetId(target);
      }
    },
    [findMergeTarget],
  );

  const onNodeDragStop = useCallback<OnNodeDrag<MeshFlowNode>>(
    async (_e, node, dragged) => {
      lastDragEndRef.current = performance.now();
      const target = mergeTargetRef.current;
      mergeTargetRef.current = null;
      setMergeTargetId(null);
      const moved = dragged.length ? dragged : [node];
      for (const n of moved) draggingRef.current.delete(n.id);

      if (target && moved.length === 1) {
        try {
          const r = await api.mergeNodes(cid, { sourceNodeId: node.id, targetNodeId: target });
          onCanvas(r.canvas);
          toast.push('success', t('merged'));
        } catch (err) {
          const back = dragStartRef.current.get(node.id);
          if (back) setNodes((ns) => ns.map((x) => (x.id === node.id ? { ...x, position: back } : x)));
          fail(t('mergeFailed'), err);
        }
        return;
      }

      await Promise.all(
        moved.map(async (n) => {
          const start = dragStartRef.current.get(n.id);
          dragStartRef.current.delete(n.id);
          if (start && near(start, n.position)) return;
          const position = { x: Math.round(n.position.x), y: Math.round(n.position.y) };
          pendingPosRef.current.set(n.id, position);
          try {
            const r = await api.updateNode(cid, n.id, { position });
            onCanvas(r.canvas);
          } catch (err) {
            pendingPosRef.current.delete(n.id);
            fail(t('requestFailed'), err);
          }
        }),
      );
    },
    [cid, onCanvas, toast, fail, t],
  );

  const onNodeClick = useCallback(
    (e: ReactMouseEvent, node: MeshFlowNode) => {
      if (e.shiftKey || e.metaKey || e.ctrlKey) return;
      if (editingTitleNodeId === node.id || modelPickerNodeId === node.id) return;
      if (performance.now() - lastDragEndRef.current < 250) return;
      onOpenNode(node.id);
    },
    [onOpenNode, editingTitleNodeId, modelPickerNodeId],
  );

  const onWrapperDoubleClick = useCallback(
    (e: ReactMouseEvent) => {
      const el = e.target as HTMLElement;
      if (!el.classList.contains('react-flow__pane')) return;
      void createNodeAt(rf.screenToFlowPosition({ x: e.clientX, y: e.clientY }));
    },
    [rf, createNodeAt],
  );

  /* ---- toolbar ---- */
  const selectedNodes = useMemo(() => nodes.filter((n) => n.selected).map((n) => n.data.node), [nodes]);
  const selectedConfigured = useMemo(
    () => selectedNodes.filter((n) => !isBlankNode(n)),
    [selectedNodes],
  );
  const selectedCount = selectedNodes.length;
  const permissionTargetNodes = selectedNodes.length > 0 ? selectedNodes : canvas.nodes;
  const batchPermissionValue = useMemo<PermissionMode | 'mixed'>(() => {
    if (permissionTargetNodes.length === 0) return settings.defaultPermissionMode;
    const first = permissionTargetNodes[0].permissionMode ?? 'workspace';
    return permissionTargetNodes.every((n) => (n.permissionMode ?? 'workspace') === first) ? first : 'mixed';
  }, [permissionTargetNodes, settings.defaultPermissionMode]);

  const setBatchPermission = useCallback(
    async (permissionMode: PermissionMode) => {
      const targets = permissionTargetNodes.filter(
        (n) => n.status !== 'running' && (n.permissionMode ?? 'workspace') !== permissionMode,
      );
      if (targets.length === 0) return;
      setBusy(true);
      try {
        let latest = canvas;
        for (const n of targets) {
          const r = await api.updateNode(cid, n.id, { permissionMode });
          latest = r.canvas;
        }
        onCanvas(latest);
        const modeLabel =
          permissionMode === 'plan'
            ? t('permPlan')
            : permissionMode === 'full'
            ? t('permFull')
            : t('permWorkspace');
        toast.push('success', t('permBatchApplied', { n: targets.length, mode: modeLabel }));
      } catch (err) {
        fail(t('requestFailed'), err);
      } finally {
        setBusy(false);
      }
    },
    [permissionTargetNodes, canvas, cid, onCanvas, toast, fail, t],
  );

  const mergeSelected = useCallback(async () => {
    if (selectedConfigured.length < 2) return;
    const sorted = [...selectedConfigured].sort((a, b) => b.members.length - a.members.length);
    const target = sorted[0];
    setBusy(true);
    try {
      for (const src of sorted.slice(1)) {
        const r = await api.mergeNodes(cid, { sourceNodeId: src.id, targetNodeId: target.id });
        onCanvas(r.canvas);
      }
      toast.push('success', t('merged'));
    } catch (err) {
      fail(t('mergeFailed'), err);
    } finally {
      setBusy(false);
    }
  }, [selectedConfigured, cid, onCanvas, toast, fail, t]);

  const runAll = useCallback(async () => {
    if (!canvas.nodes.some((n) => !isBlankNode(n))) {
      toast.push('info', t('nothingToRun'));
      return;
    }
    try {
      const r = await api.runCanvas(cid);
      toast.push('success', t('runAll'), t('runStarted', { s: r.startedNodeIds.length, w: r.waitingNodeIds.length }));
    } catch (err) {
      fail(t('requestFailed'), err);
    }
  }, [canvas.nodes, cid, toast, fail, t]);

  const stopAll = useCallback(async () => {
    try {
      await api.stopCanvas(cid);
    } catch (err) {
      fail(t('requestFailed'), err);
    }
  }, [cid, fail, t]);

  const awaitingApprovalCount = canvas.nodes.filter((n) => n.status === 'done' && n.awaitingApproval).length;
  const approveAll = useCallback(async () => {
    try {
      const r = await api.approveAll(cid);
      if (r.approvedNodeIds.length > 0) {
        toast.push('success', t('approveAllToast', { a: r.approvedNodeIds.length, s: r.startedNodeIds.length }));
      }
    } catch (err) {
      fail(t('requestFailed'), err);
    }
  }, [cid, toast, t, fail]);

  const autoLayout = useCallback(async () => {
    if (canvas.nodes.length < 2) return;
    // Longest-path topological layering so 1+N+1, N+1+N, and skip-layer DAGs align symmetrically
    const ids = new Set(canvas.nodes.map((n) => n.id));
    const indeg = new Map<string, number>();
    const children = new Map<string, string[]>();
    const parents = new Map<string, string[]>();
    for (const n of canvas.nodes) {
      indeg.set(n.id, 0);
      children.set(n.id, []);
      parents.set(n.id, []);
    }
    for (const e of canvas.edges) {
      if (!ids.has(e.source) || !ids.has(e.target)) continue;
      children.get(e.source)!.push(e.target);
      parents.get(e.target)!.push(e.source);
      indeg.set(e.target, (indeg.get(e.target) ?? 0) + 1);
    }
    const layer = new Map<string, number>();
    const queue = canvas.nodes.filter((n) => (indeg.get(n.id) ?? 0) === 0).map((n) => n.id);
    for (const id of queue) layer.set(id, 0);
    while (queue.length > 0) {
      const cur = queue.shift()!;
      const curL = layer.get(cur) ?? 0;
      for (const nxt of children.get(cur) ?? []) {
        layer.set(nxt, Math.max(layer.get(nxt) ?? 0, curL + 1));
        const rem = (indeg.get(nxt) ?? 1) - 1;
        indeg.set(nxt, rem);
        if (rem === 0) queue.push(nxt);
      }
    }
    const groups = new Map<number, CanvasNodeData[]>();
    for (const n of canvas.nodes) {
      const l = layer.get(n.id) ?? 0;
      const arr = groups.get(l) ?? [];
      arr.push(n);
      groups.set(l, arr);
    }
    const colGap = 356;
    const rowGap = 186;
    const placedY = new Map<string, number>();
    const nextPositions = new Map<string, XYPosition>();
    const sortedLayers = [...groups.keys()].sort((a, b) => a - b);
    for (const l of sortedLayers) {
      const list = groups.get(l)!;
      // Sort by average parent Y (barycenter) to minimize edge crossings on N+1+N / 1+N+1
      list.sort((a, b) => {
        const avgY = (n: CanvasNodeData) => {
          const ps = (parents.get(n.id) ?? []).map((pid) => placedY.get(pid)).filter((v): v is number => v !== undefined);
          return ps.length > 0 ? ps.reduce((s, v) => s + v, 0) / ps.length : n.position.y;
        };
        return avgY(a) - avgY(b) || a.position.y - b.position.y;
      });
      const startY = -((list.length - 1) * rowGap) / 2;
      list.forEach((n, idx) => {
        const y = Math.round(startY + idx * rowGap);
        const x = Math.round(l * colGap);
        placedY.set(n.id, y);
        nextPositions.set(n.id, { x, y });
      });
    }
    setNodes((prev) =>
      prev.map((fn) => {
        const pos = nextPositions.get(fn.id);
        return pos ? { ...fn, position: pos } : fn;
      }),
    );
    for (const [id, pos] of nextPositions) pendingPosRef.current.set(id, pos);
    setBusy(true);
    try {
      let latest = canvas;
      for (const [id, position] of nextPositions) {
        const cur = nodeById.get(id);
        if (cur && near(cur.position, position)) continue;
        const r = await api.updateNode(cid, id, { position });
        latest = r.canvas;
      }
      onCanvas(latest);
      requestAnimationFrame(() => void rf.fitView({ padding: 0.22, maxZoom: 1.05, duration: 240 }));
    } catch (err) {
      fail(t('requestFailed'), err);
    } finally {
      setBusy(false);
    }
  }, [canvas, cid, nodeById, onCanvas, rf, fail, t]);

  const effectiveAutoCascade = canvas.autoCascade ?? settings.autoCascadeDownstream;
  const toggleAutoCascade = useCallback(async () => {
    try {
      const r = await api.updateCanvas(cid, { autoCascade: !effectiveAutoCascade });
      onCanvas(r.canvas);
    } catch (err) {
      fail(t('requestFailed'), err);
    }
  }, [cid, effectiveAutoCascade, onCanvas, fail, t]);

  const doneCount = canvas.nodes.filter((n) => n.status === 'done').length;
  const outputCount = canvas.nodes.filter(
    (n) => Boolean(n.lastOutput?.trim()) || n.messages.some((m) => m.role === 'assistant' && m.content.trim()),
  ).length;
  const pendingConfigured = canvas.nodes.filter(
    (n) =>
      !isBlankNode(n) &&
      (Boolean(n.prompt.trim()) || delegatedByNodeId.has(n.id)) &&
      n.status !== 'done' &&
      n.status !== 'running' &&
      n.status !== 'waiting',
  );

  const runPending = useCallback(async () => {
    if (pendingConfigured.length === 0) return;
    try {
      const r = await api.runCanvas(
        cid,
        pendingConfigured.map((n) => n.id),
      );
      if (r.startedNodeIds.length === 0 && r.waitingNodeIds.length === 0) {
        toast.push('info', t('nothingToRun'));
      } else {
        toast.push('info', t('runStarted', { s: r.startedNodeIds.length, w: r.waitingNodeIds.length }));
      }
    } catch (err) {
      fail(t('requestFailed'), err);
    }
  }, [cid, pendingConfigured, toast, t, fail]);

  const createQuickProviderNode = useCallback(
    async (provider: DetectedProvider, atFlowPos?: XYPosition, openModelPickerOnCanvas = true) => {
      const box = wrapperRef.current?.getBoundingClientRect();
      const offset = (createCountRef.current++ % 6) * 24;
      const pos = atFlowPos
        ? { x: atFlowPos.x - CARD_W / 2, y: atFlowPos.y - 50 }
        : box
        ? rf.screenToFlowPosition({
            x: box.left + box.width / 2 - CARD_W / 2 + offset,
            y: box.top + box.height / 2 - CARD_H / 2 + offset,
          })
        : { x: 180 + offset, y: 140 + offset };
      try {
        const modelOpt = provider.models.find((m) => m.id === provider.defaultModel) ?? provider.models[0];
        const r = await api.createNode(cid, {
          position: { x: Math.round(pos.x), y: Math.round(pos.y) },
          kind: 'agent',
          title: provider.displayName,
          members: [
            {
              id: `m-${Date.now().toString(36)}`,
              provider: provider.id,
              model: modelOpt?.id ?? provider.defaultModel,
              effort: provider.defaultEffort,
              label: `${provider.displayName} ${modelOpt?.label ?? provider.defaultModel}`,
            },
          ],
        });
        onCanvas(r.canvas);
        if (openModelPickerOnCanvas) {
          setEditingTitleNodeId(null);
          // Immediately open the inline model picker on the newly created card so the user picks exact model & effort right on the canvas!
          setTimeout(() => setModelPickerNodeId(r.node.id), 40);
        }
      } catch (err) {
        fail(t('requestFailed'), err);
      }
    },
    [cid, rf, onCanvas, fail, t],
  );

  /* ---- context menu (intercepts Chrome native menu on canvas & nodes) ---- */
  const clampMenuPos = useCallback((clientX: number, clientY: number, estW = 212, estH = 260) => {
    const pad = 10;
    const x = Math.min(Math.max(pad, clientX), Math.max(pad, window.innerWidth - estW - pad));
    const y = Math.min(Math.max(pad, clientY), Math.max(pad, window.innerHeight - estH - pad));
    return { x, y };
  }, []);

  const openPaneMenu = useCallback(
    (clientX: number, clientY: number) => {
      const flowPos = rf.screenToFlowPosition({ x: clientX, y: clientY });
      const { x, y } = clampMenuPos(clientX, clientY, 220, 290);
      setCtxMenu({ kind: 'pane', x, y, flowPos });
    },
    [rf, clampMenuPos],
  );

  const onPaneContextMenu = useCallback(
    (e: MouseEvent | ReactMouseEvent) => {
      e.preventDefault();
      e.stopPropagation();
      openPaneMenu(e.clientX, e.clientY);
    },
    [openPaneMenu],
  );

  const onNodeContextMenu = useCallback(
    (e: ReactMouseEvent, node: MeshFlowNode) => {
      e.preventDefault();
      e.stopPropagation();
      const { x, y } = clampMenuPos(e.clientX, e.clientY, 196, 180);
      setCtxMenu({ kind: 'node', x, y, nodeId: node.id });
    },
    [clampMenuPos],
  );

  const onWrapperContextMenu = useCallback(
    (e: ReactMouseEvent) => {
      // Catch right-clicks anywhere inside the canvas viewport (including empty hint overlay)
      e.preventDefault();
      const el = e.target as HTMLElement;
      if (el.closest('.react-flow__node')) return;
      openPaneMenu(e.clientX, e.clientY);
    },
    [openPaneMenu],
  );

  useEffect(() => {
    if (!ctxMenu) return;
    const onPointerDown = (e: PointerEvent) => {
      if (ctxMenuRef.current && ctxMenuRef.current.contains(e.target as Node)) return;
      setCtxMenu(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setCtxMenu(null);
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [ctxMenu]);

  const runningCount = canvas.nodes.filter((n) => n.status === 'running').length;
  const anyLive = canvas.nodes.some((n) => n.status === 'running' || n.status === 'waiting');
  const availableProviders = providers.filter((p) => p.available);
  const workspaceShort =
    canvas.workspaceDir.replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean).pop() || canvas.workspaceDir;

  const minimapColor = useCallback((n: MeshFlowNode) => {
    const d: CanvasNodeData = n.data.node;
    if (d.status === 'error') return '#ef4444';
    if (d.status === 'running') return '#22c55e';
    if (d.members[0]) return PROVIDER_META[d.members[0].provider]?.color ?? '#71717a';
    return '#52525b';
  }, []);

  const canvasUsage = useMemo(() => sumUsage(canvas.nodes.map((n) => n.usage)), [canvas.nodes]);
  const canvasUsageParts = useMemo(() => (canvasUsage ? formatUsageParts(canvasUsage) : null), [canvasUsage]);

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--background)]">
      {/* Unified 40px Workbench Header */}
      <header className="flex h-10 shrink-0 items-center justify-between gap-3 border-b border-[var(--border)] px-3">
        <div className="flex min-w-0 items-center gap-1.5 text-[12.5px]">
          <span className="truncate font-mono text-[11.5px] text-[var(--muted-foreground)]">{workspaceShort}</span>
          <span className="text-[var(--muted-foreground)]/40">/</span>
          <span className="truncate font-medium text-[var(--foreground)]">{canvas.name}</span>

          {runningCount > 0 && (
            <span className="ml-1.5 inline-flex items-center gap-1 font-mono text-[11px] text-[var(--success)]">
              <span className="h-1.5 w-1.5 rounded-full bg-[var(--success)] animate-pulse" />
              {t('runningCount', { n: runningCount })}
            </span>
          )}
          {canvasUsageParts && (
            <span
              title={canvasUsageParts.tooltip}
              className="ml-1.5 hidden rounded bg-[var(--secondary)] px-1.5 py-0.5 font-mono text-[10.5px] tabular-nums text-[var(--muted-foreground)] lg:inline-flex"
            >
              {canvasUsageParts.compact}
            </span>
          )}
          {selectedCount > 0 && (
            <span className="ml-1.5 font-mono text-[11px] text-[var(--muted-foreground)]">
              {t('selected', { n: selectedCount })}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          <Button variant="ghost" size="sm" onClick={createNodeAtCenter} className="text-[var(--foreground)]">
            <Plus size={13} />
            <span>{t('newNode')}</span>
          </Button>

          {canvas.nodes.length >= 2 && (
            <>
              <Button
                variant="ghost"
                size="sm"
                disabled={busy}
                onClick={() => void autoLayout()}
                title={t('autoLayout')}
              >
                <LayoutGrid size={12} />
                <span>{t('autoLayout')}</span>
              </Button>
              <Button
                variant="ghost"
                size="sm"
                active={effectiveAutoCascade}
                onClick={() => void toggleAutoCascade()}
                title={effectiveAutoCascade ? t('cascadeAutoTip') : t('cascadeManualTip')}
              >
                {effectiveAutoCascade ? <Zap size={12} /> : <Lock size={11.5} />}
                <span>{effectiveAutoCascade ? t('cascadeAutoLabel') : t('cascadeManualLabel')}</span>
              </Button>
            </>
          )}

          {canvas.nodes.length > 0 && (
            <PermissionPicker
              placement="down"
              value={batchPermissionValue}
              disabled={busy}
              headerLabel={
                selectedCount > 0
                  ? t('permBatchSelectedTitle', { n: selectedCount })
                  : t('permBatchAllTitle', { n: canvas.nodes.length })
              }
              triggerTitle={
                selectedCount > 0
                  ? t('permBatchSelectedTitle', { n: selectedCount })
                  : t('permBatchAllTitle', { n: canvas.nodes.length })
              }
              onChange={(mode) => void setBatchPermission(mode)}
            />
          )}

          {awaitingApprovalCount > 0 && (
            <Button
              variant="primary"
              size="sm"
              onClick={() => void approveAll()}
            >
              <CheckCheck size={12} />
              <span>{t('approveAllBtn', { n: awaitingApprovalCount })}</span>
            </Button>
          )}

          {selectedConfigured.length >= 2 && (
            <Button variant="subtle" size="sm" disabled={busy} title={t('mergeHint')} onClick={mergeSelected}>
              <Users size={12} />
              <span>{t('mergeGroupChat')}</span>
            </Button>
          )}

          {anyLive && (
            <Button variant="danger" size="sm" onClick={stopAll}>
              <Square size={10} fill="currentColor" />
              <span>{t('stopAll')}</span>
            </Button>
          )}

          {doneCount > 0 && pendingConfigured.length > 0 ? (
            <>
              <Button variant="ghost" size="sm" onClick={runAll}>
                <Play size={10} fill="currentColor" />
                <span>{t('rerunAll')}</span>
              </Button>
              <Button variant="primary" size="sm" onClick={() => void runPending()} title={t('runPendingTip')}>
                <Play size={10} fill="currentColor" />
                <span>{t('runPending', { n: pendingConfigured.length })}</span>
              </Button>
            </>
          ) : (
            canvas.nodes.length > 0 && (
              <Button variant="primary" size="sm" onClick={runAll}>
                <Play size={10} fill="currentColor" />
                <span>{t('runAll')}</span>
              </Button>
            )
          )}

          {outputCount > 0 && (
            <Button
              variant="subtle"
              size="sm"
              onClick={onOpenDeliverables}
              title={t('deliverablesBtnTip')}
            >
              <PackageCheck size={12} />
              <span>{t('deliverablesBtn', { n: outputCount })}</span>
            </Button>
          )}

          <span className="mx-1 h-3.5 w-px bg-[var(--border)]" />

          <IconButton size="sm" onClick={onOpenBrowser} title={t('previewOpenBtn')}>
            <Globe size={13} />
          </IconButton>

          <IconButton size="sm" active={inspectorOpen} onClick={onToggleInspector} title={t('inspectorToggle')}>
            <PanelRight size={13} />
          </IconButton>
        </div>
      </header>

      {/* Canvas Viewport */}
      <div
        className="relative min-h-0 flex-1"
        ref={wrapperRef}
        onDoubleClick={onWrapperDoubleClick}
        onContextMenu={onWrapperContextMenu}
      >
        <NodeCardContext.Provider value={cardActions}>
          <EdgeActionsContext.Provider value={edgeActions}>
            <ReactFlow<MeshFlowNode, MeshFlowEdge>
              nodes={nodes}
              edges={edges}
              nodeTypes={nodeTypes}
              edgeTypes={edgeTypes}
              onNodesChange={onNodesChange}
              onEdgesChange={onEdgesChange}
              onConnect={onConnect}
              isValidConnection={isValidConnection}
              onBeforeDelete={onBeforeDelete}
              onNodeDragStart={onNodeDragStart}
              onNodeDrag={onNodeDrag}
              onNodeDragStop={onNodeDragStop}
              onNodeClick={onNodeClick}
              onPaneContextMenu={onPaneContextMenu}
              onNodeContextMenu={onNodeContextMenu}
              onPaneClick={() => setCtxMenu(null)}
              onMoveStart={() => setCtxMenu(null)}
              onMoveEnd={(_e, vp) => onViewport(vp)}
              defaultViewport={initialViewport}
              fitView={!initialViewport}
              fitViewOptions={{ padding: 0.25, maxZoom: 1.1 }}
              colorMode={resolvedTheme}
              zoomOnDoubleClick={false}
              deleteKeyCode={['Delete', 'Backspace']}
              multiSelectionKeyCode={['Shift', 'Meta', 'Control']}
              selectionKeyCode="Shift"
              connectionRadius={36}
              minZoom={0.2}
              maxZoom={2}
              proOptions={{ hideAttribution: true }}
              defaultEdgeOptions={{ type: 'mesh' }}
              connectionLineStyle={{
                stroke: resolvedTheme === 'light' ? '#18181b' : '#d4d4d8',
                strokeWidth: 1.75,
              }}
            >
              {settings.canvasBackground !== 'none' && (
                <Background
                  variant={
                    settings.canvasBackground === 'lines' ? BackgroundVariant.Lines : BackgroundVariant.Dots
                  }
                  gap={settings.canvasBackground === 'lines' ? 24 : 22}
                  size={settings.canvasBackground === 'lines' ? 1 : 1.8}
                  color={
                    settings.canvasBackground === 'lines'
                      ? resolvedTheme === 'light'
                        ? 'rgba(15, 23, 42, 0.08)'
                        : 'rgba(255, 255, 255, 0.06)'
                      : resolvedTheme === 'light'
                        ? 'rgba(15, 23, 42, 0.22)'
                        : 'rgba(255, 255, 255, 0.14)'
                  }
                />
              )}
              {canvas.nodes.length > 0 && <Controls showInteractive={false} position="bottom-left" />}
              {settings.showMiniMap && canvas.nodes.length >= 2 && (
                <MiniMap
                  position="bottom-right"
                  pannable
                  zoomable
                  nodeColor={minimapColor}
                  nodeStrokeWidth={0}
                  nodeBorderRadius={4}
                  maskColor={resolvedTheme === 'light' ? 'rgba(244,244,245,0.75)' : 'rgba(9,9,11,0.75)'}
                  bgColor={resolvedTheme === 'light' ? '#ffffff' : '#121215'}
                />
              )}
            </ReactFlow>
          </EdgeActionsContext.Provider>
        </NodeCardContext.Provider>

        {/* Quiet workbench empty canvas guide */}
        {canvas.nodes.length === 0 && (
          <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center px-6 text-center">
            <h1 className="text-[15px] font-medium tracking-[-0.015em] text-[var(--foreground)]">
              {t('emptyCanvasTitle')}
            </h1>
            <p className="mt-1.5 max-w-[420px] text-[12px] leading-relaxed text-[var(--muted-foreground)]">
              {t('emptyCanvasBody')}
            </p>
            <div className="pointer-events-auto mt-5 flex max-w-[520px] flex-wrap items-center justify-center gap-1.5">
              <Button variant="primary" size="md" onClick={createNodeAtCenter}>
                <Plus size={13} />
                <span>{t('newNode')}</span>
              </Button>

              {availableProviders.map((p) => (
                <Button
                  key={p.id}
                  variant="subtle"
                  size="md"
                  onClick={() => void createQuickProviderNode(p)}
                >
                  <ProviderIcon provider={p.id} size={14} tile={false} />
                  <span>{p.displayName}</span>
                </Button>
              ))}
            </div>
          </div>
        )}

        {/* Custom Canvas / Node Right-Click Context Menu */}
        {ctxMenu && (
          <div
            ref={ctxMenuRef}
            role="menu"
            onContextMenu={(e) => e.preventDefault()}
            style={{ left: ctxMenu.x, top: ctxMenu.y }}
            className="fixed z-50 min-w-[204px] rounded-xl bg-[var(--popover)] p-1 text-[var(--popover-foreground)] shadow-[var(--shadow-float)]"
          >
            {ctxMenu.kind === 'pane' ? (
              <>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    const pos = ctxMenu.flowPos;
                    setCtxMenu(null);
                    void createNodeAt(pos);
                  }}
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] font-medium text-[var(--foreground)] transition-colors hover:bg-[var(--secondary)]"
                >
                  <Plus size={14} className="shrink-0 text-[var(--muted-foreground)]" />
                  <span>{t('addBlankNode')}</span>
                </button>

                {availableProviders.length > 0 && (
                  <>
                    <div className="my-1 h-px bg-[var(--border)]" />
                    {availableProviders.map((p) => (
                      <button
                        key={p.id}
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          const pos = ctxMenu.flowPos;
                          setCtxMenu(null);
                          void createQuickProviderNode(p, pos, true);
                        }}
                        className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-[var(--foreground)] transition-colors hover:bg-[var(--secondary)]"
                      >
                        <ProviderIcon provider={p.id} size={14} tile={false} />
                        <span className="truncate">{t('addAgentNode', { name: p.displayName })}</span>
                      </button>
                    ))}
                  </>
                )}

                {canvas.nodes.length > 0 && (
                  <>
                    <div className="my-1 h-px bg-[var(--border)]" />
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setCtxMenu(null);
                        void rf.fitView({ padding: 0.25, maxZoom: 1.1, duration: 220 });
                      }}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-[var(--foreground)] transition-colors hover:bg-[var(--secondary)]"
                    >
                      <Maximize2 size={13} className="shrink-0 text-[var(--muted-foreground)]" />
                      <span>{t('fitView')}</span>
                    </button>
                    {anyLive ? (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setCtxMenu(null);
                          void stopAll();
                        }}
                        className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-[var(--destructive)] transition-colors hover:bg-[var(--destructive)]/10"
                      >
                        <Square size={12} fill="currentColor" className="shrink-0" />
                        <span>{t('stopAll')}</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setCtxMenu(null);
                          void runAll();
                        }}
                        className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-[var(--foreground)] transition-colors hover:bg-[var(--secondary)]"
                      >
                        <Play size={12} fill="currentColor" className="shrink-0 text-[var(--muted-foreground)]" />
                        <span>{t('runAll')}</span>
                      </button>
                    )}
                  </>
                )}
              </>
            ) : (() => {
              const targetNode = nodeById.get(ctxMenu.nodeId);
              if (!targetNode) return null;
              const isLive = targetNode.status === 'running' || targetNode.status === 'waiting';
              const isBlank = isBlankNode(targetNode);
              return (
                <>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setCtxMenu(null);
                      onOpenNode(targetNode.id);
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] font-medium text-[var(--foreground)] transition-colors hover:bg-[var(--secondary)]"
                  >
                    <ExternalLink size={13} className="shrink-0 text-[var(--muted-foreground)]" />
                    <span>{t('openNode')}</span>
                  </button>

                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setCtxMenu(null);
                      setModelPickerNodeId(null);
                      setEditingTitleNodeId(targetNode.id);
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-[var(--foreground)] transition-colors hover:bg-[var(--secondary)]"
                  >
                    <Pencil size={13} className="shrink-0 text-[var(--muted-foreground)]" />
                    <span>{t('renameNode')}</span>
                  </button>

                  {!isBlank && (
                    isLive ? (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setCtxMenu(null);
                          cardActions.stop(targetNode.id);
                        }}
                        className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-[var(--foreground)] transition-colors hover:bg-[var(--secondary)]"
                      >
                        <Square size={12} fill="currentColor" className="shrink-0 text-[var(--muted-foreground)]" />
                        <span>{t('stop')}</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        role="menuitem"
                        onClick={() => {
                          setCtxMenu(null);
                          cardActions.run(targetNode.id);
                        }}
                        className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-[var(--foreground)] transition-colors hover:bg-[var(--secondary)]"
                      >
                        <Play size={12} fill="currentColor" className="shrink-0 text-[var(--muted-foreground)]" />
                        <span>{t('run')}</span>
                      </button>
                    )
                  )}

                  {selectedConfigured.length >= 2 && (
                    <button
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setCtxMenu(null);
                        void mergeSelected();
                      }}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-[var(--foreground)] transition-colors hover:bg-[var(--secondary)]"
                    >
                      <Users size={13} className="shrink-0 text-[var(--muted-foreground)]" />
                      <span>{t('mergeGroupChat')}</span>
                    </button>
                  )}

                  <div className="my-1 h-px bg-[var(--border)]" />

                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setCtxMenu(null);
                      if (isLive && settings.confirmDeleteRunning && !window.confirm(t('confirmDeleteRunning'))) return;
                      void removeNode(targetNode.id);
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12.5px] text-[var(--destructive)] transition-colors hover:bg-[var(--destructive)]/10"
                  >
                    <Trash2 size={13} className="shrink-0" />
                    <span>{t('delete')}</span>
                  </button>
                </>
              );
            })()}
          </div>
        )}
      </div>
    </div>
  );
}
