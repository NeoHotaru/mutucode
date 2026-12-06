import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  ArrowLeft,
  ChevronDown,
  ChevronRight,
  ExternalLink,
  FileCode2,
  FileDiff,
  Folder,
  FolderOpen,
  GitBranch,
  Globe,
  PackageCheck,
  RefreshCw,
  Undo2,
} from 'lucide-react';
import type {
  CanvasDocument,
  CanvasNodeData,
  GitChangedFile,
  ToolActivity,
  WorkspaceFileEntry,
} from '../../../shared/types';
import { api } from '../api';
import { useI18n } from '../i18n';
import { cn } from '../lib/cn';
import { useSettings } from '../settings';
import { ActivityLog } from './ActivityLog';
import { collectCanvasTouchedFiles, DeliverablesPane } from './DeliverablesPane';
import { PreviewPane } from './PreviewPane';
import { useToast } from './Toast';

type TabId = 'deliverables' | 'changes' | 'files' | 'activity' | 'preview';

const WIDTH_KEY = 'nodemesh.inspectorWidth';

interface Props {
  canvas: CanvasDocument;
  node: CanvasNodeData | null;
  requestedFile: { path: string; seq: number } | null;
  requestedTab?: { tab: TabId; seq: number } | null;
  onOpenNode: (nodeId: string) => void;
}

const STATUS_BADGE: Record<string, { label: string; cls: string }> = {
  M: { label: 'M', cls: 'text-amber-500' },
  A: { label: 'A', cls: 'text-[var(--success)]' },
  '?': { label: 'U', cls: 'text-[var(--success)]' },
  D: { label: 'D', cls: 'text-[var(--destructive)]' },
  R: { label: 'R', cls: 'text-sky-400' },
};

function UnifiedDiffView({ diff }: { diff: string }) {
  const lines = useMemo(() => diff.split(/\r?\n/), [diff]);
  return (
    <pre className="min-h-0 flex-1 overflow-auto p-2 font-mono text-[11px] leading-[1.6]">
      {lines.map((line, i) => {
        const isAdd = line.startsWith('+') && !line.startsWith('+++');
        const isDel = line.startsWith('-') && !line.startsWith('---');
        const isHunk = line.startsWith('@@');
        const isHeader =
          line.startsWith('diff ') ||
          line.startsWith('index ') ||
          line.startsWith('--- ') ||
          line.startsWith('+++ ');
        return (
          <div
            key={i}
            className={cn(
              'whitespace-pre-wrap break-all px-1.5',
              isAdd && 'bg-emerald-500/12 text-emerald-400',
              isDel && 'bg-red-500/12 text-red-400',
              isHunk && 'mt-1 rounded bg-[var(--secondary)] text-[var(--muted-foreground)]',
              isHeader && 'text-[var(--muted-foreground)]/65',
            )}
          >
            {line || ' '}
          </div>
        );
      })}
    </pre>
  );
}

function FileTreeNode({
  canvasId,
  nodeId,
  entry,
  depth,
  activePath,
  onSelectFile,
}: {
  canvasId: string;
  nodeId?: string;
  entry: WorkspaceFileEntry;
  depth: number;
  activePath: string | null;
  onSelectFile: (relPath: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [children, setChildren] = useState<WorkspaceFileEntry[] | null>(null);
  const [loading, setLoading] = useState(false);

  const toggle = async () => {
    if (!entry.isDir) {
      onSelectFile(entry.relPath);
      return;
    }
    const next = !open;
    setOpen(next);
    if (next && children === null && !loading) {
      setLoading(true);
      try {
        const r = await api.workspaceFiles(canvasId, entry.relPath, nodeId);
        setChildren(r.entries);
      } catch {
        setChildren([]);
      } finally {
        setLoading(false);
      }
    }
  };

  return (
    <div>
      <button
        type="button"
        onClick={() => void toggle()}
        style={{ paddingLeft: `${8 + depth * 14}px` }}
        className={cn(
          'flex h-6 w-full items-center gap-1.5 rounded pr-2 text-left text-[11.5px] transition-colors',
          !entry.isDir && activePath === entry.relPath
            ? 'bg-[var(--accent)] font-medium text-[var(--foreground)]'
            : 'text-[var(--foreground)]/85 hover:bg-[var(--secondary)]',
        )}
      >
        {entry.isDir ? (
          <>
            {open ? (
              <ChevronDown size={11} className="shrink-0 text-[var(--muted-foreground)]" />
            ) : (
              <ChevronRight size={11} className="shrink-0 text-[var(--muted-foreground)]" />
            )}
            {open ? (
              <FolderOpen size={12} className="shrink-0 text-[var(--muted-foreground)]" />
            ) : (
              <Folder size={12} className="shrink-0 text-[var(--muted-foreground)]" />
            )}
          </>
        ) : (
          <>
            <span className="w-3 shrink-0" />
            <FileCode2 size={12} className="shrink-0 text-[var(--muted-foreground)]" />
          </>
        )}
        <span className="min-w-0 flex-1 truncate font-mono">{entry.name}</span>
      </button>

      {open && entry.isDir && children && (
        <div>
          {children.map((child) => (
            <FileTreeNode
              key={child.relPath}
              canvasId={canvasId}
              nodeId={nodeId}
              entry={child}
              depth={depth + 1}
              activePath={activePath}
              onSelectFile={onSelectFile}
            />
          ))}
        </div>
      )}
    </div>
  );
}

export function RightInspector({ canvas, node, requestedFile, requestedTab, onOpenNode }: Props) {
  const { t } = useI18n();
  const { settings } = useSettings();
  const toast = useToast();
  const [tab, setTab] = useState<TabId>('changes');
  const [previewExpanded, setPreviewExpanded] = useState(false);
  const [deliverablesExpanded, setDeliverablesExpanded] = useState(false);
  const [reverting, setReverting] = useState(false);
  const userPickedTabRef = useRef(false);

  const [width, setWidth] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem(WIDTH_KEY));
      if (saved >= 280 && saved <= 960) return saved;
    } catch {
      /* ignore */
    }
    return 400;
  });

  useEffect(() => {
    if (requestedTab) {
      userPickedTabRef.current = true;
      setTab(requestedTab.tab);
      if ((requestedTab.tab === 'preview' || requestedTab.tab === 'deliverables') && width < 520) {
        setWidth(560);
      }
    }
  }, [requestedTab]);

  const pickTab = (next: TabId) => {
    userPickedTabRef.current = true;
    setTab(next);
    if ((next === 'preview' || next === 'deliverables') && width < 480) {
      setWidth(560);
    }
  };

  // Drag-resize handle on left edge
  const startResize = (e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = width;
    let latestW = width;
    const onMove = (ev: MouseEvent) => {
      const maxW = Math.min(1100, Math.round(window.innerWidth * 0.72));
      latestW = Math.min(maxW, Math.max(280, startW + (startX - ev.clientX)));
      setPreviewExpanded(false);
      setDeliverablesExpanded(false);
      setWidth(latestW);
    };
    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      try {
        localStorage.setItem(WIDTH_KEY, String(latestW));
      } catch {
        /* ignore */
      }
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  // Changes tab state
  const [isGit, setIsGit] = useState(true);
  const [branch, setBranch] = useState<string | undefined>(undefined);
  const [changes, setChanges] = useState<GitChangedFile[]>([]);
  const [changesLoading, setChangesLoading] = useState(false);
  const [selectedDiffFile, setSelectedDiffFile] = useState<string | null>(null);
  const [diffText, setDiffText] = useState<string>('');
  const [diffLoading, setDiffLoading] = useState(false);

  // Files tab state
  const [rootEntries, setRootEntries] = useState<WorkspaceFileEntry[]>([]);
  const [filesLoading, setFilesLoading] = useState(false);
  const [previewPath, setPreviewPath] = useState<string | null>(null);
  const [previewContent, setPreviewContent] = useState<string>('');
  const [previewMeta, setPreviewMeta] = useState<{ binary: boolean; truncated: boolean }>({
    binary: false,
    truncated: false,
  });
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);

  const nodeId = node?.id;

  const loadChanges = useCallback(async () => {
    setChangesLoading(true);
    try {
      const r = await api.workspaceChanges(canvas.id, nodeId);
      setIsGit(r.isGit);
      setBranch(r.branch);
      setChanges(r.files);
      if (!r.isGit && !userPickedTabRef.current) {
        setTab((cur) => (cur === 'changes' ? 'deliverables' : cur));
      }
    } catch {
      setChanges([]);
    } finally {
      setChangesLoading(false);
    }
  }, [canvas.id, nodeId]);

  const loadFiles = useCallback(async () => {
    setFilesLoading(true);
    try {
      const r = await api.workspaceFiles(canvas.id, '', nodeId);
      setRootEntries(r.entries);
    } catch {
      setRootEntries([]);
    } finally {
      setFilesLoading(false);
    }
  }, [canvas.id, nodeId]);

  const openDiff = useCallback(
    async (file: string) => {
      setSelectedDiffFile(file);
      setDiffLoading(true);
      try {
        const r = await api.workspaceDiff(canvas.id, file, nodeId);
        setDiffText(r.diff);
      } catch {
        setDiffText('');
      } finally {
        setDiffLoading(false);
      }
    },
    [canvas.id, nodeId],
  );

  const openFilePreview = useCallback(
    async (filePath: string) => {
      pickTab('files');
      setPreviewPath(filePath);
      setPreviewError(null);
      setPreviewLoading(true);
      try {
        const r = await api.workspaceFile(canvas.id, filePath, nodeId);
        setPreviewPath(r.path);
        setPreviewContent(r.content);
        setPreviewMeta({ binary: r.binary, truncated: r.truncated });
      } catch (err) {
        setPreviewContent('');
        setPreviewError(err instanceof Error ? err.message : t('requestFailed'));
      } finally {
        setPreviewLoading(false);
      }
    },
    [canvas.id, nodeId, t],
  );

  const openInEditor = useCallback(
    async (file?: string) => {
      try {
        const r = await api.workspaceOpenEditor(canvas.id, file, nodeId);
        toast.push('info', t('openedInEditor', { editor: r.editor }));
      } catch (err) {
        toast.push('error', t('requestFailed'), err instanceof Error ? err.message : undefined);
      }
    },
    [canvas.id, nodeId, toast, t],
  );

  const handleRevertFile = useCallback(
    async (file: string) => {
      if (settings.confirmRevertFile && !window.confirm(t('revertConfirm', { file }))) return;
      setReverting(true);
      try {
        await api.workspaceRevert(canvas.id, file, nodeId);
        setSelectedDiffFile(null);
        await loadChanges();
        toast.push('success', t('fileReverted', { file }));
      } catch (err) {
        toast.push('error', t('requestFailed'), err instanceof Error ? err.message : undefined);
      } finally {
        setReverting(false);
      }
    },
    [canvas.id, nodeId, loadChanges, toast, t, settings.confirmRevertFile],
  );

  useEffect(() => {
    setSelectedDiffFile(null);
    setPreviewPath(null);
    void loadChanges();
    void loadFiles();
  }, [loadChanges, loadFiles, node?.worktreePath, node?.cwd, canvas.workspaceDir]);

  useEffect(() => {
    if (settings.autoRefreshDiff && node && (node.status === 'done' || node.status === 'error' || node.status === 'stopped')) {
      void loadChanges();
    }
  }, [node?.status, loadChanges, settings.autoRefreshDiff]);

  useEffect(() => {
    if (requestedFile?.path) {
      void openFilePreview(requestedFile.path);
    }
  }, [requestedFile, openFilePreview]);

  const allActivities = useMemo<ToolActivity[]>(() => {
    const out: ToolActivity[] = [];
    const targetNodes = node ? [node] : canvas.nodes;
    for (const n of targetNodes) {
      for (const m of n.messages) {
        if (m.activities?.length) out.push(...m.activities);
      }
    }
    return out;
  }, [node, canvas.nodes]);

  const completedEditsCount = useMemo(
    () => allActivities.filter((a) => (a.kind === 'edit' || a.kind === 'command') && a.status === 'done').length,
    [allActivities],
  );
  useEffect(() => {
    if (settings.autoRefreshDiff && completedEditsCount > 0) void loadChanges();
  }, [completedEditsCount, loadChanges, settings.autoRefreshDiff]);

  const upstream = useMemo(() => {
    if (!node) return [];
    const ids = new Set(canvas.edges.filter((e) => e.target === node.id).map((e) => e.source));
    return canvas.nodes.filter((n) => ids.has(n.id));
  }, [canvas.edges, canvas.nodes, node]);

  const downstream = useMemo(() => {
    if (!node) return [];
    const ids = new Set(canvas.edges.filter((e) => e.source === node.id).map((e) => e.target));
    return canvas.nodes.filter((n) => ids.has(n.id));
  }, [canvas.edges, canvas.nodes, node]);

  const deliverablesCount = useMemo(
    () =>
      canvas.nodes.filter(
        (n) => Boolean(n.lastOutput?.trim()) || n.messages.some((m) => m.role === 'assistant' && m.content.trim()),
      ).length,
    [canvas.nodes],
  );

  const canvasTouchedFiles = useMemo(() => collectCanvasTouchedFiles(canvas), [canvas]);

  const effectiveWidth =
    (tab === 'preview' && previewExpanded) || (tab === 'deliverables' && deliverablesExpanded)
      ? Math.min(1040, Math.round(window.innerWidth * 0.65))
      : width;

  return (
    <aside
      style={{ width: effectiveWidth }}
      className="relative flex h-full shrink-0 flex-col border-l border-[var(--border)] bg-[var(--sidebar)]"
    >
      {/* Left edge drag resize handle */}
      <div
        onMouseDown={startResize}
        className="absolute inset-y-0 -left-1 z-20 w-2 cursor-col-resize hover:bg-[var(--foreground)]/15"
      />

      {/* Unified 40px Header aligned with Sidebar & Main topbar */}
      <div className="flex h-10 shrink-0 items-center justify-between border-b border-[var(--border)] px-2">
        <div className="flex min-w-0 items-center gap-0.5 overflow-x-auto">
          <button
            type="button"
            onClick={() => pickTab('deliverables')}
            className={cn(
              'inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-[11px] font-medium whitespace-nowrap transition-colors',
              tab === 'deliverables'
                ? 'bg-[var(--foreground)]/[0.08] text-[var(--foreground)]'
                : 'text-[var(--muted-foreground)] hover:bg-[var(--foreground)]/[0.04] hover:text-[var(--foreground)]',
            )}
          >
            <PackageCheck size={11.5} />
            <span>{t('tabDeliverables')}</span>
            {deliverablesCount > 0 && (
              <span className="font-mono text-[10px] tabular-nums text-[var(--muted-foreground)]">
                {deliverablesCount}
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={() => pickTab('changes')}
            className={cn(
              'inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-[11px] font-medium whitespace-nowrap transition-colors',
              tab === 'changes'
                ? 'bg-[var(--foreground)]/[0.08] text-[var(--foreground)]'
                : 'text-[var(--muted-foreground)] hover:bg-[var(--foreground)]/[0.04] hover:text-[var(--foreground)]',
            )}
          >
            <FileDiff size={11.5} />
            <span>{t('tabChanges')}</span>
            {(changes.length > 0 || (!isGit && canvasTouchedFiles.length > 0)) && (
              <span className="font-mono text-[10px] tabular-nums text-[var(--muted-foreground)]">
                {isGit ? changes.length : canvasTouchedFiles.length}
              </span>
            )}
          </button>

          <button
            type="button"
            onClick={() => pickTab('files')}
            className={cn(
              'inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-[11px] font-medium whitespace-nowrap transition-colors',
              tab === 'files'
                ? 'bg-[var(--foreground)]/[0.08] text-[var(--foreground)]'
                : 'text-[var(--muted-foreground)] hover:bg-[var(--foreground)]/[0.04] hover:text-[var(--foreground)]',
            )}
          >
            <Folder size={11.5} />
            <span>{t('tabFiles')}</span>
          </button>

          <button
            type="button"
            onClick={() => pickTab('activity')}
            className={cn(
              'inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-[11px] font-medium whitespace-nowrap transition-colors',
              tab === 'activity'
                ? 'bg-[var(--foreground)]/[0.08] text-[var(--foreground)]'
                : 'text-[var(--muted-foreground)] hover:bg-[var(--foreground)]/[0.04] hover:text-[var(--foreground)]',
            )}
          >
            <Activity size={11.5} />
            <span>{t('tabActivity')}</span>
            {allActivities.length > 0 && (
              <span className="font-mono text-[10px] tabular-nums text-[var(--muted-foreground)]">{allActivities.length}</span>
            )}
          </button>

          <button
            type="button"
            onClick={() => pickTab('preview')}
            className={cn(
              'inline-flex h-6 shrink-0 items-center gap-1 rounded-md px-1.5 text-[11px] font-medium whitespace-nowrap transition-colors',
              tab === 'preview'
                ? 'bg-[var(--foreground)]/[0.08] text-[var(--foreground)]'
                : 'text-[var(--muted-foreground)] hover:bg-[var(--foreground)]/[0.04] hover:text-[var(--foreground)]',
            )}
          >
            <Globe size={11.5} />
            <span>{t('tabPreview')}</span>
          </button>
        </div>

        <div className="flex shrink-0 items-center gap-0.5 pl-1">
          <button
            type="button"
            onClick={() => void openInEditor()}
            title={t('openInEditor')}
            className="grid h-6 w-6 place-items-center rounded text-[var(--muted-foreground)] transition-colors hover:bg-[var(--secondary)] hover:text-[var(--foreground)]"
          >
            <ExternalLink size={11} />
          </button>
          <button
            type="button"
            onClick={() => {
              void loadChanges();
              void loadFiles();
              if (selectedDiffFile) void openDiff(selectedDiffFile);
              if (previewPath) void openFilePreview(previewPath);
            }}
            title={t('refresh')}
            className="grid h-6 w-6 place-items-center rounded text-[var(--muted-foreground)] transition-colors hover:bg-[var(--secondary)] hover:text-[var(--foreground)]"
          >
            <RefreshCw size={11} className={cn((changesLoading || filesLoading) && 'animate-spin')} />
          </button>
        </div>
      </div>

      {/* Tab 0: Unified 1+N Deliverables Summary (Works With or Without Git) */}
      {tab === 'deliverables' && (
        <DeliverablesPane
          canvas={canvas}
          expanded={deliverablesExpanded}
          onToggleExpand={() => setDeliverablesExpanded((v) => !v)}
          onOpenNode={onOpenNode}
          onPreviewFile={(relPath) => {
            userPickedTabRef.current = true;
            setTab('files');
            void openFilePreview(relPath);
          }}
          onOpenInEditor={(relPath) => void openInEditor(relPath)}
        />
      )}

      {/* Tab 1: Git Changes & Unified Diff */}
      {tab === 'changes' && (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {branch && (
            <div className="flex shrink-0 items-center gap-1.5 border-b border-[var(--border)] px-3 py-1.5 text-[11px] text-[var(--muted-foreground)]">
              <GitBranch size={11} />
              <span className="truncate font-mono">{branch}</span>
            </div>
          )}

          {selectedDiffFile ? (
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
              <div className="flex shrink-0 items-center gap-2 border-b border-[var(--border)] px-2.5 py-1.5">
                <button
                  type="button"
                  onClick={() => setSelectedDiffFile(null)}
                  className="inline-flex h-6 items-center gap-1 rounded px-1.5 text-[11.5px] text-[var(--muted-foreground)] hover:bg-[var(--secondary)] hover:text-[var(--foreground)]"
                >
                  <ArrowLeft size={11} />
                  <span>{t('backToList')}</span>
                </button>
                <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-[var(--foreground)]" title={selectedDiffFile}>
                  {selectedDiffFile}
                </span>
                <div className="flex shrink-0 items-center gap-1">
                  <button
                    type="button"
                    onClick={() => void openInEditor(selectedDiffFile)}
                    title={t('openInEditor')}
                    className="grid h-6 w-6 place-items-center rounded text-[var(--muted-foreground)] transition-colors hover:bg-[var(--secondary)] hover:text-[var(--foreground)]"
                  >
                    <ExternalLink size={11} />
                  </button>
                  <button
                    type="button"
                    disabled={reverting}
                    onClick={() => void handleRevertFile(selectedDiffFile)}
                    title={t('revertFile')}
                    className="inline-flex h-6 items-center gap-1 rounded px-1.5 text-[11px] text-[var(--destructive)] transition-colors hover:bg-[var(--destructive)]/10 disabled:opacity-45"
                  >
                    <Undo2 size={11} />
                    <span>{t('revertFile')}</span>
                  </button>
                </div>
              </div>
              {diffLoading ? (
                <div className="p-4 text-center text-[12px] text-[var(--muted-foreground)]">{t('loading')}</div>
              ) : (
                <UnifiedDiffView diff={diffText || t('noChanges')} />
              )}
            </div>
          ) : (
            <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
              {!isGit ? (
                <div className="space-y-2 p-1.5">
                  <div className="rounded-lg bg-[var(--foreground)]/[0.03] p-3 text-center">
                    <div className="text-[11.5px] text-[var(--muted-foreground)]">{t('notGitRepo')}</div>
                    <button
                      type="button"
                      onClick={() => pickTab('deliverables')}
                      className="mt-2 inline-flex h-6 items-center gap-1 rounded-md bg-[var(--foreground)]/[0.07] px-2.5 text-[11px] font-medium text-[var(--foreground)] transition-colors hover:bg-[var(--foreground)]/[0.12]"
                    >
                      <PackageCheck size={11.5} />
                      <span>{t('openDeliverablesLink')}</span>
                    </button>
                  </div>
                  {canvasTouchedFiles.length > 0 && (
                    <div className="space-y-0.5">
                      <div className="px-2 py-1 text-[10.5px] font-medium text-[var(--muted-foreground)]">
                        {t('deliverablesTouchedFiles')} ({canvasTouchedFiles.length})
                      </div>
                      {canvasTouchedFiles.map((f) => (
                        <button
                          key={f.relPath}
                          type="button"
                          onClick={() => {
                            userPickedTabRef.current = true;
                            setTab('files');
                            void openFilePreview(f.relPath);
                          }}
                          className="flex h-7 w-full items-center gap-2 rounded px-2 text-left transition-colors hover:bg-[var(--secondary)]"
                        >
                          <span className="w-3 shrink-0 font-mono text-[11px] font-semibold text-amber-500">M</span>
                          <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-[var(--foreground)]" title={f.relPath}>
                            {f.relPath}
                          </span>
                          <span className="shrink-0 max-w-[90px] truncate text-[10px] text-[var(--muted-foreground)]">
                            {f.nodes.map((n) => n.title).join(', ')}
                          </span>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              ) : changes.length === 0 ? (
                <div className="px-3 py-10 text-center text-[12px] text-[var(--muted-foreground)]">
                  {t('noChanges')}
                </div>
              ) : (
                <div className="space-y-0.5">
                  {changes.map((f) => {
                    const badge = STATUS_BADGE[f.status] ?? STATUS_BADGE.M;
                    return (
                      <button
                        key={f.path}
                        type="button"
                        onClick={() => void openDiff(f.path)}
                        className="flex h-7 w-full items-center gap-2 rounded px-2 text-left transition-colors hover:bg-[var(--secondary)]"
                      >
                        <span className={cn('w-3 shrink-0 font-mono text-[11px] font-semibold', badge.cls)}>
                          {badge.label}
                        </span>
                        <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-[var(--foreground)]" title={f.path}>
                          {f.path}
                        </span>
                        {(f.added || f.deleted) ? (
                          <span className="shrink-0 font-mono text-[10.5px]">
                            {f.added ? <span className="text-[var(--success)]">+{f.added}</span> : null}
                            {f.added && f.deleted ? ' ' : ''}
                            {f.deleted ? <span className="text-[var(--destructive)]">-{f.deleted}</span> : null}
                          </span>
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* Tab 2: Workspace File Tree & Preview */}
      {tab === 'files' && (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
          {previewPath ? (
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
              <div className="flex shrink-0 items-center gap-2 border-b border-[var(--border)] px-2.5 py-1.5">
                <button
                  type="button"
                  onClick={() => setPreviewPath(null)}
                  className="inline-flex h-6 items-center gap-1 rounded px-1.5 text-[11.5px] text-[var(--muted-foreground)] hover:bg-[var(--secondary)] hover:text-[var(--foreground)]"
                >
                  <ArrowLeft size={11} />
                  <span>{t('backToList')}</span>
                </button>
                <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-[var(--foreground)]" title={previewPath}>
                  {previewPath}
                </span>
                <button
                  type="button"
                  onClick={() => void openInEditor(previewPath)}
                  title={t('openInEditor')}
                  className="grid h-6 w-6 shrink-0 place-items-center rounded text-[var(--muted-foreground)] transition-colors hover:bg-[var(--secondary)] hover:text-[var(--foreground)]"
                >
                  <ExternalLink size={11} />
                </button>
              </div>
              {previewMeta.truncated && (
                <div className="border-b border-[var(--border)] bg-[var(--secondary)] px-3 py-1 text-[11px] text-[var(--muted-foreground)]">
                  {t('truncatedPreview')}
                </div>
              )}
              {previewLoading ? (
                <div className="p-4 text-center text-[12px] text-[var(--muted-foreground)]">{t('loading')}</div>
              ) : previewError ? (
                <div className="p-4 text-[12px] text-[var(--destructive)]">{previewError}</div>
              ) : previewMeta.binary ? (
                <div className="p-4 text-center text-[12px] text-[var(--muted-foreground)]">{t('binaryFile')}</div>
              ) : !previewContent ? (
                <div className="p-4 text-center text-[12px] text-[var(--muted-foreground)]">{t('emptyFile')}</div>
              ) : (
                <pre className="min-h-0 flex-1 overflow-auto p-2.5 font-mono text-[11px] leading-[1.6] text-[var(--foreground)]/90">
                  {previewContent.split(/\r?\n/).map((line, i) => (
                    <div key={i} className="flex gap-2.5">
                      <span className="w-8 shrink-0 select-none text-right text-[var(--muted-foreground)]/50">
                        {i + 1}
                      </span>
                      <span className="min-w-0 flex-1 whitespace-pre-wrap break-all">{line || ' '}</span>
                    </div>
                  ))}
                </pre>
              )}
            </div>
          ) : (
            <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
              {rootEntries.map((entry) => (
                <FileTreeNode
                  key={entry.relPath}
                  canvasId={canvas.id}
                  nodeId={nodeId}
                  entry={entry}
                  depth={0}
                  activePath={previewPath}
                  onSelectFile={(p) => void openFilePreview(p)}
                />
              ))}
            </div>
          )}
        </div>
      )}

      {/* Tab 3: Activity & Connected DAG Nodes */}
      {tab === 'activity' && (
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-3">
          {(upstream.length > 0 || downstream.length > 0) && (
            <div className="space-y-2 border-b border-[var(--border)] pb-3">
              {upstream.length > 0 && (
                <div>
                  <div className="mb-1 text-[11px] font-medium text-[var(--muted-foreground)]">
                    {t('upstreamNodes')}
                  </div>
                  <div className="space-y-0.5">
                    {upstream.map((u) => (
                      <button
                        key={u.id}
                        type="button"
                        onClick={() => onOpenNode(u.id)}
                        className="flex h-7 w-full items-center justify-between gap-2 rounded px-2 text-left text-[12px] text-[var(--foreground)] transition-colors hover:bg-[var(--secondary)]"
                      >
                        <span className="min-w-0 flex-1 truncate">{u.title || t('untitledNode')}</span>
                        <span
                          className={cn(
                            'h-1.5 w-1.5 shrink-0 rounded-full',
                            u.status === 'running'
                              ? 'bg-[var(--success)] animate-pulse'
                              : u.status === 'done'
                              ? 'bg-[var(--success)]'
                              : u.status === 'error'
                              ? 'bg-[var(--destructive)]'
                              : 'bg-[var(--muted-foreground)]/40',
                          )}
                        />
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {downstream.length > 0 && (
                <div>
                  <div className="mb-1 text-[11px] font-medium text-[var(--muted-foreground)]">
                    {t('downstreamNodes')}
                  </div>
                  <div className="space-y-0.5">
                    {downstream.map((d) => (
                      <button
                        key={d.id}
                        type="button"
                        onClick={() => onOpenNode(d.id)}
                        className="flex h-7 w-full items-center justify-between gap-2 rounded px-2 text-left text-[12px] text-[var(--foreground)] transition-colors hover:bg-[var(--secondary)]"
                      >
                        <span className="min-w-0 flex-1 truncate">{d.title || t('untitledNode')}</span>
                        <span
                          className={cn(
                            'h-1.5 w-1.5 shrink-0 rounded-full',
                            d.status === 'running'
                              ? 'bg-[var(--success)] animate-pulse'
                              : d.status === 'waiting'
                              ? 'bg-[var(--warning)] animate-pulse'
                              : d.status === 'done'
                              ? 'bg-[var(--success)]'
                              : d.status === 'error'
                              ? 'bg-[var(--destructive)]'
                              : 'bg-[var(--muted-foreground)]/40',
                          )}
                        />
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {allActivities.length === 0 ? (
            <div className="px-3 py-8 text-center text-[12px] text-[var(--muted-foreground)]">
              {t('noActivities')}
            </div>
          ) : (
            <ActivityLog activities={allActivities} defaultExpanded onOpenFile={(p) => void openFilePreview(p)} />
          )}
        </div>
      )}

      {/* Tab 4: Built-in Preview Browser */}
      {tab === 'preview' && (
        <PreviewPane
          canvas={canvas}
          node={node}
          expanded={previewExpanded}
          onToggleExpand={() => setPreviewExpanded((v) => !v)}
        />
      )}
    </aside>
  );
}
