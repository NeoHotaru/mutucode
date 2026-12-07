import { createContext, memo, useContext, useEffect, useRef, useState } from 'react';
import type { SyntheticEvent } from 'react';
import { Handle, Position } from '@xyflow/react';
import type { Node, NodeProps } from '@xyflow/react';
import { Check, ChevronDown, GitBranch, Lock, Merge, Pencil, Play, Plus, Square, X } from 'lucide-react';
import type { CanvasNodeData, DetectedProvider, NodeStatus, PermissionMode, ProviderId } from '../../../shared/types';
import { useI18n } from '../i18n';
import { cn } from '../lib/cn';
import { STATUS_KEY, formatElapsed, formatTokens, formatUsageParts, tail, useNow } from '../util';
import { ModelPickerPopover } from './ModelPickerPopover';
import { PermissionPicker } from './PermissionPicker';
import { ProviderIcon, ProviderStack } from './ProviderIcon';
import { currentSpeaker, formatEffort, isBlankNode, isCouncilNode, modelLabelFor } from './NodeBits';
import type { ProviderMap } from './NodeBits';

export type MeshFlowNode = Node<{ node: CanvasNodeData }, 'mesh'>;

export interface UpstreamProgress {
  total: number;
  ready: number;
  awaiting: number;
  failed: number;
}

export interface NodeCardActions {
  providers: ProviderMap;
  providersList: DetectedProvider[];
  mergeTargetId: string | null;
  upstreamReadyIds: Set<string>;
  delegatedByNodeId: Map<string, { fromTitle: string; task: string }>;
  upstreamProgressByNodeId: Map<string, UpstreamProgress>;
  editingTitleNodeId: string | null;
  modelPickerNodeId: string | null;
  startRename: (nodeId: string) => void;
  stopRename: () => void;
  rename: (nodeId: string, title: string) => void;
  setModelPickerNodeId: (nodeId: string | null) => void;
  setNodeModel: (nodeId: string, pick: { provider: ProviderId; model: string; effort?: string }) => void;
  setNodePermission: (nodeId: string, permissionMode: PermissionMode) => void;
  open: (nodeId: string) => void;
  run: (nodeId: string) => void;
  approve: (nodeId: string) => void;
  stop: (nodeId: string) => void;
  remove: (nodeId: string) => void;
}

export const NodeCardContext = createContext<NodeCardActions | null>(null);

function stopProp(e: SyntheticEvent) {
  e.stopPropagation();
}

function InlineTitleInput({
  initialValue,
  placeholder,
  onCommit,
  onCancel,
}: {
  initialValue: string;
  placeholder: string;
  onCommit: (next: string) => void;
  onCancel: () => void;
}) {
  const [val, setVal] = useState(initialValue);
  const inputRef = useRef<HTMLInputElement>(null);
  const doneRef = useRef(false);

  useEffect(() => {
    const el = inputRef.current;
    if (!el) return;
    el.focus();
    el.select();
  }, []);

  const commit = () => {
    if (doneRef.current) return;
    doneRef.current = true;
    const trimmed = val.trim();
    if (trimmed && trimmed !== initialValue.trim()) {
      onCommit(trimmed);
    } else {
      onCancel();
    }
  };

  return (
    <input
      ref={inputRef}
      value={val}
      placeholder={placeholder}
      onPointerDown={stopProp}
      onClick={stopProp}
      onDoubleClick={stopProp}
      onChange={(e) => setVal(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Enter') {
          e.preventDefault();
          commit();
        } else if (e.key === 'Escape') {
          e.preventDefault();
          doneRef.current = true;
          onCancel();
        }
      }}
      className="nodrag nopan min-w-0 flex-1 rounded bg-[var(--background)] px-1.5 py-0.5 text-[12px] font-medium text-[var(--foreground)] outline-none ring-1 ring-[var(--ring-accent)]"
    />
  );
}

const STATUS_DOT_CLS: Record<NodeStatus, string> = {
  idle: 'bg-[var(--muted-foreground)]/40',
  waiting: 'bg-[var(--warning)] animate-pulse',
  running: 'bg-[var(--success)] animate-pulse',
  done: 'bg-[var(--success)]',
  error: 'bg-[var(--destructive)]',
  stopped: 'bg-[var(--muted-foreground)]/50',
};

function DeleteMicroBtn({ running, onDelete }: { running: boolean; onDelete: () => void }) {
  const { t } = useI18n();
  const [armed, setArmed] = useState(false);

  useEffect(() => {
    if (!armed) return;
    const id = setTimeout(() => setArmed(false), 2600);
    return () => clearTimeout(id);
  }, [armed]);

  return (
    <button
      type="button"
      title={running && !armed ? t('confirmDeleteRunning') : t('delete')}
      onPointerDown={stopProp}
      onClick={(e) => {
        e.stopPropagation();
        if (running && !armed) {
          setArmed(true);
          return;
        }
        onDelete();
      }}
      className={cn(
        'nodrag inline-flex h-5 items-center gap-0.5 rounded px-1 text-[10.5px] font-medium transition-colors',
        armed
          ? 'bg-[var(--destructive)] text-white'
          : 'text-[var(--muted-foreground)] hover:bg-[var(--accent)] hover:text-[var(--destructive)]',
      )}
    >
      <X size={12} />
      {armed && <span>{t('confirmQ')}</span>}
    </button>
  );
}

const HANDLE_CLS =
  '!h-2 !w-2 !rounded-full !border-[1.5px] !border-[var(--card)] !bg-[var(--muted-foreground)] hover:!bg-[var(--foreground)] !transition-colors';

function AgentNodeCardImpl({ data, selected }: NodeProps<MeshFlowNode>) {
  const n = data.node;
  const ctx = useContext(NodeCardContext);
  const { t } = useI18n();
  const live = n.status === 'running';
  const now = useNow(live);
  if (!ctx) return null;

  const blank = isBlankNode(n);
  const council = !blank && isCouncilNode(n);
  const mergeTarget = ctx.mergeTargetId === n.id;
  const elapsed = formatElapsed(n.startedAt, live ? undefined : n.finishedAt, now);
  const speaker = council && live ? currentSpeaker(n) : null;
  const cleanSnippet = (raw: string) =>
    raw
      .replace(/```[\s\S]*?```/g, '[code]')
      .replace(/[#*`_>]+/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  const rawPreview =
    (n.status === 'error' || n.status === 'stopped') && n.errorMessage
      ? n.errorMessage
      : n.status === 'running'
      ? tail(cleanSnippet(n.livePreview || ''), 120)
      : cleanSnippet(n.lastOutput || n.livePreview || '').slice(0, 120);
  const preview = rawPreview;
  const runnable = n.status !== 'running' && n.status !== 'waiting';

  const handles = (
    <>
      <Handle type="target" position={Position.Left} className={HANDLE_CLS} />
      <Handle type="source" position={Position.Right} className={HANDLE_CLS} />
    </>
  );

  const isEditingTitle = ctx.editingTitleNodeId === n.id;
  const isModelPickerOpen = ctx.modelPickerNodeId === n.id;

  if (blank) {
    const blankDisplayTitle =
      n.title && n.title !== 'Untitled Node' && n.title !== 'Blank Node' ? n.title : '';
    return (
      <div
        className={cn(
          'group relative flex w-[264px] items-center gap-2.5 rounded-xl border border-dashed bg-[var(--card)] px-3 py-2.5 text-[var(--card-foreground)] transition-all duration-150',
          selected
            ? 'border-[var(--ring-accent)] shadow-[var(--shadow-card-hover)]'
            : 'border-[var(--border-strong)] shadow-[var(--shadow-card)] hover:border-[var(--foreground)]/35',
        )}
      >
        {handles}
        <Plus size={14} className="shrink-0 text-[var(--muted-foreground)]" />
        <div className="min-w-0 flex-1 space-y-1">
          {isEditingTitle ? (
            <InlineTitleInput
              initialValue={blankDisplayTitle}
              placeholder={t('blankNodeTitle')}
              onCommit={(next) => ctx.rename(n.id, next)}
              onCancel={ctx.stopRename}
            />
          ) : (
            <div
              onDoubleClick={(e) => {
                e.stopPropagation();
                ctx.startRename(n.id);
              }}
              title={t('renameNode')}
              className="truncate text-[12.5px] font-medium tracking-[-0.01em] text-[var(--foreground)]"
            >
              {blankDisplayTitle || t('blankNodeTitle')}
            </div>
          )}
          <div className="nodrag nopan flex items-center gap-1.5" onPointerDown={stopProp} onClick={stopProp}>
            <ModelPickerPopover
              providers={ctx.providersList}
              selectedProvider={null}
              selectedModel=""
              placement="down"
              open={isModelPickerOpen}
              onOpenChange={(open) => ctx.setModelPickerNodeId(open ? n.id : null)}
              onChange={(pick) => {
                ctx.setNodeModel(n.id, pick);
                ctx.setModelPickerNodeId(null);
              }}
              trigger={
                <button
                  type="button"
                  className="inline-flex items-center gap-1 rounded-md bg-[var(--secondary)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--muted-foreground)] transition-colors hover:bg-[var(--accent)] hover:text-[var(--foreground)]"
                >
                  <span>{t('pickModelOnCard')}</span>
                  <ChevronDown size={10} />
                </button>
              }
            />
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100">
          <button
            type="button"
            title={t('renameNode')}
            onPointerDown={stopProp}
            onClick={(e) => {
              e.stopPropagation();
              ctx.startRename(n.id);
            }}
            className="nodrag grid h-5 w-5 place-items-center rounded text-[var(--muted-foreground)] hover:bg-[var(--accent)] hover:text-[var(--foreground)]"
          >
            <Pencil size={11} />
          </button>
          <DeleteMicroBtn running={false} onDelete={() => ctx.remove(n.id)} />
        </div>
      </div>
    );
  }

  const member = n.members[0];

  return (
    <div
      className={cn(
        'group relative w-[268px] rounded-xl bg-[var(--card)] text-[var(--card-foreground)] transition-all duration-150',
        mergeTarget
          ? 'shadow-[var(--shadow-card-hover)] ring-2 ring-[var(--ring-accent)]'
          : selected
          ? 'shadow-[var(--shadow-card-hover)] ring-1.5 ring-[var(--ring-accent)]/75'
          : n.status === 'error'
          ? 'shadow-[var(--shadow-card)] ring-1 ring-[var(--destructive)]/55'
          : n.status === 'running'
          ? 'shadow-[var(--shadow-card-hover)] ring-1 ring-[var(--success)]/50'
          : 'shadow-[var(--shadow-card)] hover:shadow-[var(--shadow-card-hover)]',
      )}
    >
      {handles}

      {mergeTarget && (
        <div className="absolute -top-3 left-1/2 z-10 flex -translate-x-1/2 items-center gap-1 whitespace-nowrap rounded-full bg-[var(--ring-accent)] px-2.5 py-0.5 text-[10.5px] font-medium text-white shadow-md">
          <Merge size={10} />
          <span>{t('dropToMerge')}</span>
        </div>
      )}

      {/* Calm 34px Card Header */}
      <div className="flex h-[34px] items-center gap-2 rounded-t-xl border-b border-[var(--border)] bg-[var(--foreground)]/[0.02] px-3">
        {council ? (
          <ProviderStack members={n.members} size={18} />
        ) : (
          <ProviderIcon provider={member.provider} size={15} tile={false} />
        )}

        {isEditingTitle ? (
          <InlineTitleInput
            initialValue={n.title || ''}
            placeholder={council ? t('groupChat') : t('untitledNode')}
            onCommit={(next) => ctx.rename(n.id, next)}
            onCancel={ctx.stopRename}
          />
        ) : (
          <span
            onDoubleClick={(e) => {
              e.stopPropagation();
              ctx.startRename(n.id);
            }}
            className="min-w-0 flex-1 truncate text-[12.5px] font-medium tracking-[-0.01em] text-[var(--foreground)]"
            title={n.title}
          >
            {n.title || (council ? t('groupChat') : t('blankNodeTitle'))}
          </span>
        )}

        {/* Hover / Live Micro Controls */}
        <div
          className={cn(
            'flex shrink-0 items-center gap-0.5 transition-opacity',
            !runnable ? 'opacity-100' : 'opacity-0 group-hover:opacity-100',
          )}
        >
          {!isEditingTitle && (
            <button
              type="button"
              onPointerDown={stopProp}
              onClick={(e) => {
                e.stopPropagation();
                ctx.startRename(n.id);
              }}
              title={t('renameNode')}
              className="nodrag grid h-5 w-5 place-items-center rounded text-[var(--muted-foreground)] hover:bg-[var(--accent)] hover:text-[var(--foreground)]"
            >
              <Pencil size={10.5} />
            </button>
          )}
          {runnable ? (
            <button
              type="button"
              onPointerDown={stopProp}
              onClick={(e) => {
                e.stopPropagation();
                ctx.run(n.id);
              }}
              title={t('run')}
              className="nodrag grid h-5 w-5 place-items-center rounded text-[var(--muted-foreground)] hover:bg-[var(--accent)] hover:text-[var(--foreground)]"
            >
              <Play size={11} fill="currentColor" />
            </button>
          ) : (
            <button
              type="button"
              onPointerDown={stopProp}
              onClick={(e) => {
                e.stopPropagation();
                ctx.stop(n.id);
              }}
              title={t('stop')}
              className="nodrag grid h-5 w-5 place-items-center rounded text-[var(--destructive)] hover:bg-[var(--destructive)]/15"
            >
              <Square size={10} fill="currentColor" />
            </button>
          )}
          <DeleteMicroBtn
            running={n.status === 'running' || n.status === 'waiting'}
            onDelete={() => ctx.remove(n.id)}
          />
        </div>

        {/* Clean 6px Status Dot */}
        <span
          title={t(STATUS_KEY[n.status])}
          className={cn('h-1.5 w-1.5 shrink-0 rounded-full', STATUS_DOT_CLS[n.status])}
        />
      </div>

      {/* Compact Body */}
      <div className="space-y-1.5 px-2.5 py-2">
        <div className="flex items-center justify-between gap-2 font-mono text-[10.5px] text-[var(--muted-foreground)]">
          {council ? (
            <span className="min-w-0 truncate">
              {`${n.councilMode === 'relay' ? t('modeRelay') : t('modeDebateShort')} ${t('roundsShort', { n: n.councilRounds })} · ${t('membersCount', { n: n.members.length })}`}
            </span>
          ) : (
            <div className="nodrag nopan min-w-0" onPointerDown={stopProp} onClick={stopProp}>
              <ModelPickerPopover
                providers={ctx.providersList}
                selectedProvider={member.provider}
                selectedModel={member.model}
                selectedEffort={member.effort}
                disabled={!runnable}
                placement="down"
                open={isModelPickerOpen}
                onOpenChange={(open) => ctx.setModelPickerNodeId(open ? n.id : null)}
                onChange={(pick) => {
                  ctx.setNodeModel(n.id, pick);
                  ctx.setModelPickerNodeId(null);
                }}
                trigger={
                  <button
                    type="button"
                    disabled={!runnable}
                    title={t('pickModelOnCard')}
                    className="inline-flex max-w-full items-center gap-1 rounded px-1 py-0.5 -ml-1 text-left font-mono text-[10.5px] text-[var(--muted-foreground)] transition-colors hover:bg-[var(--secondary)] hover:text-[var(--foreground)] disabled:opacity-60"
                  >
                    <span className="truncate">
                      {`${modelLabelFor(member, ctx.providers)}${member.effort ? ` · ${formatEffort(member.effort, t, true)}` : ''}`}
                    </span>
                    <ChevronDown size={10} className="shrink-0 opacity-65" />
                  </button>
                }
              />
            </div>
          )}

          <div className="flex shrink-0 items-center gap-1.5">
            {n.manualTrigger && (
              <span title={t('holdNodeTip')} className="text-[var(--warning)]">
                <Lock size={10} />
              </span>
            )}
            {n.useWorktree && (
              <span title={n.worktreeBranch ?? t('worktree')}>
                <GitBranch size={10} />
              </span>
            )}
            <div className="nodrag nopan" onPointerDown={stopProp} onClick={stopProp}>
              <PermissionPicker
                compact
                placement="down"
                value={n.permissionMode ?? 'workspace'}
                disabled={live}
                triggerTitle={t('permCardTip')}
                onChange={(mode) => ctx.setNodePermission(n.id, mode)}
              />
            </div>
            {n.usage && (() => {
              const u = formatUsageParts(n.usage);
              return (
                <span title={u.tooltip} className="tabular-nums opacity-85">
                  {formatTokens(n.usage.inputTokens + n.usage.outputTokens)}
                </span>
              );
            })()}
            {elapsed && <span className="tabular-nums">{elapsed}</span>}
          </div>
        </div>

        {council && live && (
          <div className="truncate text-[11px] text-[var(--success)]">
            {speaker ? t('speaking', { name: speaker }) : t('thinking')}
          </div>
        )}

        {(() => {
          const delegated = ctx.delegatedByNodeId.get(n.id);
          const upProg = ctx.upstreamProgressByNodeId.get(n.id);
          return (
            <>
              {n.awaitingApproval && n.status === 'done' ? (
                <div className="flex items-center justify-between gap-1.5 text-[11px] font-medium text-[var(--ring-accent)]">
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--ring-accent)] animate-pulse" />
                    <span className="truncate">{t('awaitingApprovalCard')}</span>
                  </div>
                  <button
                    type="button"
                    onPointerDown={stopProp}
                    onClick={(e) => {
                      e.stopPropagation();
                      ctx.approve(n.id);
                    }}
                    className="nodrag inline-flex shrink-0 items-center gap-0.5 rounded-md bg-[var(--ring-accent)] px-1.5 py-0.5 text-[10px] font-medium text-white transition-opacity hover:opacity-90"
                  >
                    <Check size={10} />
                    <span>{t('approveCardBtn')}</span>
                  </button>
                </div>
              ) : n.reworkRequest && n.status === 'done' ? (
                <div className="flex items-center gap-1.5 truncate text-[11px] font-medium text-[var(--warning)]">
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--warning)]" />
                  <span className="truncate">
                    {t('reworkRequestedCard', { parent: n.reworkRequest.targetParentTitle })}
                  </span>
                </div>
              ) : upProg && upProg.total >= 2 && upProg.failed > 0 && (n.status === 'waiting' || n.status === 'idle') ? (
                <div className="flex items-center gap-1.5 truncate text-[11px] font-medium text-[var(--destructive)]">
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--destructive)]" />
                  <span className="truncate">
                    {t('upstreamFailedCount', { f: upProg.failed, t: upProg.total })}
                  </span>
                </div>
              ) : upProg && upProg.total >= 2 && n.status === 'waiting' ? (
                <div className="flex items-center gap-1.5 truncate text-[11px] font-medium text-[var(--warning)]">
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--warning)] animate-pulse" />
                  <span className="truncate">
                    {upProg.awaiting > 0
                      ? t('upstreamAwaitingApproval', { r: upProg.ready, t: upProg.total })
                      : t('upstreamWaitingCount', { r: upProg.ready, t: upProg.total })}
                  </span>
                </div>
              ) : n.status === 'idle' && delegated ? (
                <div className="flex items-center gap-1.5 truncate text-[11px] font-medium text-[var(--ring-accent)]">
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--ring-accent)]" />
                  <span className="truncate">{t('delegatedBadge', { from: delegated.fromTitle })}</span>
                </div>
              ) : n.status === 'idle' && ctx.upstreamReadyIds.has(n.id) ? (
                <div className="flex items-center gap-1.5 truncate text-[11px] font-medium text-[var(--ring-accent)]">
                  <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--ring-accent)]" />
                  <span className="truncate">{t('upstreamReadyBadge')}</span>
                </div>
              ) : null}

              <div
                className={cn(
                  'nm-card-preview min-h-[30px] font-mono text-[11px] leading-[1.45] break-words',
                  n.status === 'error'
                    ? 'text-[var(--destructive)]'
                    : preview || delegated
                    ? 'text-[var(--foreground)]/80'
                    : 'text-[var(--muted-foreground)]/75',
                )}
              >
                {preview || (delegated ? cleanSnippet(delegated.task).slice(0, 120) : n.prompt ? tail(n.prompt, 120) : t('noTaskYet'))}
                {live && <span className="vb-caret" />}
              </div>
            </>
          );
        })()}
      </div>
    </div>
  );
}

export const AgentNodeCard = memo(AgentNodeCardImpl);
