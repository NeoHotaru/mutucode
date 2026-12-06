import { useEffect, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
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

interface Props {
  summaries: CanvasSummary[];
  activeCanvasId: string | null;
  activeCanvas: CanvasDocument | null;
  focusedNodeId: string | null;
  onSelectCanvas: (id: string) => void;
  onSelectNode: (nodeId: string) => void;
  onCreateCanvas: () => void;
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
  const menuRef = useRef<HTMLDivElement>(null);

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

      {/* Tree Navigation: Canvases -> Nested Node Threads */}
      <div className="flex min-h-0 flex-1 flex-col px-2 py-2.5">
        <div className="mb-1.5 flex items-center justify-between px-2 text-[11px] font-medium text-[var(--muted-foreground)]/80">
          <span>{t('canvases')}</span>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto">
          {summaries.map((s) => {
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
