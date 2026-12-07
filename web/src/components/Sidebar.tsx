import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Folder,
  FolderOpen,
  Layers,
  Pencil,
  Plus,
  Settings,
  Trash2,
  Users,
} from 'lucide-react';
import type { CanvasDocument, CanvasNodeData, CanvasSummary } from '../../../shared/types';
import { useI18n } from '../i18n';
import { cn } from '../lib/cn';
import { useSettings } from '../settings';
import { isBlankNode, isCouncilNode } from './NodeBits';
import { BrandLogo } from './BrandLogo';
import { ProviderIcon } from './ProviderIcon';
import { IconButton } from './ui/button';
import { Kbd } from './ui/kbd';

const COLLAPSED_DIRS_KEY = 'mutucode.sidebar.collapsedDirs';

function normalizeWorkspaceKey(dir: string): string {
  const trimmed = (dir || '').trim().replace(/[\\/]+$/, '');
  if (!trimmed) return '__unknown__';
  const unified = trimmed.replace(/\\/g, '/');
  // Case-insensitive grouping for Windows drive paths (e.g. D:\App and d:/app/)
  return /^[a-zA-Z]:/.test(unified) ? unified.toLowerCase() : unified;
}

function splitPathParts(dir: string): string[] {
  return (dir || '').trim().replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean);
}

interface WorkspaceGroup {
  key: string;
  workspaceDir: string;
  label: string;
  canvases: CanvasSummary[];
  latestUpdatedAt: string;
  runningCount: number;
}

function buildWorkspaceGroups(summaries: CanvasSummary[]): WorkspaceGroup[] {
  const byKey = new Map<string, WorkspaceGroup>();
  for (const s of summaries) {
    const key = normalizeWorkspaceKey(s.workspaceDir);
    const existing = byKey.get(key);
    if (existing) {
      existing.canvases.push(s);
      if ((s.updatedAt || '') > existing.latestUpdatedAt) {
        existing.latestUpdatedAt = s.updatedAt || '';
        existing.workspaceDir = s.workspaceDir;
      }
      existing.runningCount += s.runningCount;
    } else {
      const parts = splitPathParts(s.workspaceDir);
      byKey.set(key, {
        key,
        workspaceDir: s.workspaceDir,
        label: parts.at(-1) || s.workspaceDir || 'Workspace',
        canvases: [s],
        latestUpdatedAt: s.updatedAt || '',
        runningCount: s.runningCount,
      });
    }
  }

  const groups = [...byKey.values()];
  // Disambiguate duplicate folder basenames (e.g. "work/app" vs "personal/app")
  const nameCounts = new Map<string, number>();
  for (const g of groups) {
    const low = g.label.toLowerCase();
    nameCounts.set(low, (nameCounts.get(low) ?? 0) + 1);
  }
  for (const g of groups) {
    if ((nameCounts.get(g.label.toLowerCase()) ?? 0) > 1) {
      const parts = splitPathParts(g.workspaceDir);
      if (parts.length >= 2) {
        g.label = `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
      }
    }
    g.canvases.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
  }

  groups.sort((a, b) => b.latestUpdatedAt.localeCompare(a.latestUpdatedAt));
  return groups;
}

function readCollapsedDirs(): Set<string> {
  try {
    const raw = localStorage.getItem(COLLAPSED_DIRS_KEY);
    if (!raw) return new Set();
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? new Set(arr.filter((x): x is string => typeof x === 'string')) : new Set();
  } catch {
    return new Set();
  }
}

interface Props {
  summaries: CanvasSummary[];
  activeCanvasId: string | null;
  activeCanvas: CanvasDocument | null;
  focusedNodeId: string | null;
  onSelectCanvas: (id: string) => void;
  onSelectNode: (nodeId: string) => void;
  onCreateCanvas: () => void;
  onCreateCanvasInDir: (workspaceDir: string) => void;
  onCreateNode: () => void;
  onDeleteCanvas: (id: string) => void;
  onRenameCanvas: (id: string, name: string) => void;
  onSwitchWorkspace: (id: string) => void;
  onOpenSettings: () => void;
}

function NodeTreeRow({
  node,
  active,
  onClick,
}: {
  node: CanvasNodeData;
  active: boolean;
  onClick: () => void;
}) {
  const { t } = useI18n();
  const blank = isBlankNode(node);
  const council = !blank && isCouncilNode(node);
  const title =
    node.title && node.title !== 'Untitled Node' && node.title !== 'Blank Node'
      ? node.title
      : blank
      ? t('blankNodeTitle')
      : council
      ? t('groupChat')
      : t('untitledNode');

  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        'group flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-[12px] transition-colors',
        active
          ? 'bg-[var(--foreground)]/[0.08] font-medium text-[var(--foreground)]'
          : 'text-[var(--muted-foreground)] hover:bg-[var(--foreground)]/[0.045] hover:text-[var(--foreground)]',
      )}
    >
      <span className="grid w-4 shrink-0 place-items-center">
        {council ? (
          <Users size={12} className="text-[var(--muted-foreground)]" />
        ) : node.members[0] ? (
          <ProviderIcon provider={node.members[0].provider} size={13} tile={false} />
        ) : (
          <span className="h-1.5 w-1.5 rounded-full border border-[var(--muted-foreground)]/60" />
        )}
      </span>

      <span className="min-w-0 flex-1 truncate">{title}</span>

      {node.status === 'running' && (
        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--success)] animate-pulse" />
      )}
      {node.status === 'waiting' && (
        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--warning)] animate-pulse" />
      )}
      {node.status === 'error' && (
        <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--destructive)]" />
      )}
    </button>
  );
}

function CanvasTreeSection({
  s,
  active,
  focusedNodeId,
  liveCanvas,
  editing,
  onStartEdit,
  onEndEdit,
  onContextMenu,
  onSelectCanvas,
  onSelectNode,
  onCreateNode,
  onDelete,
  onRename,
}: {
  s: CanvasSummary;
  active: boolean;
  focusedNodeId: string | null;
  liveCanvas: CanvasDocument | null;
  editing: boolean;
  onStartEdit: () => void;
  onEndEdit: () => void;
  onContextMenu: (e: React.MouseEvent) => void;
  onSelectCanvas: () => void;
  onSelectNode: (nodeId: string) => void;
  onCreateNode: () => void;
  onDelete: () => void;
  onRename: (name: string) => void;
}) {
  const { t } = useI18n();
  const { settings } = useSettings();
  const [expanded, setExpanded] = useState(true);
  const [armed, setArmed] = useState(false);
  const [name, setName] = useState(s.name);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!editing) setName(s.name);
  }, [s.name, editing]);

  useEffect(() => {
    if (editing) {
      setName(s.name);
      requestAnimationFrame(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      });
    }
  }, [editing, s.name]);

  useEffect(() => {
    if (!armed) return;
    const id = setTimeout(() => setArmed(false), 2600);
    return () => clearTimeout(id);
  }, [armed]);

  const commit = () => {
    onEndEdit();
    const v = name.trim();
    if (v && v !== s.name) onRename(v);
    else setName(s.name);
  };

  const nodes = liveCanvas?.nodes ?? [];
  const running = liveCanvas ? nodes.filter((n) => n.status === 'running').length : s.runningCount;
  const isCanvasViewActive = active && !focusedNodeId;

  return (
    <div className="mb-1">
      <div
        onClick={onSelectCanvas}
        onContextMenu={onContextMenu}
        title={t('renameHint')}
        className={cn(
          'group flex h-7 cursor-pointer items-center gap-1 rounded-md px-1.5 text-[12.5px] transition-colors',
          isCanvasViewActive
            ? 'bg-[var(--foreground)]/[0.08] font-medium text-[var(--foreground)]'
            : active
            ? 'font-medium text-[var(--foreground)] hover:bg-[var(--foreground)]/[0.045]'
            : 'text-[var(--muted-foreground)] hover:bg-[var(--foreground)]/[0.045] hover:text-[var(--foreground)]',
        )}
      >
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            if (!active) onSelectCanvas();
            setExpanded((v) => !v);
          }}
          className="grid h-4 w-4 shrink-0 place-items-center rounded text-[var(--muted-foreground)] hover:text-[var(--foreground)]"
        >
          {active && expanded ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
        </button>

        <Layers size={12} className="shrink-0 text-[var(--muted-foreground)]" />

        <div className="min-w-0 flex-1 pl-0.5" onDoubleClick={onStartEdit}>
          {editing ? (
            <input
              ref={inputRef}
              value={name}
              onChange={(e) => setName(e.target.value)}
              onClick={(e) => e.stopPropagation()}
              onBlur={commit}
              onKeyDown={(e) => {
                if (e.key === 'Enter') commit();
                if (e.key === 'Escape') {
                  setName(s.name);
                  onEndEdit();
                }
              }}
              className="w-full rounded bg-[var(--background)] px-1.5 py-0.5 text-[12px] text-[var(--foreground)] shadow-[inset_0_0_0_1px_var(--ring-accent)] outline-none"
            />
          ) : (
            <span className="block truncate">{s.name || t('untitledCanvas')}</span>
          )}
        </div>

        {running > 0 && (
          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--success)] animate-pulse" />
        )}

        {active && !editing && (
          <button
            type="button"
            title={t('newNode')}
            onClick={(e) => {
              e.stopPropagation();
              onCreateNode();
            }}
            className="grid h-5 w-5 shrink-0 place-items-center rounded text-[var(--muted-foreground)] opacity-0 transition-opacity hover:bg-[var(--background)] hover:text-[var(--foreground)] group-hover:opacity-100"
          >
            <Plus size={12} />
          </button>
        )}

        {!editing && (
          <button
            type="button"
            title={armed ? t('clickAgainToDelete') : t('deleteCanvas')}
            onClick={(e) => {
              e.stopPropagation();
              if (!settings.confirmDeleteCanvas || armed) onDelete();
              else setArmed(true);
            }}
            className={cn(
              'grid h-5 w-5 shrink-0 place-items-center rounded transition-all',
              armed
                ? 'bg-[var(--destructive)] text-white opacity-100'
                : 'text-[var(--muted-foreground)] opacity-0 hover:bg-[var(--background)] hover:text-[var(--destructive)] group-hover:opacity-100',
            )}
          >
            <Trash2 size={11} />
          </button>
        )}
      </div>

      {/* Nested Thread / Node List */}
      {active && expanded && nodes.length > 0 && (
        <div className="mt-0.5 ml-3.5 space-y-0.5 border-l border-[var(--border)] pl-2">
          {nodes.map((node) => (
            <NodeTreeRow
              key={node.id}
              node={node}
              active={focusedNodeId === node.id}
              onClick={() => onSelectNode(node.id)}
            />
          ))}
        </div>
      )}
    </div>
  );
}

export function Sidebar(props: Props) {
  const { summaries, activeCanvasId, activeCanvas, focusedNodeId } = props;
  const { t } = useI18n();
  const [editingCanvasId, setEditingCanvasId] = useState<string | null>(null);
  const [ctxMenu, setCtxMenu] = useState<{ canvasId: string; x: number; y: number } | null>(null);
  const [collapsedDirs, setCollapsedDirs] = useState<Set<string>>(() => readCollapsedDirs());
  const menuRef = useRef<HTMLDivElement>(null);

  const groups = useMemo(() => buildWorkspaceGroups(summaries), [summaries]);

  // Persist collapsed folder state
  useEffect(() => {
    try {
      localStorage.setItem(COLLAPSED_DIRS_KEY, JSON.stringify([...collapsedDirs]));
    } catch {
      /* ignore */
    }
  }, [collapsedDirs]);

  // Auto-expand the folder containing the active canvas whenever activeCanvasId changes
  useEffect(() => {
    if (!activeCanvasId) return;
    const activeSummary = summaries.find((s) => s.id === activeCanvasId);
    if (!activeSummary) return;
    const key = normalizeWorkspaceKey(activeSummary.workspaceDir);
    setCollapsedDirs((prev) => {
      if (!prev.has(key)) return prev;
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
  }, [activeCanvasId, summaries]);

  const toggleGroup = (key: string) => {
    setCollapsedDirs((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const allCollapsed = groups.length > 0 && groups.every((g) => collapsedDirs.has(g.key));
  const toggleAllGroups = () => {
    if (allCollapsed) {
      setCollapsedDirs(new Set());
    } else {
      setCollapsedDirs(new Set(groups.map((g) => g.key)));
    }
  };

  useEffect(() => {
    if (!ctxMenu) return;
    const onPointerDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setCtxMenu(null);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setCtxMenu(null);
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKey);
    };
  }, [ctxMenu]);

  const openCanvasMenu = (canvasId: string, e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const x = Math.min(e.clientX, window.innerWidth - 196);
    const y = Math.min(e.clientY, window.innerHeight - 170);
    setCtxMenu({ canvasId, x, y });
  };

  return (
    <aside className="flex h-full w-[240px] shrink-0 flex-col border-r border-[var(--border)] bg-[var(--sidebar)] select-none">
      {/* Unified 40px Header */}
      <div className="flex h-10 shrink-0 items-center justify-between border-b border-[var(--border)] px-3">
        <div className="flex items-center gap-2 text-[var(--foreground)]">
          <BrandLogo size={18} />
          <span className="text-[13px] font-semibold tracking-tight">MutuCode</span>
        </div>

        <IconButton size="xs" onClick={props.onCreateCanvas} title={t('newCanvas')}>
          <Plus size={14} />
        </IconButton>
      </div>

      {/* Tree Navigation: Workspace Folders -> Canvases -> Nested Node Threads */}
      <div className="flex min-h-0 flex-1 flex-col px-2 py-2.5">
        <div className="mb-1.5 flex items-center justify-between px-2 text-[11px] font-medium text-[var(--muted-foreground)]/80">
          <span>{t('canvases')}</span>
          {groups.length > 1 && (
            <button
              type="button"
              onClick={toggleAllGroups}
              title={allCollapsed ? t('expandAllFolders') : t('collapseAllFolders')}
              className="grid h-5 w-5 place-items-center rounded text-[var(--muted-foreground)] transition-colors hover:bg-[var(--foreground)]/[0.06] hover:text-[var(--foreground)]"
            >
              {allCollapsed ? <ChevronsUpDown size={12} /> : <ChevronsDownUp size={12} />}
            </button>
          )}
        </div>

        <div className="min-h-0 flex-1 space-y-2 overflow-y-auto">
          {groups.map((group) => {
            const collapsed = collapsedDirs.has(group.key);
            const hasActive = group.canvases.some((s) => s.id === activeCanvasId);
            const liveRunning = group.canvases.reduce((acc, s) => {
              if (s.id === activeCanvasId && activeCanvas) {
                return acc + activeCanvas.nodes.filter((n) => n.status === 'running').length;
              }
              return acc + s.runningCount;
            }, 0);
            return (
              <div key={group.key}>
                <div
                  onClick={() => toggleGroup(group.key)}
                  title={group.workspaceDir}
                  className={cn(
                    'group flex h-7 cursor-pointer items-center gap-1 rounded-md px-1.5 text-[11.5px] font-medium transition-colors',
                    hasActive
                      ? 'text-[var(--foreground)] hover:bg-[var(--foreground)]/[0.05]'
                      : 'text-[var(--muted-foreground)] hover:bg-[var(--foreground)]/[0.045] hover:text-[var(--foreground)]',
                  )}
                >
                  <span className="grid h-4 w-4 shrink-0 place-items-center text-[var(--muted-foreground)]">
                    {collapsed ? <ChevronRight size={11} /> : <ChevronDown size={11} />}
                  </span>
                  {collapsed ? (
                    <Folder size={12.5} className="shrink-0 text-[var(--muted-foreground)]" />
                  ) : (
                    <FolderOpen size={12.5} className="shrink-0 text-[var(--muted-foreground)]" />
                  )}
                  <span className="min-w-0 flex-1 truncate pl-0.5">{group.label}</span>

                  {collapsed && liveRunning > 0 && (
                    <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--success)] animate-pulse" />
                  )}

                  <span className="shrink-0 font-mono text-[10px] tabular-nums text-[var(--muted-foreground)]/70 group-hover:hidden">
                    {group.canvases.length}
                  </span>

                  <button
                    type="button"
                    title={t('newCanvasInFolder', { dir: group.label })}
                    onClick={(e) => {
                      e.stopPropagation();
                      if (collapsed) toggleGroup(group.key);
                      props.onCreateCanvasInDir(group.workspaceDir);
                    }}
                    className="hidden h-5 w-5 shrink-0 place-items-center rounded text-[var(--muted-foreground)] transition-colors hover:bg-[var(--background)] hover:text-[var(--foreground)] group-hover:grid"
                  >
                    <Plus size={12} />
                  </button>
                </div>

                {!collapsed && (
                  <div className="mt-0.5 ml-2.5 border-l border-[var(--border)]/70 pl-1.5">
                    {group.canvases.map((s) => {
                      const isActive = s.id === activeCanvasId;
                      return (
                        <CanvasTreeSection
                          key={s.id}
                          s={s}
                          active={isActive}
                          focusedNodeId={focusedNodeId}
                          liveCanvas={isActive ? activeCanvas : null}
                          editing={editingCanvasId === s.id}
                          onStartEdit={() => setEditingCanvasId(s.id)}
                          onEndEdit={() => setEditingCanvasId((cur) => (cur === s.id ? null : cur))}
                          onContextMenu={(e) => openCanvasMenu(s.id, e)}
                          onSelectCanvas={() => props.onSelectCanvas(s.id)}
                          onSelectNode={props.onSelectNode}
                          onCreateNode={props.onCreateNode}
                          onDelete={() => props.onDeleteCanvas(s.id)}
                          onRename={(name) => props.onRenameCanvas(s.id, name)}
                        />
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* Quiet Bottom Settings Trigger */}
      <div className="shrink-0 border-t border-[var(--border)] p-2">
        <button
          type="button"
          onClick={props.onOpenSettings}
          title={`${t('settings')} (Ctrl+,)`}
          className="flex h-7 w-full items-center justify-between rounded-md px-2 text-[12px] text-[var(--muted-foreground)] transition-colors hover:bg-[var(--foreground)]/[0.05] hover:text-[var(--foreground)]"
        >
          <span className="flex items-center gap-2">
            <Settings size={13} className="shrink-0 opacity-80" />
            <span>{t('settings')}</span>
          </span>
          <Kbd>Ctrl+,</Kbd>
        </button>
      </div>

      {/* Custom Canvas Right-Click Context Menu */}
      {ctxMenu && (
        <div
          ref={menuRef}
          role="menu"
          onContextMenu={(e) => e.preventDefault()}
          style={{ left: ctxMenu.x, top: ctxMenu.y }}
          className="fixed z-50 min-w-[184px] rounded-xl bg-[var(--popover)] p-1 text-[var(--popover-foreground)] shadow-[var(--shadow-float)]"
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              const id = ctxMenu.canvasId;
              setCtxMenu(null);
              setEditingCanvasId(id);
            }}
            className="flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-[12px] text-[var(--foreground)] transition-colors hover:bg-[var(--foreground)]/[0.06]"
          >
            <Pencil size={12.5} className="shrink-0 text-[var(--muted-foreground)]" />
            <span>{t('renameCanvas')}</span>
          </button>

          <button
            type="button"
            role="menuitem"
            onClick={() => {
              const id = ctxMenu.canvasId;
              setCtxMenu(null);
              if (id !== activeCanvasId) props.onSelectCanvas(id);
              props.onCreateNode();
            }}
            className="flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-[12px] text-[var(--foreground)] transition-colors hover:bg-[var(--foreground)]/[0.06]"
          >
            <Plus size={12.5} className="shrink-0 text-[var(--muted-foreground)]" />
            <span>{t('newNode')}</span>
          </button>

          <button
            type="button"
            role="menuitem"
            onClick={() => {
              const id = ctxMenu.canvasId;
              setCtxMenu(null);
              props.onSwitchWorkspace(id);
            }}
            className="flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-[12px] text-[var(--foreground)] transition-colors hover:bg-[var(--foreground)]/[0.06]"
          >
            <FolderOpen size={12.5} className="shrink-0 text-[var(--muted-foreground)]" />
            <span>{t('changeWorkspace')}</span>
          </button>

          <div className="my-1 h-px bg-[var(--border)]" />

          <button
            type="button"
            role="menuitem"
            onClick={() => {
              const id = ctxMenu.canvasId;
              setCtxMenu(null);
              props.onDeleteCanvas(id);
            }}
            className="flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-[12px] text-[var(--destructive)] transition-colors hover:bg-[var(--destructive)]/10"
          >
            <Trash2 size={12.5} className="shrink-0" />
            <span>{t('deleteCanvas')}</span>
          </button>
        </div>
      )}
    </aside>
  );
}
