import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import type { Viewport } from '@xyflow/react';
import { Plus } from 'lucide-react';
import type { CanvasDocument, DetectedProvider } from '../../shared/types';
import { api, meshSocket } from './api';
import type { WsStatus } from './api';
import { useI18n } from './i18n';
import { playNotificationChime, useSettings } from './settings';
import { initialMeshState, meshReducer } from './store';
import { errorText } from './util';
import { CanvasBoard } from './components/CanvasBoard';
import { NodeThreadView } from './components/NodeThreadView';
import { RightInspector } from './components/RightInspector';
import { SettingsModal } from './components/SettingsModal';
import { Sidebar } from './components/Sidebar';
import { StatusBar } from './components/StatusBar';
import { useToast } from './components/Toast';
import { WorkspacePickerModal } from './components/WorkspacePickerModal';

const ACTIVE_KEY = 'nodemesh.activeCanvas';
const INSPECTOR_KEY = 'nodemesh.inspectorOpen';

function useWsStatus(): WsStatus {
  const [status, setStatus] = useState<WsStatus>(meshSocket.status);
  useEffect(() => meshSocket.onStatus(setStatus), []);
  return status;
}

export function App() {
  const { t } = useI18n();
  const { settings, refreshSettings } = useSettings();
  const toast = useToast();
  const [state, dispatch] = useReducer(meshReducer, initialMeshState);
  const [providers, setProviders] = useState<DetectedProvider[] | null>(null);
  const [providersLoading, setProvidersLoading] = useState(false);
  const [focusedNodeId, setFocusedNodeId] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [workspaceModal, setWorkspaceModal] = useState<'create' | 'switch' | null>(null);
  const [inspectorOpen, setInspectorOpen] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem(INSPECTOR_KEY);
      if (saved === '0') return false;
      if (saved === '1') return true;
    } catch {
      /* ignore */
    }
    return typeof window !== 'undefined' ? window.innerWidth >= 1180 : true;
  });
  const [requestedFile, setRequestedFile] = useState<{ path: string; seq: number } | null>(null);
  const [requestedTab, setRequestedTab] = useState<{
    tab: 'deliverables' | 'preview' | 'changes' | 'files' | 'activity';
    seq: number;
  } | null>(null);
  const fileReqSeq = useRef(0);
  const viewports = useRef(new Map<string, Viewport>());
  const wsStatus = useWsStatus();

  const activeIdRef = useRef(state.activeCanvasId);
  activeIdRef.current = state.activeCanvasId;
  const canvasRef = useRef(state.canvas);
  canvasRef.current = state.canvas;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const tRef = useRef(t);
  tRef.current = t;
  const toastRef = useRef(toast);
  toastRef.current = toast;

  // Global Ctrl+, / Cmd+, shortcut to open Settings
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === ',') {
        e.preventDefault();
        setSettingsOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const fail = useCallback((err: unknown) => toast.push('error', t('requestFailed'), errorText(err, t)), [toast, t]);

  const onCanvas = useCallback((canvas: CanvasDocument) => dispatch({ type: 'loadCanvas', canvas }), []);

  const selectCanvas = useCallback((id: string | null) => {
    setFocusedNodeId(null);
    dispatch({ type: 'select', canvasId: id });
    try {
      if (id) localStorage.setItem(ACTIVE_KEY, id);
    } catch {
      /* ignore */
    }
  }, []);

  const toggleInspector = useCallback(() => {
    setInspectorOpen((prev) => {
      const next = !prev;
      try {
        localStorage.setItem(INSPECTOR_KEY, next ? '1' : '0');
      } catch {
        /* ignore */
      }
      return next;
    });
  }, []);

  const openFileInInspector = useCallback((path: string) => {
    setInspectorOpen(true);
    try {
      localStorage.setItem(INSPECTOR_KEY, '1');
    } catch {
      /* ignore */
    }
    setRequestedFile({ path, seq: ++fileReqSeq.current });
  }, []);

  const openBrowser = useCallback(() => {
    setInspectorOpen(true);
    try {
      localStorage.setItem(INSPECTOR_KEY, '1');
    } catch {
      /* ignore */
    }
    setRequestedTab({ tab: 'preview', seq: ++fileReqSeq.current });
  }, []);

  const openDeliverables = useCallback(() => {
    setInspectorOpen(true);
    try {
      localStorage.setItem(INSPECTOR_KEY, '1');
    } catch {
      /* ignore */
    }
    setRequestedTab({ tab: 'deliverables', seq: ++fileReqSeq.current });
  }, []);

  /* ---- loaders ---- */
  const refreshProviders = useCallback(
    async (force = false) => {
      setProvidersLoading(true);
      try {
        const r = await api.providers(force);
        setProviders(r.providers);
      } catch (err) {
        setProviders((p) => p ?? []);
        fail(err);
      } finally {
        setProvidersLoading(false);
      }
    },
    [fail],
  );

  const refreshCanvases = useCallback(async () => {
    try {
      const r = await api.listCanvases();
      dispatch({ type: 'summaries', summaries: r.canvases });
      return r.canvases;
    } catch (err) {
      fail(err);
      dispatch({ type: 'summaries', summaries: [] });
      return null;
    }
  }, [fail]);

  const loadActive = useCallback(async () => {
    const id = activeIdRef.current;
    if (!id) return;
    try {
      const r = await api.getCanvas(id);
      dispatch({ type: 'loadCanvas', canvas: r.canvas });
    } catch (err) {
      fail(err);
    }
  }, [fail]);

  // Boot
  useEffect(() => {
    void refreshProviders(false);
    void refreshCanvases().then((list) => {
      if (!list || list.length === 0) return;
      let saved: string | null = null;
      try {
        saved = localStorage.getItem(ACTIVE_KEY);
      } catch {
        /* ignore */
      }
      selectCanvas(list.some((c) => c.id === saved) ? saved : list[0].id);
    });
  }, []);

  // Load the selected canvas
  useEffect(() => {
    if (state.activeCanvasId) void loadActive();
  }, [state.activeCanvasId, loadActive]);

  // Realtime
  useEffect(() => {
    const release = meshSocket.acquire();
    const unsub = meshSocket.subscribe((event) => {
      if (event.type === 'providers:updated') {
        setProviders(event.providers);
        return;
      }
      if (event.type === 'node:status') {
        const curCanvas = canvasRef.current;
        const cfg = settingsRef.current;
        if (curCanvas && curCanvas.id === event.canvasId) {
          const prevNode = curCanvas.nodes.find((n) => n.id === event.nodeId);
          if (prevNode && prevNode.status === 'running' && (event.status === 'done' || event.status === 'error')) {
            const label = prevNode.title || tRef.current('untitledNode');
            const titleText =
              event.status === 'done'
                ? tRef.current('nodeFinishedTitle', { name: label })
                : tRef.current('nodeFailedTitle', { name: label });
            if (cfg.notificationsEnabled) {
              toastRef.current.push(
                event.status === 'done' ? 'success' : 'error',
                titleText,
                event.status === 'error' ? event.errorMessage : undefined,
              );
            }
            if (cfg.notificationSound) {
              playNotificationChime(event.status === 'done' ? 'done' : 'error');
            }
            if (
              cfg.browserNotifications &&
              typeof Notification !== 'undefined' &&
              Notification.permission === 'granted' &&
              document.hidden
            ) {
              try {
                new Notification('MutuCode', { body: titleText });
              } catch {
                /* ignore notification errors */
              }
            }
          }
        }
      }
      dispatch({ type: 'ws', event });
    });
    return () => {
      unsub();
      release();
    };
  }, []);

  const wasOpen = useRef(false);
  useEffect(() => {
    if (wsStatus === 'open') {
      if (wasOpen.current) {
        void refreshCanvases();
        void loadActive();
      }
      wasOpen.current = true;
    }
  }, [wsStatus, refreshCanvases, loadActive]);

  const canvas = state.canvas;
  const focusedNode = focusedNodeId && canvas ? canvas.nodes.find((n) => n.id === focusedNodeId) ?? null : null;
  useEffect(() => {
    if (focusedNodeId && canvas && !focusedNode) setFocusedNodeId(null);
  }, [focusedNodeId, canvas, focusedNode]);

  /* ---- canvas & quick node CRUD ---- */
  const openCreateCanvasModal = useCallback(() => {
    setWorkspaceModal('create');
  }, []);

  const createCanvasWithOptions = useCallback(
    async ({ name, workspaceDir }: { name?: string; workspaceDir: string }) => {
      try {
        const r = await api.createCanvas({
          name: name || `${t('untitledCanvas')} ${state.summaries.length + 1}`,
          workspaceDir,
        });
        await refreshCanvases();
        void refreshSettings();
        selectCanvas(r.canvas.id);
        dispatch({ type: 'loadCanvas', canvas: r.canvas });
      } catch (err) {
        fail(err);
      }
    },
    [t, state.summaries.length, refreshCanvases, refreshSettings, selectCanvas, fail],
  );

  const createNodeFromSidebar = useCallback(async () => {
    const cid = activeIdRef.current;
    if (!cid) return;
    const count = canvas?.nodes.length ?? 0;
    try {
      const r = await api.createNode(cid, {
        position: { x: 160 + (count % 5) * 60, y: 120 + (count % 4) * 50 },
        kind: 'blank',
      });
      dispatch({ type: 'loadCanvas', canvas: r.canvas });
      setFocusedNodeId(r.node.id);
    } catch (err) {
      fail(err);
    }
  }, [canvas?.nodes.length, fail]);

  const deleteCanvas = useCallback(
    async (id: string) => {
      try {
        await api.deleteCanvas(id);
        viewports.current.delete(id);
        dispatch({ type: 'removeCanvas', canvasId: id });
        if (activeIdRef.current === id) setFocusedNodeId(null);
        toast.push('success', t('canvasDeleted'));
      } catch (err) {
        fail(err);
      }
    },
    [fail, toast, t],
  );

  useEffect(() => {
    try {
      if (state.activeCanvasId) localStorage.setItem(ACTIVE_KEY, state.activeCanvasId);
    } catch {
      /* ignore */
    }
  }, [state.activeCanvasId]);

  const renameCanvas = useCallback(
    async (id: string, name: string) => {
      try {
        const r = await api.updateCanvas(id, { name });
        dispatch({ type: 'loadCanvas', canvas: r.canvas });
      } catch (err) {
        fail(err);
      }
    },
    [fail],
  );

  const saveWorkspace = useCallback(
    async (dir: string) => {
      const id = activeIdRef.current;
      if (!id) return false;
      try {
        const r = await api.updateCanvas(id, { workspaceDir: dir });
        dispatch({ type: 'loadCanvas', canvas: r.canvas });
        void refreshSettings();
        return true;
      } catch (err) {
        fail(err);
        return false;
      }
    },
    [fail, refreshSettings],
  );

  const onViewport = useCallback((vp: Viewport) => {
    const id = activeIdRef.current;
    if (id) viewports.current.set(id, vp);
  }, []);

  const openNode = useCallback((id: string) => setFocusedNodeId(id), []);
  const closeNode = useCallback(() => setFocusedNodeId(null), []);

  /* ---- main workspace pane ---- */
  let main: ReactElement;
  if (!state.summariesLoaded) {
    main = (
      <div className="grid h-full place-items-center text-[12.5px] text-[var(--muted-foreground)]">{t('loading')}</div>
    );
  } else if (!state.activeCanvasId) {
    main = (
      <div className="grid h-full place-items-center p-6">
        <div className="flex max-w-[340px] flex-col items-center text-center">
          <h2 className="text-[15px] font-medium tracking-[-0.015em] text-[var(--foreground)]">
            {t('noCanvasTitle')}
          </h2>
          <p className="mt-1.5 text-[12px] leading-relaxed text-[var(--muted-foreground)]">{t('noCanvasBody')}</p>
          <button
            type="button"
            onClick={openCreateCanvasModal}
            className="mt-4 inline-flex h-8 items-center gap-1.5 rounded-lg bg-[var(--primary)] px-3.5 text-[12.5px] font-medium text-[var(--primary-foreground)] shadow-[0_1px_2px_rgba(0,0,0,0.18)] transition-opacity hover:opacity-90"
          >
            <Plus size={13} />
            <span>{t('newCanvas')}</span>
          </button>
        </div>
      </div>
    );
  } else if (!canvas) {
    main = (
      <div className="grid h-full place-items-center text-[12.5px] text-[var(--muted-foreground)]">{t('loading')}</div>
    );
  } else if (focusedNode) {
    main = (
      <NodeThreadView
        key={focusedNode.id}
        canvas={canvas}
        node={focusedNode}
        providers={providers ?? []}
        inspectorOpen={inspectorOpen}
        onToggleInspector={toggleInspector}
        onOpenBrowser={openBrowser}
        onOpenFile={openFileInInspector}
        onCanvas={onCanvas}
        onBack={closeNode}
      />
    );
  } else {
    main = (
      <CanvasBoard
        key={canvas.id}
        canvas={canvas}
        providers={providers ?? []}
        activeEdges={state.activeEdges}
        initialViewport={viewports.current.get(canvas.id)}
        inspectorOpen={inspectorOpen}
        onToggleInspector={toggleInspector}
        onOpenBrowser={openBrowser}
        onOpenDeliverables={openDeliverables}
        onViewport={onViewport}
        onCanvas={onCanvas}
        onOpenNode={openNode}
      />
    );
  }

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-[var(--background)] text-[var(--foreground)]">
      {/* Desktop 3-Pane Workbench */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        <Sidebar
          summaries={state.summaries}
          activeCanvasId={state.activeCanvasId}
          activeCanvas={canvas}
          focusedNodeId={focusedNodeId}
          onSelectCanvas={selectCanvas}
          onSelectNode={openNode}
          onCreateCanvas={openCreateCanvasModal}
          onCreateCanvasInDir={(workspaceDir) => {
            void createCanvasWithOptions({ workspaceDir });
          }}
          onCreateNode={createNodeFromSidebar}
          onDeleteCanvas={deleteCanvas}
          onRenameCanvas={renameCanvas}
          onSwitchWorkspace={(id) => {
            if (id !== activeIdRef.current) selectCanvas(id);
            setWorkspaceModal('switch');
          }}
          onOpenSettings={() => setSettingsOpen(true)}
        />
        <main className="min-h-0 min-w-0 flex-1 overflow-hidden">{main}</main>
        {canvas && inspectorOpen && (
          <RightInspector
            canvas={canvas}
            node={focusedNode}
            requestedFile={requestedFile}
            requestedTab={requestedTab}
            onOpenNode={openNode}
          />
        )}
      </div>

      {/* Industrial 26px Desktop Status Bar */}
      <StatusBar
        activeCanvas={canvas}
        providers={providers}
        providersLoading={providersLoading}
        wsStatus={wsStatus}
        onOpenWorkspacePicker={() => setWorkspaceModal('switch')}
        onOpenSettings={() => setSettingsOpen(true)}
        onRefreshProviders={() => void refreshProviders(true)}
      />

      {/* Global Settings Center (Ctrl+,) */}
      <SettingsModal
        open={settingsOpen}
        providers={providers}
        activeWorkspaceDir={canvas?.workspaceDir}
        onProvidersUpdated={setProviders}
        onClose={() => setSettingsOpen(false)}
      />

      {/* Visual Workspace & Folder Picker Modal */}
      <WorkspacePickerModal
        open={workspaceModal !== null}
        mode={workspaceModal === 'create' ? 'create' : 'switch'}
        initialPath={workspaceModal === 'switch' ? canvas?.workspaceDir : settings.defaultWorkspaceDir}
        initialName={
          workspaceModal === 'create' ? `${t('untitledCanvas')} ${state.summaries.length + 1}` : undefined
        }
        onClose={() => setWorkspaceModal(null)}
        onConfirm={async ({ workspaceDir, name }) => {
          if (workspaceModal === 'create') {
            await createCanvasWithOptions({ workspaceDir, name });
          } else {
            await saveWorkspace(workspaceDir);
          }
        }}
      />
    </div>
  );
}
