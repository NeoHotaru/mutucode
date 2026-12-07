import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type {
  ChangeEvent as ReactChangeEvent,
  ClipboardEvent as ReactClipboardEvent,
  DragEvent as ReactDragEvent,
  KeyboardEvent as ReactKeyboardEvent,
} from 'react';
import {
  ArrowLeft,
  ArrowUp,
  AtSign,
  Bookmark,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock3,
  CornerDownRight,
  File as FileIcon,
  FileText,
  GitBranch,
  Globe,
  ListPlus,
  Loader2,
  Lock,
  PanelRight,
  Paperclip,
  Pencil,
  Plus,
  RotateCw,
  Square,
  Undo2,
  Users,
  X,
  Zap,
} from 'lucide-react';
import type {
  AgentMember,
  CanvasDocument,
  CanvasNodeData,
  ChatDeliveryMode,
  CouncilMode,
  DetectedProvider,
  MessageAttachment,
  NodeMessage,
  ProviderId,
  QueuedNodeMessage,
  UpdateNodeRequest,
} from '../../../shared/types';
import { api, kindForMembers, newMemberId } from '../api';
import { useI18n } from '../i18n';
import { cn } from '../lib/cn';
import { renderMarkdown } from '../markdown';
import { useSettings } from '../settings';
import { errorText, formatElapsed, formatUsageParts, useNow } from '../util';
import { Switch } from './ui/switch';
import { Button, IconButton } from './ui/button';
import { useToast } from './Toast';
import { ActivityLog } from './ActivityLog';
import { ModelPickerPopover } from './ModelPickerPopover';
import { PermissionPicker } from './PermissionPicker';
import { PROVIDER_ORDER, ProviderIcon, ProviderStack } from './ProviderIcon';
import { StatusPill, isBlankNode, isCouncilNode, modelLabelFor, providerName } from './NodeBits';
import type { ProviderMap } from './NodeBits';

interface Props {
  canvas: CanvasDocument;
  node: CanvasNodeData;
  providers: DetectedProvider[];
  inspectorOpen: boolean;
  onToggleInspector: () => void;
  onOpenBrowser: () => void;
  onOpenFile: (path: string) => void;
  onCanvas: (c: CanvasDocument) => void;
  onBack: () => void;
}

const composerDrafts = new Map<string, string>();
const composerAttachmentDrafts = new Map<string, MessageAttachment[]>();
const MAX_UPLOAD_BYTES = 12 * 1024 * 1024;
const MAX_UPLOAD_COUNT = 10;

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const res = typeof reader.result === 'string' ? reader.result : '';
      const comma = res.indexOf(',');
      resolve(comma >= 0 ? res.slice(comma + 1) : res);
    };
    reader.onerror = () => reject(reader.error ?? new Error('Failed to read file.'));
    reader.readAsDataURL(file);
  });
}

function AttachmentStrip({
  attachments,
  onRemove,
  onPreviewImage,
  compact = false,
}: {
  attachments: MessageAttachment[];
  onRemove?: (id: string) => void;
  onPreviewImage?: (url: string, name: string) => void;
  compact?: boolean;
}) {
  const { t } = useI18n();
  if (!attachments.length) return null;
  return (
    <div className="flex flex-wrap items-center gap-2">
      {attachments.map((att) =>
        att.kind === 'image' && att.previewUrl ? (
          <div
            key={att.id}
            className="group relative overflow-hidden rounded-lg border border-[var(--border)] bg-[var(--secondary)]"
            title={`${att.name} (${formatFileSize(att.size)})`}
          >
            <button
              type="button"
              onClick={() => onPreviewImage?.(att.previewUrl!, att.name)}
              className="block focus:outline-none"
            >
              <img
                src={att.previewUrl}
                alt={att.name}
                className={cn(
                  'block object-cover transition-transform duration-150 group-hover:scale-[1.03]',
                  compact ? 'h-12 w-12' : 'h-16 w-16',
                )}
              />
            </button>
            {onRemove && (
              <button
                type="button"
                onClick={() => onRemove(att.id)}
                title={t('removeAttachment')}
                className="absolute right-0.5 top-0.5 grid h-4 w-4 place-items-center rounded-full bg-black/70 text-white opacity-90 transition-opacity hover:bg-black"
              >
                <X size={10} />
              </button>
            )}
          </div>
        ) : (
          <div
            key={att.id}
            title={`${att.name} (${formatFileSize(att.size)})`}
            className="inline-flex max-w-[220px] items-center gap-1.5 rounded-lg border border-[var(--border)] bg-[var(--secondary)]/85 px-2 py-1 text-[11.5px] text-[var(--foreground)]"
          >
            {att.kind === 'text' ? (
              <FileText size={13} className="shrink-0 text-[var(--muted-foreground)]" />
            ) : (
              <FileIcon size={13} className="shrink-0 text-[var(--muted-foreground)]" />
            )}
            <span className="min-w-0 flex-1 truncate font-medium">{att.name}</span>
            <span className="shrink-0 font-mono text-[10px] text-[var(--muted-foreground)]">
              {formatFileSize(att.size)}
            </span>
            {onRemove && (
              <button
                type="button"
                onClick={() => onRemove(att.id)}
                title={t('removeAttachment')}
                className="ml-0.5 grid h-4 w-4 shrink-0 place-items-center rounded text-[var(--muted-foreground)] transition-colors hover:bg-[var(--foreground)]/10 hover:text-[var(--foreground)]"
              >
                <X size={10} />
              </button>
            )}
          </div>
        ),
      )}
    </div>
  );
}

function isDefaultTitle(title: string | undefined, untitledLabel: string, blankLabel: string): boolean {
  if (!title || !title.trim()) return true;
  const v = title.trim();
  return v === 'Untitled Node' || v === 'Blank Node' || v === untitledLabel || v === blankLabel;
}

function makeLabel(provider: ProviderId, model: string, providers: ProviderMap, taken: Set<string>): string {
  const pName = providerName(provider, providers);
  const mLabel = modelLabelFor({ provider, model }, providers);
  const base = mLabel.toLowerCase().includes(pName.toLowerCase()) ? mLabel : `${pName} ${mLabel}`;
  let label = base;
  let i = 2;
  while (taken.has(label)) label = `${base} #${i++}`;
  return label;
}

function relabel(members: AgentMember[], providers: ProviderMap): AgentMember[] {
  const taken = new Set<string>();
  return members.map((m) => {
    const label = makeLabel(m.provider, m.model, providers, taken);
    taken.add(label);
    return label === m.label ? m : { ...m, label };
  });
}

const Markdown = memo(function Markdown({ content, cwd }: { content: string; cwd?: string }) {
  const html = useMemo(() => renderMarkdown(content, cwd), [content, cwd]);
  return <div className="md" dangerouslySetInnerHTML={{ __html: html }} />;
});

/**
 * T3 Code / Codex App / Claude Code left-aligned document stream message:
 * - No WeChat-style right-aligned bubbles
 * - Clean subtle user prompt block
 * - Borderless flat agent turn with inline compact ActivityLog rows
 */
const MessageItem = memo(function MessageItem({
  m,
  node,
  cwd,
  providers,
  onOpenFile,
  onPreviewImage,
}: {
  m: NodeMessage;
  node: CanvasNodeData;
  cwd: string;
  providers: ProviderMap;
  onOpenFile: (path: string) => void;
  onPreviewImage: (url: string, name: string) => void;
}) {
  const { t } = useI18n();
  const time = useMemo(() => {
    const d = new Date(m.createdAt);
    return Number.isNaN(d.getTime()) ? '' : d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }, [m.createdAt]);

  if (m.role === 'system') {
    return (
      <div className="border-y border-[var(--border)] py-1.5 font-mono text-[11px] text-[var(--muted-foreground)]">
        {m.content}
      </div>
    );
  }

  if (m.role === 'user') {
    return (
      <div className="rounded-lg border border-[var(--border)] bg-[var(--secondary)]/65 px-3.5 py-2.5">
        <div className="mb-1 flex items-center justify-between gap-2 text-[11px] text-[var(--muted-foreground)]">
          <span className="font-medium text-[var(--foreground)]/80">
            {t('you')}
            {m.senderLabel && m.senderLabel !== 'You' && m.senderLabel !== t('you') ? ` → ${m.senderLabel}` : ''}
          </span>
          <span className="nm-timestamp font-mono">{time}</span>
        </div>
        {m.attachments && m.attachments.length > 0 && (
          <div className={cn(m.content.trim() && 'mb-2')}>
            <AttachmentStrip attachments={m.attachments} onPreviewImage={onPreviewImage} />
          </div>
        )}
        {m.content.trim() && (
          <div className="text-[var(--foreground)]">
            <Markdown content={m.content} cwd={cwd} />
          </div>
        )}
      </div>
    );
  }

  const member = node.members.find((x) => x.id === m.memberId);
  const provider = m.provider ?? member?.provider;
  const model = m.model ?? member?.model;
  const name = m.senderLabel || member?.label || (provider ? providerName(provider, providers) : 'Agent');
  const modelText = provider && model ? modelLabelFor({ provider, model }, providers) : model;

  return (
    <div className="space-y-1.5">
      {/* Flat minimal header line */}
      <div className="flex items-center gap-2">
        {provider ? (
          <ProviderIcon provider={provider} size={15} tile={false} />
        ) : (
          <span className="h-3.5 w-3.5 rounded-sm bg-[var(--secondary)]" />
        )}
        <span className="text-[12.5px] font-semibold text-[var(--foreground)]">{name}</span>
        {modelText && modelText !== name && (
          <span className="font-mono text-[11px] text-[var(--muted-foreground)]">{modelText}</span>
        )}
        {typeof m.round === 'number' && (
          <span className="font-mono text-[10.5px] text-[var(--muted-foreground)]">· {t('roundBadge', { n: m.round })}</span>
        )}
        {m.vote && (
          <span
            className={cn(
              'rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold tracking-wide',
              m.vote === 'approve'
                ? 'bg-[var(--success)]/12 text-[var(--success)]'
                : 'bg-[var(--warning)]/14 text-[var(--warning)]',
            )}
          >
            {m.vote === 'approve' ? `✓ ${t('voteApproveBadge')}` : `✕ ${t('voteRejectBadge')}`}
          </span>
        )}
        {m.streaming && <span className="h-1.5 w-1.5 rounded-full bg-[var(--success)] animate-pulse" />}
        {m.usage && (() => {
          const u = formatUsageParts(m.usage);
          return (
            <span
              title={u.tooltip}
              className="ml-auto font-mono text-[10px] tabular-nums text-[var(--muted-foreground)]/80"
            >
              {u.inline}
            </span>
          );
        })()}
        <span className={cn('nm-timestamp font-mono text-[10.5px] text-[var(--muted-foreground)]', !m.usage && 'ml-auto')}>
          {time}
        </span>
      </div>

      {/* Borderless compact tool execution log */}
      <ActivityLog activities={m.activities} onOpenFile={onOpenFile} />

      {/* Response body */}
      <div className="text-[var(--foreground)]">
        {m.content ? (
          <Markdown content={m.content} cwd={cwd} />
        ) : m.streaming ? (
          !m.activities?.length ? (
            <span className="text-[12.5px] text-[var(--muted-foreground)]">{t('thinking')}</span>
          ) : null
        ) : !m.activities?.length ? (
          <span className="text-[12px] text-[var(--muted-foreground)]">{t('noOutputReturned')}</span>
        ) : null}
        {m.streaming && m.content && <span className="vb-caret" />}
      </div>
    </div>
  );
});

export function NodeThreadView({
  canvas,
  node,
  providers,
  inspectorOpen,
  onToggleInspector,
  onOpenBrowser,
  onOpenFile,
  onCanvas,
  onBack,
}: Props) {
  const { t } = useI18n();
  const { settings } = useSettings();
  const toast = useToast();
  const cid = canvas.id;

  const providerMap = useMemo<ProviderMap>(() => new Map(providers.map((p) => [p.id, p])), [providers]);
  const availableProviders = useMemo(() => providers.filter((p) => p.available), [providers]);

  const blank = isBlankNode(node);
  const council = !blank && isCouncilNode(node);
  const running = node.status === 'running';
  const busy = running || node.status === 'waiting';
  const hasMessages = node.messages.length > 0;
  const now = useNow(running);
  const elapsed = formatElapsed(node.startedAt, running ? undefined : node.finishedAt, now);

  const upstreamNodes = useMemo(() => {
    const parentIds = new Set(canvas.edges.filter((e) => e.target === node.id).map((e) => e.source));
    return canvas.nodes.filter((n) => parentIds.has(n.id));
  }, [canvas.edges, canvas.nodes, node.id]);
  const upstreamPending = upstreamNodes.some((n) => n.status === 'running' || n.status === 'waiting');
  const upstreamAllDone = upstreamNodes.length > 0 && upstreamNodes.every((n) => n.status === 'done');
  const upstreamNames = upstreamNodes.map((n) => n.title || t('untitledNode')).join(' + ');

  const downstreamNodes = useMemo(() => {
    const childIds = new Set(canvas.edges.filter((e) => e.source === node.id).map((e) => e.target));
    return canvas.nodes.filter((n) => childIds.has(n.id));
  }, [canvas.edges, canvas.nodes, node.id]);
  const downstreamNames = downstreamNodes.map((n) => n.title || t('untitledNode')).join('、');
  const [approving, setApproving] = useState(false);
  const [reworking, setReworking] = useState(false);
  const [reworkMenuOpen, setReworkMenuOpen] = useState(false);
  const reworkMenuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!reworkMenuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (reworkMenuRef.current && !reworkMenuRef.current.contains(e.target as Node)) setReworkMenuOpen(false);
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [reworkMenuOpen]);

  const [title, setTitle] = useState(node.title);
  const titleFocused = useRef(false);
  useEffect(() => {
    if (!titleFocused.current) setTitle(node.title);
  }, [node.title, node.id]);

  const [text, setText] = useState(() => composerDrafts.get(node.id) ?? (node.messages.length === 0 ? node.prompt : ''));
  const [attachments, setAttachments] = useState<MessageAttachment[]>(
    () => composerAttachmentDrafts.get(node.id) ?? (node.messages.length === 0 ? (node.promptAttachments ?? []) : []),
  );
  const [uploadingCount, setUploadingCount] = useState(0);
  const [dragActive, setDragActive] = useState(false);
  const dragDepthRef = useRef(0);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [lightboxImage, setLightboxImage] = useState<{ url: string; name: string } | null>(null);
  const [targetMemberId, setTargetMemberId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [showUpstreamPreview, setShowUpstreamPreview] = useState(false);
  const [mentionQuery, setMentionQuery] = useState<{ start: number; end: number; query: string } | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);

  const mentionCandidates = useMemo(() => {
    if (!mentionQuery) return [] as Array<{ node: CanvasNodeData; group: 'downstream' | 'other' }>;
    const q = mentionQuery.query.trim().toLowerCase();
    const downstreamSet = new Set(downstreamNodes.map((n) => n.id));
    const ordered: Array<{ node: CanvasNodeData; group: 'downstream' | 'other' }> = [
      ...downstreamNodes
        .slice()
        .sort((a, b) => a.position.y - b.position.y || a.position.x - b.position.x)
        .map((n) => ({ node: n, group: 'downstream' as const })),
      ...canvas.nodes
        .filter((n) => n.id !== node.id && !downstreamSet.has(n.id))
        .sort((a, b) => a.position.x - b.position.x || a.position.y - b.position.y)
        .map((n) => ({ node: n, group: 'other' as const })),
    ];
    if (!q) return ordered;
    return ordered.filter(({ node: cand }) => {
      const titleLow = (cand.title || '').toLowerCase();
      const modelsLow = cand.members.map((m) => `${m.label} ${m.model}`).join(' ').toLowerCase();
      return titleLow.includes(q) || modelsLow.includes(q);
    });
  }, [mentionQuery, downstreamNodes, canvas.nodes, node.id]);

  const syncMentionFromInput = (value: string, caretPos: number | null) => {
    if (caretPos === null || canvas.nodes.length <= 1) {
      setMentionQuery(null);
      return;
    }
    const before = value.slice(0, caretPos);
    // Allow @ (and full-width ＠) after start-of-text, whitespace, punctuation, or CJK characters;
    // block only ASCII email-like prefixes (e.g. user@example.com).
    const match = before.match(/(?:^|[^A-Za-z0-9._])([@＠])([^\s@＠]*)$/);
    if (match) {
      const query = match[2] ?? '';
      const atPos = caretPos - query.length - 1;
      setMentionQuery({ start: atPos, end: caretPos, query });
      setMentionIndex(0);
    } else {
      setMentionQuery(null);
    }
  };

  const triggerMentionPicker = () => {
    const el = composerRef.current;
    if (!el || canvas.nodes.length <= 1) return;
    const start = el.selectionStart ?? text.length;
    const end = el.selectionEnd ?? text.length;
    const prevChar = start > 0 ? text[start - 1] : '';
    const needSpace = Boolean(prevChar && /[A-Za-z0-9._]/.test(prevChar));
    const inserted = needSpace ? ' @' : '@';
    const nextText = `${text.slice(0, start)}${inserted}${text.slice(end)}`;
    const nextCaret = start + inserted.length;
    setText(nextText);
    syncMentionFromInput(nextText, nextCaret);
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(nextCaret, nextCaret);
    });
  };

  const insertMention = (target: CanvasNodeData) => {
    if (!mentionQuery) return;
    const label = (target.title || t('untitledNode')).trim();
    const insertion = `@${label} `;
    const nextText = `${text.slice(0, mentionQuery.start)}${insertion}${text.slice(mentionQuery.end)}`;
    const nextCaret = mentionQuery.start + insertion.length;
    setText(nextText);
    setMentionQuery(null);
    requestAnimationFrame(() => {
      const el = composerRef.current;
      if (!el) return;
      el.focus();
      el.setSelectionRange(nextCaret, nextCaret);
    });
  };

  const upstreamPayloadText = useMemo(() => {
    return upstreamNodes.map((u) => {
      const delegated = u.delegatedTasks?.[node.id]?.trim();
      let out = delegated || u.lastOutput?.trim() || '';
      if (!out) {
        for (let i = u.messages.length - 1; i >= 0; i -= 1) {
          const msg = u.messages[i];
          if (msg.role === 'assistant' && msg.content.trim()) {
            out = msg.content.trim();
            break;
          }
        }
      }
      return { node: u, out, delegated: Boolean(delegated) };
    });
  }, [upstreamNodes, node.id]);
  const upstreamHasAnyOutput = upstreamPayloadText.some((x) => x.out.length > 0);
  const hasIncomingDelegation = upstreamPayloadText.some((x) => x.delegated);

  useEffect(() => {
    setText(composerDrafts.get(node.id) ?? (node.messages.length === 0 ? node.prompt : ''));
    setAttachments(composerAttachmentDrafts.get(node.id) ?? (node.messages.length === 0 ? (node.promptAttachments ?? []) : []));
    setTargetMemberId(null);
  }, [node.id]);

  useEffect(() => {
    composerDrafts.set(node.id, text);
  }, [node.id, text]);

  useEffect(() => {
    if (attachments.length > 0) composerAttachmentDrafts.set(node.id, attachments);
    else composerAttachmentDrafts.delete(node.id);
  }, [node.id, attachments]);

  useEffect(() => {
    if (targetMemberId && !node.members.some((m) => m.id === targetMemberId)) setTargetMemberId(null);
  }, [node.members, targetMemberId]);

  // Esc closes lightbox first, then blurs inputs, then returns to canvas
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      if (lightboxImage) {
        setLightboxImage(null);
        return;
      }
      const active = document.activeElement as HTMLElement | null;
      if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.isContentEditable)) {
        active.blur();
        return;
      }
      onBack();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onBack, lightboxImage]);

  // Auto-scroll feed
  const feedRef = useRef<HTMLDivElement>(null);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const stickRef = useRef(true);
  const lastMsg = node.messages[node.messages.length - 1];
  const lastContentLen = lastMsg?.content.length ?? 0;
  const lastActivitiesCount = lastMsg?.activities?.length ?? 0;
  useLayoutEffect(() => {
    const el = feedRef.current;
    if (!el || !stickRef.current || !settings.autoScrollOnStream) return;
    el.scrollTop = el.scrollHeight;
  }, [node.messages.length, lastContentLen, lastActivitiesCount, settings.autoScrollOnStream]);

  useEffect(() => {
    if (settings.autoFocusComposer) {
      composerRef.current?.focus();
    }
  }, [node.id, settings.autoFocusComposer]);

  const fail = useCallback((err: unknown) => toast.push('error', t('requestFailed'), errorText(err, t)), [toast, t]);

  const patch = useCallback(
    async (body: UpdateNodeRequest) => {
      try {
        const r = await api.updateNode(cid, node.id, body);
        onCanvas(r.canvas);
        return r.node;
      } catch (err) {
        fail(err);
        return null;
      }
    },
    [cid, node.id, onCanvas, fail],
  );

  const untitledStr = t('untitledNode');
  const blankStr = t('blankNodeTitle');

  const commitTitle = () => {
    const v = title.trim();
    if (v && v !== node.title) void patch({ title: v });
    else setTitle(node.title);
  };

  const commitMembers = async (nextRaw: AgentMember[]) => {
    const next = relabel(nextRaw, providerMap);
    const kind = kindForMembers(next);
    const body: UpdateNodeRequest = { members: next, kind };
    // When upgrading an unstarted node into a multi-model council, sync current global defaults
    if (node.members.length <= 1 && next.length > 1 && node.messages.length === 0) {
      body.councilMode = settings.defaultCouncilMode;
      body.councilRounds = settings.defaultCouncilRounds;
    }
    const prevAutoTitle =
      node.members.length === 1
        ? node.members[0].label
        : node.members.length > 1
        ? node.members.map((m) => providerName(m.provider, providerMap)).join(' + ')
        : '';
    const prevProviderName = node.members.length === 1 ? providerName(node.members[0].provider, providerMap) : '';
    const wasAutoTitle =
      isDefaultTitle(node.title, untitledStr, blankStr) ||
      (prevAutoTitle && node.title === prevAutoTitle) ||
      (prevProviderName && node.title === prevProviderName);
    if (wasAutoTitle && next.length > 0) {
      body.title =
        next.length === 1 ? next[0].label : next.map((m) => providerName(m.provider, providerMap)).join(' + ');
    }
    await patch(body);
  };

  const updateMember = (index: number, nextPick: { provider: ProviderId; model: string; effort?: string }) => {
    const list = [...node.members];
    if (index >= list.length) {
      list.push({
        id: newMemberId(),
        provider: nextPick.provider,
        model: nextPick.model,
        effort: nextPick.effort,
        label: nextPick.model,
      });
    } else {
      const prev = list[index];
      list[index] = {
        ...prev,
        provider: nextPick.provider,
        model: nextPick.model,
        effort: nextPick.effort,
        sessionId: prev.provider === nextPick.provider && prev.model === nextPick.model ? prev.sessionId : undefined,
      };
    }
    void commitMembers(list);
  };

  const appendCouncilMember = (pick: { provider: ProviderId; model: string; effort?: string }) => {
    const prov = providerMap.get(pick.provider);
    const next: AgentMember[] = [
      ...node.members,
      {
        id: newMemberId(),
        provider: pick.provider,
        model: pick.model,
        effort: pick.effort,
        label: prov?.displayName ?? pick.model,
      },
    ];
    void commitMembers(next);
  };

  const suggestedAddRail = useMemo<ProviderId | undefined>(() => {
    const used = new Set(node.members.map((m) => m.provider));
    return (
      availableProviders.find((p) => !used.has(p.id))?.id ??
      availableProviders[0]?.id ??
      providers.find((p) => p.id === PROVIDER_ORDER[0])?.id
    );
  }, [node.members, availableProviders, providers]);

  const removeMember = (id: string) => {
    void commitMembers(node.members.filter((m) => m.id !== id));
  };

  // Press-and-hold (or drag) reordering of council speaking order with FLIP spring animation + cursor-tracking ghost
  const [draggingMemberId, setDraggingMemberId] = useState<string | null>(null);
  const [dragOrder, setDragOrder] = useState<string[] | null>(null);
  const [floatingInit, setFloatingInit] = useState<{ x: number; y: number; width: number; height: number } | null>(null);
  const memberChipRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const prevChipRectsRef = useRef<Map<string, DOMRect>>(new Map());
  const floatingChipRef = useRef<HTMLDivElement | null>(null);
  const floatingPosRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const dragOrderRef = useRef<string[] | null>(null);
  dragOrderRef.current = dragOrder;
  const membersRef = useRef(node.members);
  membersRef.current = node.members;
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const suppressClickUntilRef = useRef(0);
  const dragSessionCleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    return () => {
      dragSessionCleanupRef.current?.();
      dragSessionCleanupRef.current = null;
    };
  }, []);

  const displayedMembers = useMemo(() => {
    if (!dragOrder || dragOrder.length !== node.members.length) return node.members;
    const byId = new Map(node.members.map((m) => [m.id, m]));
    const ordered = dragOrder.map((id) => byId.get(id)).filter((m): m is AgentMember => Boolean(m));
    return ordered.length === node.members.length ? ordered : node.members;
  }, [dragOrder, node.members]);

  // FLIP animation: smoothly glide sibling chips across rows whenever dragOrder shifts
  useLayoutEffect(() => {
    const prevRects = prevChipRectsRef.current;
    if (prevRects.size === 0) return;
    prevChipRectsRef.current = new Map();

    const animatedEls: HTMLDivElement[] = [];
    for (const [id, el] of memberChipRefs.current.entries()) {
      if (id === draggingMemberId) continue;
      const prev = prevRects.get(id);
      if (!prev) continue;
      const next = el.getBoundingClientRect();
      const dx = prev.left - next.left;
      const dy = prev.top - next.top;
      if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5) continue;
      el.style.transition = 'none';
      el.style.transform = `translate3d(${dx}px, ${dy}px, 0)`;
      animatedEls.push(el);
    }

    if (animatedEls.length === 0) return;
    // Force single layout reflow before enabling spring transition
    void animatedEls[0].offsetWidth;
    for (const el of animatedEls) {
      el.style.transition = 'transform 240ms cubic-bezier(0.22, 1, 0.36, 1)';
      el.style.transform = 'translate3d(0, 0, 0)';
    }
  }, [dragOrder, draggingMemberId]);

  const startMemberPointerDown = (memberId: string, e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || node.members.length <= 1) return;
    if ((e.target as HTMLElement | null)?.closest('[data-remove-member]')) return;

    dragSessionCleanupRef.current?.();

    const startX = e.clientX;
    const startY = e.clientY;
    let lastClientX = startX;
    let lastClientY = startY;
    let grabOffsetX = 0;
    let grabOffsetY = 0;
    let active = false;
    let lastSwappedId: string | null = null;
    let lastSwapAt = 0;

    const snapshotRects = () => {
      const map = new Map<string, DOMRect>();
      for (const [id, el] of memberChipRefs.current.entries()) {
        map.set(id, el.getBoundingClientRect());
      }
      prevChipRectsRef.current = map;
    };

    const activateDrag = (cx: number, cy: number) => {
      if (active) return;
      active = true;
      const chipEl = memberChipRefs.current.get(memberId);
      const rect = chipEl?.getBoundingClientRect();
      if (rect) {
        grabOffsetX = cx - rect.left;
        grabOffsetY = cy - rect.top;
        const initX = cx - grabOffsetX;
        const initY = cy - grabOffsetY;
        floatingPosRef.current = { x: initX, y: initY };
        setFloatingInit({ x: initX, y: initY, width: rect.width, height: rect.height });
      }
      const initialIds = membersRef.current.map((m) => m.id);
      dragOrderRef.current = initialIds;
      setDraggingMemberId(memberId);
      setDragOrder(initialIds);
      document.body.style.userSelect = 'none';
      document.body.style.cursor = 'grabbing';
    };

    const holdTimer = window.setTimeout(() => activateDrag(lastClientX, lastClientY), 200);

    const onMove = (ev: PointerEvent) => {
      lastClientX = ev.clientX;
      lastClientY = ev.clientY;
      if (!active) {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) >= 8) {
          window.clearTimeout(holdTimer);
          activateDrag(ev.clientX, ev.clientY);
        } else {
          return;
        }
      }

      // 60/120fps direct-DOM cursor tracking for the lifted chip
      const fx = ev.clientX - grabOffsetX;
      const fy = ev.clientY - grabOffsetY;
      floatingPosRef.current = { x: fx, y: fy };
      if (floatingChipRef.current) {
        floatingChipRef.current.style.transform = `translate3d(${fx}px, ${fy}px, 0) scale(1.04)`;
      }

      const currentOrder = dragOrderRef.current;
      if (!currentOrder) return;

      const x = ev.clientX;
      const y = ev.clientY;
      for (const id of currentOrder) {
        if (id === memberId) continue;
        const el = memberChipRefs.current.get(id);
        if (!el) continue;
        const rect = el.getBoundingClientRect();
        if (x >= rect.left && x <= rect.right && y >= rect.top - 4 && y <= rect.bottom + 4) {
          const nowTs = Date.now();
          if (id === lastSwappedId && nowTs - lastSwapAt < 160) break;
          const fromIdx = currentOrder.indexOf(memberId);
          const toIdx = currentOrder.indexOf(id);
          if (fromIdx !== -1 && toIdx !== -1 && fromIdx !== toIdx) {
            snapshotRects();
            const nextOrder = [...currentOrder];
            nextOrder.splice(fromIdx, 1);
            nextOrder.splice(toIdx, 0, memberId);
            dragOrderRef.current = nextOrder;
            setDragOrder(nextOrder);
            lastSwappedId = id;
            lastSwapAt = nowTs;
          }
          break;
        }
      }
    };

    const cleanup = () => {
      window.clearTimeout(holdTimer);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      document.body.style.userSelect = '';
      document.body.style.cursor = '';
      dragSessionCleanupRef.current = null;
      // Clear residual inline FLIP transforms on all chips
      for (const el of memberChipRefs.current.values()) {
        el.style.transition = '';
        el.style.transform = '';
      }
    };

    const onUp = () => {
      const wasActive = active;
      const finalOrder = dragOrderRef.current;
      cleanup();
      if (!wasActive) return;

      suppressClickUntilRef.current = Date.now() + 260;
      setDraggingMemberId(null);
      setDragOrder(null);
      setFloatingInit(null);
      dragOrderRef.current = null;

      if (!finalOrder) return;
      const currentMembers = membersRef.current;
      const prevIds = currentMembers.map((m) => m.id);
      const changed =
        finalOrder.length === prevIds.length && finalOrder.some((id, idx) => id !== prevIds[idx]);
      if (!changed) return;

      const byId = new Map(currentMembers.map((m) => [m.id, m]));
      const reordered = finalOrder.map((id) => byId.get(id)).filter((m): m is AgentMember => Boolean(m));
      if (reordered.length !== currentMembers.length) return;

      void patch({ members: reordered }).then((ok) => {
        if (!ok) return;
        toast.push(
          busyRef.current ? 'info' : 'success',
          busyRef.current ? t('memberOrderSavedNextTurn') : t('memberOrderSaved'),
        );
      });
    };

    const onCancel = () => {
      cleanup();
      setDraggingMemberId(null);
      setDragOrder(null);
      setFloatingInit(null);
      dragOrderRef.current = null;
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    dragSessionCleanupRef.current = cleanup;
  };

  const activeNodeIdRef = useRef(node.id);
  activeNodeIdRef.current = node.id;
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
  const inFlightUploadsRef = useRef(0);

  const uploadFiles = useCallback(
    async (incoming: FileList | File[]) => {
      const files = Array.from(incoming);
      if (files.length === 0) return;
      const targetNodeId = activeNodeIdRef.current;

      const currentCount = attachmentsRef.current.length + inFlightUploadsRef.current;
      const availableSlots = Math.max(0, MAX_UPLOAD_COUNT - currentCount);
      if (availableSlots <= 0) {
        toast.push('error', t('attachmentTooMany', { max: MAX_UPLOAD_COUNT }));
        return;
      }
      if (files.length > availableSlots) {
        toast.push('error', t('attachmentTooMany', { max: MAX_UPLOAD_COUNT }));
      }
      const batch = files.slice(0, availableSlots);
      const valid: File[] = [];
      for (const file of batch) {
        if (file.size > MAX_UPLOAD_BYTES) {
          toast.push('error', t('attachmentTooLarge', { name: file.name || 'file' }));
          continue;
        }
        valid.push(file);
      }
      if (valid.length === 0) return;

      inFlightUploadsRef.current += valid.length;
      setUploadingCount((c) => c + valid.length);
      try {
        const settled = await Promise.allSettled(
          valid.map(async (file) => {
            const dataBase64 = await fileToBase64(file);
            const fallbackName = file.type.startsWith('image/')
              ? `pasted-${Date.now()}.${file.type.split('/')[1]?.replace('jpeg', 'jpg') || 'png'}`
              : `file-${Date.now()}`;
            const res = await api.uploadAttachment(cid, {
              name: file.name || fallbackName,
              mimeType: file.type || undefined,
              dataBase64,
            });
            return res.attachment;
          }),
        );
        const uploaded: MessageAttachment[] = [];
        let firstError: unknown;
        for (const item of settled) {
          if (item.status === 'fulfilled') uploaded.push(item.value);
          else if (!firstError) firstError = item.reason;
        }
        if (firstError) fail(firstError);
        if (uploaded.length > 0) {
          if (activeNodeIdRef.current === targetNodeId) {
            setAttachments((prev) => [...prev, ...uploaded].slice(0, MAX_UPLOAD_COUNT));
          } else {
            const prior = composerAttachmentDrafts.get(targetNodeId) ?? [];
            composerAttachmentDrafts.set(targetNodeId, [...prior, ...uploaded].slice(0, MAX_UPLOAD_COUNT));
          }
        }
      } finally {
        inFlightUploadsRef.current = Math.max(0, inFlightUploadsRef.current - valid.length);
        setUploadingCount((c) => Math.max(0, c - valid.length));
      }
    },
    [cid, fail, t, toast],
  );

  const onFileInputChange = (e: ReactChangeEvent<HTMLInputElement>) => {
    if (e.target.files?.length) {
      void uploadFiles(e.target.files);
    }
    e.target.value = '';
  };

  const onComposerPaste = (e: ReactClipboardEvent<HTMLTextAreaElement>) => {
    const dt = e.clipboardData;
    if (!dt) return;
    const files: File[] = [];
    if (dt.files && dt.files.length > 0) {
      files.push(...Array.from(dt.files));
    } else if (dt.items) {
      for (const item of Array.from(dt.items)) {
        if (item.kind === 'file') {
          const f = item.getAsFile();
          if (f) files.push(f);
        }
      }
    }
    if (files.length === 0) return;
    // If clipboard has files/screenshots and no meaningful plain text, prevent empty/filename paste
    const plain = dt.getData('text/plain');
    if (!plain || !plain.trim()) {
      e.preventDefault();
    }
    void uploadFiles(files);
  };

  const hasDraggedFiles = (e: ReactDragEvent) => Array.from(e.dataTransfer.types ?? []).includes('Files');

  const onThreadDragEnter = (e: ReactDragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(e)) return;
    e.preventDefault();
    dragDepthRef.current += 1;
    setDragActive(true);
  };

  const onThreadDragOver = (e: ReactDragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  };

  const onThreadDragLeave = (e: ReactDragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(e)) return;
    e.preventDefault();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDragActive(false);
  };

  const onThreadDrop = (e: ReactDragEvent<HTMLDivElement>) => {
    if (!hasDraggedFiles(e)) return;
    e.preventDefault();
    dragDepthRef.current = 0;
    setDragActive(false);
    if (e.dataTransfer.files?.length) {
      void uploadFiles(e.dataTransfer.files);
    }
  };

  const removeAttachment = (id: string) => {
    setAttachments((prev) => prev.filter((a) => a.id !== id));
  };

  const openLightbox = useCallback((url: string, name: string) => {
    setLightboxImage({ url, name });
  }, []);

  const savePromptDraftOnly = async () => {
    const clean = text.trim();
    if (!clean && attachments.length === 0) return;
    await patch({
      ...(clean || node.prompt ? { prompt: clean } : {}),
      promptAttachments: attachments,
    });
    toast.push('success', t('saved'));
  };

  const handleSubmit = async (deliveryMode?: ChatDeliveryMode) => {
    const clean = text.trim();
    const pendingAttachments = attachments;
    const hasContent = Boolean(clean || pendingAttachments.length > 0);
    if (uploadingCount > 0) return;

    if (busy) {
      if (!hasContent || submitting) return;
      const mode: ChatDeliveryMode = deliveryMode === 'steer' ? 'steer' : 'queue';
      setSubmitting(true);
      try {
        setText('');
        setAttachments([]);
        composerDrafts.delete(node.id);
        composerAttachmentDrafts.delete(node.id);
        const res = await api.chat(cid, node.id, {
          message: clean,
          ...(pendingAttachments.length ? { attachments: pendingAttachments } : {}),
          targetMemberId: council && targetMemberId ? targetMemberId : undefined,
          mode,
        });
        if (mode === 'steer') {
          toast.push('info', t('steeredToast'));
        } else if (res.queued) {
          toast.push('info', t('queuedToast'));
        }
      } catch (err) {
        setText(clean);
        setAttachments(pendingAttachments);
        fail(err);
      } finally {
        setSubmitting(false);
      }
      return;
    }

    if ((!hasContent && (!hasIncomingDelegation || hasMessages)) || submitting) return;

    let effectiveMembers = node.members;
    if (effectiveMembers.length === 0) {
      const first = availableProviders[0];
      if (!first) {
        toast.push('error', t('selectModelFirst'));
        return;
      }
      effectiveMembers = relabel(
        [
          {
            id: newMemberId(),
            provider: first.id,
            model: first.defaultModel || first.models[0]?.id || '',
            effort: first.defaultEffort,
            label: first.displayName,
          },
        ],
        providerMap,
      );
    }

    setSubmitting(true);
    try {
      if (!hasMessages) {
        const patchBody: UpdateNodeRequest = {
          ...(clean ? { prompt: clean } : {}),
          promptAttachments: pendingAttachments,
          members: effectiveMembers,
          kind: kindForMembers(effectiveMembers),
        };
        const autoModelTitle =
          node.members.length === 1
            ? node.members[0].label
            : node.members.map((m) => providerName(m.provider, providerMap)).join(' + ');
        const autoProvTitle = node.members.length === 1 ? providerName(node.members[0].provider, providerMap) : '';
        const isAutoNodeTitle =
          isDefaultTitle(node.title, untitledStr, blankStr) ||
          (autoModelTitle && node.title === autoModelTitle) ||
          (autoProvTitle && node.title === autoProvTitle);
        const titleCandidate = clean || pendingAttachments.map((a) => a.name).join(', ');
        if (titleCandidate && settings.autoTitleNodes && isAutoNodeTitle) {
          patchBody.title = titleCandidate.split(/\r?\n/)[0].slice(0, 42);
        }
        const updated = await patch(patchBody);
        if (!updated) return;
        setText('');
        setAttachments([]);
        composerDrafts.delete(node.id);
        composerAttachmentDrafts.delete(node.id);
        await api.runNode(cid, node.id);
        if (upstreamPending) {
          toast.push('info', t('queuedForUpstream'));
        }
      } else {
        setText('');
        setAttachments([]);
        composerDrafts.delete(node.id);
        composerAttachmentDrafts.delete(node.id);
        await api.chat(cid, node.id, {
          message: clean,
          ...(pendingAttachments.length ? { attachments: pendingAttachments } : {}),
          targetMemberId: council && targetMemberId ? targetMemberId : undefined,
        });
      }
    } catch (err) {
      setText(clean);
      setAttachments(pendingAttachments);
      fail(err);
    } finally {
      setSubmitting(false);
    }
  };

  const stopNode = async () => {
    try {
      await api.stopNode(cid, node.id);
    } catch (err) {
      fail(err);
    }
  };

  const handleCancelQueued = async (queuedId: string) => {
    try {
      await api.cancelQueuedMessage(cid, node.id, queuedId);
    } catch (err) {
      fail(err);
    }
  };

  const handleEditQueued = async (item: QueuedNodeMessage) => {
    try {
      await api.cancelQueuedMessage(cid, node.id, item.id);
      setText(item.message);
      if (item.attachments?.length) {
        setAttachments((prev) => {
          const seen = new Set(prev.map((a) => a.path));
          const merged = [...prev];
          for (const a of item.attachments!) {
            if (!seen.has(a.path)) {
              seen.add(a.path);
              merged.push(a);
            }
          }
          return merged.slice(0, MAX_UPLOAD_COUNT);
        });
      }
      if (item.targetMemberId) setTargetMemberId(item.targetMemberId);
      composerRef.current?.focus();
    } catch (err) {
      fail(err);
    }
  };

  const handlePromoteQueued = async (queuedId: string) => {
    try {
      await api.promoteQueuedMessage(cid, node.id, queuedId);
      toast.push('info', t('steeredToast'));
    } catch (err) {
      fail(err);
    }
  };

  const handleCopyErrorDiagnostic = async () => {
    const lastAssistant = [...node.messages].reverse().find((m) => m.role === 'assistant' && m.provider);
    const pid = lastAssistant?.provider ?? node.members[0]?.provider;
    if (!pid) return;
    try {
      const { markdown } = await api.providerDiagnostics(pid);
      const report =
        markdown ||
        `### MutuCode Error Report\n- **Provider**: \`${pid}\`\n- **Error**: ${node.errorMessage ?? 'Unknown error'}`;
      await navigator.clipboard.writeText(report);
      toast.push('success', t('diagnosticCopiedToast'));
    } catch (err) {
      fail(err);
    }
  };

  const handleApproveNext = async () => {
    setApproving(true);
    try {
      const r = await api.approveNode(cid, node.id);
      toast.push('success', t('approvedNextToast', { n: r.startedNodeIds.length }));
    } catch (err) {
      fail(err);
    } finally {
      setApproving(false);
    }
  };

  const handleReworkUpstream = async (customReason?: string, parentId?: string) => {
    const targetParent =
      upstreamNodes.find((u) => u.id === (parentId ?? node.reworkRequest?.targetParentId)) ?? upstreamNodes[0];
    if (!targetParent) return;
    let reason = customReason ?? node.reworkRequest?.reason;
    if (!reason) {
      const input = window.prompt(t('reworkManualPrompt', { parent: targetParent.title || t('untitledNode') }));
      if (!input || !input.trim()) return;
      reason = input.trim();
    }
    setReworking(true);
    try {
      await api.reworkNode(cid, node.id, { parentNodeId: targetParent.id, reason });
      toast.push('info', t('reworkSentToast', { parent: targetParent.title || t('untitledNode') }));
    } catch (err) {
      fail(err);
    } finally {
      setReworking(false);
    }
  };

  const onComposerKeyDown = (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (mentionQuery && mentionCandidates.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setMentionIndex((i) => (i + 1) % mentionCandidates.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setMentionIndex((i) => (i - 1 + mentionCandidates.length) % mentionCandidates.length);
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        insertMention((mentionCandidates[mentionIndex] ?? mentionCandidates[0]).node);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setMentionQuery(null);
        return;
      }
    }
    if (e.key !== 'Enter') return;
    if (busy && e.altKey && !e.shiftKey) {
      e.preventDefault();
      void handleSubmit('steer');
      return;
    }
    const shouldSend =
      settings.sendShortcut === 'ctrl_enter'
        ? e.ctrlKey || e.metaKey
        : !e.shiftKey;
    if (shouldSend) {
      e.preventDefault();
      void handleSubmit(busy ? 'queue' : undefined);
    }
  };

  const workspaceShort =
    (node.cwd || canvas.workspaceDir).replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean).pop() ||
    canvas.workspaceDir;

  const pickerPlacement = hasMessages ? 'up' : 'down';

  const upstreamBanner =
    upstreamNodes.length > 0 && (!hasMessages || node.status === 'waiting' || upstreamPending) ? (
      <div className="mb-2 w-full">
        <button
          type="button"
          onClick={() => upstreamHasAnyOutput && setShowUpstreamPreview((v) => !v)}
          className={cn(
            'flex w-full items-center gap-2 rounded-lg border px-3 py-1.5 text-left text-[11.5px] transition-colors',
            node.status === 'waiting' || upstreamPending
              ? 'border-[var(--warning)]/40 bg-[var(--warning)]/10 text-[var(--warning)]'
              : upstreamHasAnyOutput || upstreamAllDone
              ? 'border-[var(--success)]/35 bg-[var(--success)]/10 text-[var(--success)] hover:bg-[var(--success)]/15'
              : 'border-[var(--border)] bg-[var(--secondary)]/80 text-[var(--muted-foreground)]',
          )}
        >
          <CornerDownRight size={12} className="shrink-0" />
          <span className="min-w-0 flex-1 truncate">
            {node.status === 'waiting'
              ? t('upstreamWaitingHint', { names: upstreamNames })
              : upstreamPending
              ? t('upstreamRunningHint', { names: upstreamNames })
              : hasIncomingDelegation
              ? t('delegatedBannerHint', { names: upstreamNames })
              : upstreamHasAnyOutput || upstreamAllDone
              ? t('upstreamDoneHint', { names: upstreamNames })
              : t('upstreamIdleHint', { names: upstreamNames })}
          </span>
          {upstreamHasAnyOutput && (
            <span className="inline-flex shrink-0 items-center gap-1 font-mono text-[10.5px] opacity-80">
              <span>{upstreamPayloadText.reduce((s, x) => s + x.out.length, 0)}</span>
              {showUpstreamPreview ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
            </span>
          )}
        </button>

        {showUpstreamPreview && upstreamHasAnyOutput && (
          <div className="mt-1.5 max-h-[180px] overflow-auto rounded-lg border border-[var(--border)] bg-[var(--sidebar)] px-3 py-2 font-mono text-[11px] leading-relaxed text-[var(--muted-foreground)]">
            {upstreamPayloadText
              .filter((x) => x.out)
              .map(({ node: u, out }) => (
                <div key={u.id} className="mb-2 last:mb-0">
                  <div className="mb-0.5 font-semibold text-[var(--foreground)]">{u.title || t('untitledNode')}</div>
                  <div className="whitespace-pre-wrap break-words">{out.slice(0, 1200)}</div>
                </div>
              ))}
          </div>
        )}
      </div>
    ) : null;

  const composerElement = (
    <div className="relative w-full rounded-2xl bg-[var(--card)] shadow-[var(--shadow-composer)] transition-shadow duration-150 focus-within:shadow-[0_10px_30px_-8px_rgba(0,0,0,0.28),0_0_0_1px_var(--ring-accent)]">
      {/* @ Downstream Node Mention Autocomplete */}
      {mentionQuery && mentionCandidates.length > 0 && (
        <div
          onMouseDown={(e) => e.preventDefault()}
          className="absolute bottom-full left-3 z-50 mb-1.5 max-h-[240px] w-[320px] max-w-[calc(100%-24px)] overflow-y-auto rounded-xl border border-[var(--border-strong)] bg-[var(--popover)] p-1.5 text-[var(--popover-foreground)] shadow-[var(--shadow-float)]"
        >
          {(['downstream', 'other'] as const).map((grp) => {
            const items = mentionCandidates
              .map((entry, idx) => ({ ...entry, idx }))
              .filter((entry) => entry.group === grp);
            if (items.length === 0) return null;
            return (
              <div key={grp} className="mb-1 last:mb-0">
                <div className="px-2 py-1 text-[10px] font-semibold uppercase tracking-[0.06em] text-[var(--muted-foreground)]">
                  {grp === 'downstream' ? t('mentionDownstreamHeading') : t('mentionOtherNodesHeading')}
                </div>
                {items.map(({ node: cand, idx }) => {
                  const active = idx === mentionIndex;
                  const firstMember = cand.members[0];
                  const modelHint =
                    cand.members.length > 1
                      ? t('membersCount', { n: cand.members.length })
                      : firstMember
                      ? modelLabelFor(firstMember, providerMap)
                      : t('blankNodeTitle');
                  return (
                    <button
                      key={cand.id}
                      type="button"
                      onMouseEnter={() => setMentionIndex(idx)}
                      onClick={() => insertMention(cand)}
                      className={cn(
                        'flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12px] transition-colors',
                        active
                          ? 'bg-[var(--accent)] text-[var(--foreground)]'
                          : 'text-[var(--foreground)]/85 hover:bg-[var(--secondary)]',
                      )}
                    >
                      {grp === 'downstream' && (
                        <CornerDownRight size={11} className="shrink-0 text-[var(--ring-accent)]" />
                      )}
                      {firstMember ? (
                        <ProviderIcon provider={firstMember.provider} size={13} tile={false} />
                      ) : (
                        <Plus size={12} className="shrink-0 text-[var(--muted-foreground)]" />
                      )}
                      <span className="min-w-0 flex-1 truncate font-medium">
                        @{cand.title || t('untitledNode')}
                      </span>
                      <span className="max-w-[110px] shrink-0 truncate font-mono text-[10px] text-[var(--muted-foreground)]">
                        {modelHint}
                      </span>
                    </button>
                  );
                })}
              </div>
            );
          })}
        </div>
      )}

      {/* Council @target bar */}
      {council && hasMessages && (
        <div className="flex flex-wrap items-center gap-1 border-b border-[var(--border)] px-3 py-1.5">
          <AtSign size={11} className="shrink-0 text-[var(--muted-foreground)]" />
          <button
            type="button"
            onClick={() => setTargetMemberId(null)}
            className={cn(
              'inline-flex h-5 items-center rounded px-1.5 text-[11px] font-medium transition-colors',
              targetMemberId === null
                ? 'bg-[var(--primary)] text-[var(--primary-foreground)]'
                : 'text-[var(--muted-foreground)] hover:bg-[var(--secondary)] hover:text-[var(--foreground)]',
            )}
          >
            {t('toAll')}
          </button>
          {node.members.map((m) => (
            <button
              key={m.id}
              type="button"
              onClick={() => setTargetMemberId(m.id)}
              className={cn(
                'inline-flex h-5 items-center gap-1 rounded px-1.5 text-[11px] font-medium transition-colors',
                targetMemberId === m.id
                  ? 'bg-[var(--primary)] text-[var(--primary-foreground)]'
                  : 'text-[var(--muted-foreground)] hover:bg-[var(--secondary)] hover:text-[var(--foreground)]',
              )}
            >
              <ProviderIcon provider={m.provider} size={12} tile={false} />
              <span>{m.label}</span>
            </button>
          ))}
        </div>
      )}

      {/* Attached files & images preview tray inside composer */}
      {(attachments.length > 0 || uploadingCount > 0) && (
        <div className="flex flex-wrap items-center gap-2 border-b border-[var(--border)]/70 px-3 pt-2.5 pb-2">
          <AttachmentStrip
            attachments={attachments}
            compact
            onRemove={removeAttachment}
            onPreviewImage={openLightbox}
          />
          {uploadingCount > 0 && (
            <div className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-dashed border-[var(--border-strong)] px-2 text-[11px] text-[var(--muted-foreground)]">
              <Loader2 size={12} className="animate-spin" />
              <span>{t('uploadingFiles')}</span>
            </div>
          )}
        </div>
      )}

      <input
        ref={fileInputRef}
        type="file"
        multiple
        onChange={onFileInputChange}
        className="hidden"
      />

      <textarea
        ref={composerRef}
        value={text}
        rows={hasMessages ? 2 : 3}
        disabled={submitting}
        placeholder={
          busy
            ? t('composerRunningPlaceholder')
            : !hasMessages
            ? downstreamNodes.length > 0
              ? t('promptPlaceholderWithDownstream')
              : t('promptPlaceholder')
            : council
            ? t('composerCouncilPlaceholder')
            : t('composerPlaceholder')
        }
        onChange={(e) => {
          const next = e.target.value;
          setText(next);
          syncMentionFromInput(next, e.target.selectionStart);
        }}
        onCompositionEnd={(e) => {
          syncMentionFromInput(e.currentTarget.value, e.currentTarget.selectionStart);
        }}
        onPaste={onComposerPaste}
        onClick={(e) => syncMentionFromInput(e.currentTarget.value, e.currentTarget.selectionStart)}
        onKeyUp={(e) => {
          if (['ArrowDown', 'ArrowUp', 'Enter', 'Tab', 'Escape'].includes(e.key)) return;
          syncMentionFromInput(e.currentTarget.value, e.currentTarget.selectionStart);
        }}
        onBlur={() => {
          setTimeout(() => setMentionQuery(null), 120);
        }}
        onKeyDown={onComposerKeyDown}
        className="block max-h-[200px] w-full resize-none bg-transparent px-3.5 pt-3 pb-1.5 text-[13px] leading-relaxed text-[var(--foreground)] placeholder:text-[var(--muted-foreground)] outline-none"
      />

      {/* Unified bottom control bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 px-2.5 pb-2.5 pt-1">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          {node.members.length === 0 ? (
            <ModelPickerPopover
              providers={providers}
              selectedProvider={null}
              selectedModel=""
              disabled={busy}
              placement={pickerPlacement}
              placeholder={t('selectModelFirst')}
              onChange={(pick) => updateMember(0, pick)}
            />
          ) : (
            displayedMembers.map((m, idx) => {
              const isDraggingThis = draggingMemberId === m.id;
              const isAnyDragging = draggingMemberId !== null;
              const canReorder = displayedMembers.length > 1;
              return (
                <div
                  key={m.id}
                  data-member-chip-id={m.id}
                  ref={(el) => {
                    if (el) memberChipRefs.current.set(m.id, el);
                    else memberChipRefs.current.delete(m.id);
                  }}
                  title={canReorder ? t('dragToReorderMembersTip') : undefined}
                  onPointerDown={(e) => startMemberPointerDown(m.id, e)}
                  onClickCapture={(e) => {
                    if (Date.now() < suppressClickUntilRef.current) {
                      e.preventDefault();
                      e.stopPropagation();
                    }
                  }}
                  className={cn(
                    'relative inline-flex items-center rounded-md',
                    canReorder && !isDraggingThis && 'cursor-grab',
                    isDraggingThis &&
                      'rounded-md border border-dashed border-[var(--ring-accent)]/60 bg-[var(--ring-accent)]/[0.06]',
                  )}
                >
                  {isAnyDragging && !isDraggingThis && (
                    <span className="pointer-events-none absolute -left-1.5 -top-1.5 z-30 inline-flex h-4 min-w-[16px] items-center justify-center rounded-full bg-[var(--foreground)] px-1 font-mono text-[9.5px] font-bold text-[var(--background)] shadow-xs">
                      {idx + 1}
                    </span>
                  )}
                  <div className={cn(busy && canReorder && '[&_*]:pointer-events-none', isDraggingThis && 'invisible')}>
                    <ModelPickerPopover
                      providers={providers}
                      selectedProvider={m.provider}
                      selectedModel={m.model}
                      selectedEffort={m.effort}
                      disabled={busy}
                      placement={pickerPlacement}
                      onRemove={displayedMembers.length > 1 ? () => removeMember(m.id) : undefined}
                      onChange={(pick) => {
                        const realIdx = node.members.findIndex((item) => item.id === m.id);
                        if (realIdx >= 0) updateMember(realIdx, pick);
                      }}
                    />
                  </div>
                </div>
              );
            })
          )}

          {/* Floating cursor-tracking ghost chip while reordering */}
          {draggingMemberId && floatingInit && (() => {
            const activeIdx = displayedMembers.findIndex((item) => item.id === draggingMemberId);
            const activeMember = activeIdx >= 0 ? displayedMembers[activeIdx] : undefined;
            if (!activeMember) return null;
            return (
              <div
                ref={floatingChipRef}
                style={{
                  position: 'fixed',
                  left: 0,
                  top: 0,
                  width: floatingInit.width,
                  height: floatingInit.height,
                  transform: `translate3d(${floatingPosRef.current.x}px, ${floatingPosRef.current.y}px, 0) scale(1.04)`,
                  willChange: 'transform',
                }}
                className="pointer-events-none fixed z-[80] flex items-center gap-1.5 rounded-md border border-[var(--ring-accent)] bg-[var(--card)] px-2 text-[11.5px] font-medium text-[var(--foreground)] shadow-[0_12px_28px_-6px_rgba(0,0,0,0.32)] ring-2 ring-[var(--ring-accent)]/35"
              >
                <span className="inline-flex h-4 min-w-[16px] shrink-0 items-center justify-center rounded-full bg-[var(--ring-accent)] px-1 font-mono text-[9.5px] font-bold text-white">
                  {activeIdx + 1}
                </span>
                <ProviderIcon provider={activeMember.provider} size={13} tile={false} />
                <span className="truncate">{modelLabelFor(activeMember, providerMap)}</span>
              </div>
            );
          })()}

          {node.members.length >= 1 && (
            <ModelPickerPopover
              mode="add"
              providers={providers}
              selectedProvider={null}
              selectedModel=""
              defaultRail={suggestedAddRail}
              disabled={busy || availableProviders.length === 0}
              placement={pickerPlacement}
              onChange={appendCouncilMember}
              trigger={
                <button
                  type="button"
                  disabled={busy || availableProviders.length === 0}
                  title={t('addModel')}
                  className="inline-flex h-7 items-center gap-1 rounded-md border border-dashed border-[var(--border-strong)] px-2 text-[11.5px] font-medium text-[var(--muted-foreground)] transition-colors hover:border-[var(--foreground)]/35 hover:bg-[var(--foreground)]/[0.05] hover:text-[var(--foreground)] disabled:opacity-45"
                >
                  <Plus size={11} />
                  <span>{t('groupChat')}</span>
                </button>
              }
            />
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {canvas.nodes.length > 1 && (
            <button
              type="button"
              disabled={submitting}
              onMouseDown={(e) => e.preventDefault()}
              onClick={triggerMentionPicker}
              title={t('mentionDownstreamHeading')}
              aria-label={t('mentionDownstreamHeading')}
              className={cn(
                'grid h-7 w-7 place-items-center rounded-md border border-transparent text-[var(--muted-foreground)] transition-colors hover:bg-[var(--foreground)]/[0.06] hover:text-[var(--foreground)] disabled:opacity-40',
                mentionQuery && 'border-[var(--border)] bg-[var(--secondary)] text-[var(--foreground)]',
              )}
            >
              <AtSign size={13} />
            </button>
          )}

          <button
            type="button"
            disabled={submitting || uploadingCount > 0}
            onClick={() => fileInputRef.current?.click()}
            title={t('attachFilesBtn')}
            aria-label={t('attachFilesBtn')}
            className={cn(
              'grid h-7 w-7 place-items-center rounded-md border border-transparent text-[var(--muted-foreground)] transition-colors hover:bg-[var(--foreground)]/[0.06] hover:text-[var(--foreground)] disabled:opacity-40',
              attachments.length > 0 && 'border-[var(--border)] bg-[var(--secondary)] text-[var(--foreground)]',
            )}
          >
            {uploadingCount > 0 ? <Loader2 size={13} className="animate-spin" /> : <Paperclip size={13} />}
          </button>

          <PermissionPicker
            value={node.permissionMode ?? 'workspace'}
            disabled={busy}
            placement={pickerPlacement}
            onChange={(permissionMode) => void patch({ permissionMode })}
          />

          {!hasMessages && (text.trim() || attachments.length > 0) && (text.trim() !== node.prompt || attachments.length !== (node.promptAttachments?.length ?? 0)) && (
            <button
              type="button"
              onClick={() => void savePromptDraftOnly()}
              title={t('saveDraft')}
              className="grid h-7 w-7 place-items-center rounded-md border border-[var(--border)] bg-[var(--secondary)] text-[var(--muted-foreground)] transition-colors hover:border-[var(--border-strong)] hover:text-[var(--foreground)]"
            >
              <Bookmark size={12} />
            </button>
          )}

          {busy ? (
            <div className="flex items-center gap-1.5">
              {(text.trim() || attachments.length > 0) && (
                <>
                  <button
                    type="button"
                    disabled={submitting || uploadingCount > 0}
                    onClick={() => void handleSubmit('queue')}
                    title={t('queueSendTip')}
                    className="inline-flex h-7 items-center gap-1 rounded-md border border-[var(--border-strong)] bg-[var(--secondary)] px-2 text-[11.5px] font-medium text-[var(--foreground)] transition-colors hover:bg-[var(--foreground)]/[0.08] disabled:opacity-45"
                  >
                    <ListPlus size={12} />
                    <span>{t('queueSendBtn')}</span>
                  </button>
                  <button
                    type="button"
                    disabled={submitting || uploadingCount > 0}
                    onClick={() => void handleSubmit('steer')}
                    title={t('steerNowTip')}
                    className="inline-flex h-7 items-center gap-1 rounded-md bg-[var(--primary)] px-2 text-[11.5px] font-medium text-[var(--primary-foreground)] transition-opacity hover:opacity-90 disabled:opacity-45"
                  >
                    <Zap size={11.5} />
                    <span>{t('steerNowBtn')}</span>
                  </button>
                </>
              )}
              <button
                type="button"
                onClick={() => void stopNode()}
                title={t('stop')}
                className="grid h-7 w-7 place-items-center rounded-md bg-[var(--destructive)] text-white transition-opacity hover:opacity-90"
              >
                <Square size={10} fill="currentColor" />
              </button>
            </div>
          ) : (
            <button
              type="button"
              disabled={(!text.trim() && attachments.length === 0 && (!hasIncomingDelegation || hasMessages)) || submitting || uploadingCount > 0}
              onClick={() => void handleSubmit()}
              title={hasIncomingDelegation && !text.trim() && attachments.length === 0 ? t('runDelegated') : t('send')}
              className="grid h-7 w-7 place-items-center rounded-md bg-[var(--primary)] text-[var(--primary-foreground)] transition-opacity hover:opacity-90 disabled:opacity-25"
            >
              <ArrowUp size={14} strokeWidth={2.2} />
            </button>
          )}
        </div>
      </div>
    </div>
  );

  return (
    <div
      onDragEnter={onThreadDragEnter}
      onDragOver={onThreadDragOver}
      onDragLeave={onThreadDragLeave}
      onDrop={onThreadDrop}
      className="relative flex h-full min-h-0 flex-col bg-[var(--background)]"
    >
      {dragActive && (
        <div className="pointer-events-none absolute inset-2 z-50 flex flex-col items-center justify-center gap-2 rounded-2xl border-2 border-dashed border-[var(--ring-accent)] bg-[var(--background)]/85 backdrop-blur-[2px]">
          <Paperclip size={24} className="text-[var(--ring-accent)]" />
          <span className="text-[13px] font-medium text-[var(--foreground)]">{t('dropFilesHint')}</span>
        </div>
      )}
      {/* Unified 40px Workbench Header */}
      <header className="flex h-10 shrink-0 items-center justify-between gap-2 border-b border-[var(--border)] px-3">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <button
            type="button"
            onClick={onBack}
            className="inline-flex h-6 shrink-0 items-center gap-1 rounded px-1.5 text-[12px] text-[var(--muted-foreground)] transition-colors hover:bg-[var(--secondary)] hover:text-[var(--foreground)]"
          >
            <ArrowLeft size={13} />
            <span>{t('backToCanvas')}</span>
          </button>

          <span className="h-3.5 w-px shrink-0 bg-[var(--border)]" />

          {council ? (
            <ProviderStack members={node.members} size={18} />
          ) : node.members[0] ? (
            <ProviderIcon provider={node.members[0].provider} size={15} tile={false} />
          ) : null}

          <input
            value={isDefaultTitle(title, untitledStr, blankStr) && !titleFocused.current ? '' : title}
            placeholder={t('untitledNode')}
            onFocus={() => (titleFocused.current = true)}
            onBlur={() => {
              titleFocused.current = false;
              commitTitle();
            }}
            onChange={(e) => setTitle(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
              if (e.key === 'Escape') {
                setTitle(node.title);
                (e.target as HTMLInputElement).blur();
              }
            }}
            className="min-w-0 flex-1 truncate rounded bg-transparent px-1.5 py-0.5 text-[12.5px] font-medium text-[var(--foreground)] placeholder:font-normal placeholder:text-[var(--muted-foreground)] hover:bg-[var(--secondary)]/60 focus:bg-[var(--secondary)] outline-none"
          />
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {council && (
            <div className="inline-flex h-6 items-center gap-0.5 rounded-md border border-[var(--border)] bg-[var(--secondary)]/60 px-1 text-[11px]">
              <Users size={11} className="mx-1 text-[var(--muted-foreground)]" />
              <button
                type="button"
                disabled={busy}
                onClick={() => void patch({ councilMode: 'debate' as CouncilMode })}
                className={cn(
                  'rounded px-1.5 py-0.5 font-medium transition-colors',
                  node.councilMode !== 'relay'
                    ? 'bg-[var(--background)] text-[var(--foreground)]'
                    : 'text-[var(--muted-foreground)] hover:text-[var(--foreground)]',
                )}
              >
                {t('modeDebateShort')}
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => void patch({ councilMode: 'relay' as CouncilMode })}
                className={cn(
                  'rounded px-1.5 py-0.5 font-medium transition-colors',
                  node.councilMode === 'relay'
                    ? 'bg-[var(--background)] text-[var(--foreground)]'
                    : 'text-[var(--muted-foreground)] hover:text-[var(--foreground)]',
                )}
              >
                {t('modeRelay')}
              </button>
              <span className="mx-0.5 h-3 w-px bg-[var(--border)]" />
              {[1, 2, 3, 4, 5, 6].map((r) => (
                <button
                  key={r}
                  type="button"
                  disabled={busy}
                  onClick={() => void patch({ councilRounds: r })}
                  className={cn(
                    'rounded px-1 py-0.5 font-mono text-[10.5px] font-medium transition-colors',
                    node.councilRounds === r
                      ? 'bg-[var(--background)] text-[var(--foreground)]'
                      : 'text-[var(--muted-foreground)] hover:text-[var(--foreground)]',
                  )}
                >
                  {r}R
                </button>
              ))}
            </div>
          )}

          {/* Per-node Manual Hold Gate (shown for downstream nodes) */}
          {upstreamNodes.length > 0 && (
            <Button
              variant="ghost"
              size="sm"
              active={Boolean(node.manualTrigger)}
              disabled={busy}
              title={t('holdNodeTip')}
              onClick={() => void patch({ manualTrigger: !node.manualTrigger })}
            >
              <Lock size={11.5} className={cn(node.manualTrigger && 'text-[var(--warning)]')} />
              <span>{t('holdNode')}</span>
            </Button>
          )}

          {/* Worktree Switch */}
          <label
            title={node.worktreeBranch || t('worktree')}
            className="inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-md px-2 text-[11.5px] text-[var(--muted-foreground)] transition-colors hover:bg-[var(--foreground)]/[0.05] hover:text-[var(--foreground)]"
          >
            <GitBranch size={11} className={cn(node.useWorktree && 'text-[var(--foreground)]')} />
            <span className={cn('max-w-[96px] truncate', node.useWorktree && 'text-[var(--foreground)]')}>
              {node.worktreeBranch ? node.worktreeBranch.replace(/^nodemesh\//, '') : t('worktreeShort')}
            </span>
            <Switch
              checked={!!node.useWorktree}
              disabled={busy}
              onCheckedChange={(checked) => void patch({ useWorktree: checked })}
            />
          </label>

          {!busy && hasMessages && upstreamNodes.length > 0 && (
            <div ref={reworkMenuRef} className="relative">
              <Button
                variant="ghost"
                size="sm"
                disabled={reworking}
                onClick={() => {
                  if (upstreamNodes.length === 1) {
                    void handleReworkUpstream(undefined, upstreamNodes[0].id);
                  } else {
                    setReworkMenuOpen((v) => !v);
                  }
                }}
                title={t('reworkManualBtn')}
              >
                <Undo2 size={11.5} />
                <span>{t('reworkManualBtn')}</span>
              </Button>
              {reworkMenuOpen && upstreamNodes.length > 1 && (
                <div className="absolute right-0 top-full z-40 mt-1 min-w-[196px] rounded-xl border border-[var(--border-strong)] bg-[var(--popover)] p-1 text-[var(--popover-foreground)] shadow-[var(--shadow-float)]">
                  <div className="px-2 py-1 text-[10.5px] font-medium text-[var(--muted-foreground)]">
                    {t('chooseReworkParent')}
                  </div>
                  {upstreamNodes.map((u) => (
                    <button
                      key={u.id}
                      type="button"
                      onClick={() => {
                        setReworkMenuOpen(false);
                        void handleReworkUpstream(undefined, u.id);
                      }}
                      className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-[12px] text-[var(--foreground)] transition-colors hover:bg-[var(--secondary)]"
                    >
                      <span className="truncate">{u.title || t('untitledNode')}</span>
                      <span className="shrink-0 font-mono text-[10px] text-[var(--muted-foreground)]">{u.status}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {!busy && hasMessages && node.prompt.trim() && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                api
                  .runNode(cid, node.id)
                  .then(() => {
                    if (upstreamPending) toast.push('info', t('queuedForUpstream'));
                  })
                  .catch(fail);
              }}
              title={t('rerun')}
              className="text-[var(--foreground)]"
            >
              <RotateCw size={11} />
              <span>{t('rerun')}</span>
            </Button>
          )}

          {elapsed && (
            <span className="inline-flex items-center gap-1 font-mono text-[11px] tabular-nums text-[var(--muted-foreground)]">
              <Clock3 size={11} /> {elapsed}
            </span>
          )}

          <StatusPill status={node.status} compact />

          <span className="mx-0.5 h-3.5 w-px bg-[var(--border)]" />

          <IconButton size="sm" onClick={onOpenBrowser} title={t('previewOpenBtn')}>
            <Globe size={13} />
          </IconButton>

          <IconButton size="sm" active={inspectorOpen} onClick={onToggleInspector} title={t('inspectorToggle')}>
            <PanelRight size={13} />
          </IconButton>
        </div>
      </header>

      {/* Content: Clean Centered Prompt Stage OR Left-Aligned Document Thread */}
      {!hasMessages ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto px-6 pb-12">
          <div className="flex w-full max-w-[680px] flex-col items-center">
            <h1 className="mb-5 text-center text-[18px] font-semibold tracking-tight text-[var(--foreground)]">
              {!isDefaultTitle(node.title, untitledStr, blankStr)
                ? node.title
                : t('heroPrompt', { dir: workspaceShort })}
            </h1>

            {node.errorMessage && (
              <div className="mb-3 flex w-full items-start justify-between gap-3 rounded-lg border border-[var(--destructive)]/40 bg-[var(--destructive)]/10 px-3.5 py-2 text-[12px] text-[var(--destructive)]">
                <span className="min-w-0 flex-1 whitespace-pre-wrap break-words">{node.errorMessage}</span>
                {node.members.length > 0 && (
                  <button
                    type="button"
                    onClick={() => void handleCopyErrorDiagnostic()}
                    className="shrink-0 rounded-md border border-[var(--destructive)]/30 bg-[var(--card)]/70 px-2 py-0.5 text-[11px] font-medium text-[var(--destructive)] transition-colors hover:bg-[var(--card)]"
                  >
                    {t('copyDiagnosticBtn')}
                  </button>
                )}
              </div>
            )}

            {upstreamBanner}

            {composerElement}

            <div className="mt-2.5 flex flex-wrap items-center justify-center gap-2 text-[11px] text-[var(--muted-foreground)]">
              <span>{t('sendHint')}</span>
              <span>·</span>
              <span className="font-mono">{node.worktreePath ?? node.cwd ?? canvas.workspaceDir}</span>
            </div>
          </div>
        </div>
      ) : (
        <>
          <div
            ref={feedRef}
            onScroll={() => {
              const el = feedRef.current;
              if (!el) return;
              stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 64;
            }}
            className="min-h-0 flex-1 overflow-y-auto px-5 py-5"
          >
            <div className="mx-auto w-full max-w-[var(--chat-max-w,780px)] space-y-5">
              {node.promptAttachments && node.promptAttachments.length > 0 && (
                <div className="rounded-lg border border-[var(--border)] bg-[var(--secondary)]/65 px-3.5 py-2.5">
                  <div className="mb-1 flex items-center justify-between gap-2 text-[11px] text-[var(--muted-foreground)]">
                    <span className="font-medium text-[var(--foreground)]/80">
                      {t('you')} · {t('initialTaskAttachments')}
                    </span>
                  </div>
                  <div className={cn(node.prompt.trim() && 'mb-2')}>
                    <AttachmentStrip attachments={node.promptAttachments} onPreviewImage={openLightbox} />
                  </div>
                  {node.prompt.trim() && (
                    <div className="text-[var(--foreground)]">
                      <Markdown content={node.prompt} cwd={node.worktreePath ?? node.cwd ?? canvas.workspaceDir} />
                    </div>
                  )}
                </div>
              )}
              {node.messages.map((m) => (
                <MessageItem
                  key={m.id}
                  m={m}
                  node={node}
                  cwd={node.worktreePath ?? node.cwd ?? canvas.workspaceDir}
                  providers={providerMap}
                  onOpenFile={onOpenFile}
                  onPreviewImage={openLightbox}
                />
              ))}
              {node.errorMessage && (
                <div className="flex items-start justify-between gap-3 rounded-lg border border-[var(--destructive)]/40 bg-[var(--destructive)]/10 px-3.5 py-2 text-[12px] text-[var(--destructive)]">
                  <span className="min-w-0 flex-1 whitespace-pre-wrap break-words">{node.errorMessage}</span>
                  {node.members.length > 0 && (
                    <button
                      type="button"
                      onClick={() => void handleCopyErrorDiagnostic()}
                      className="shrink-0 rounded-md border border-[var(--destructive)]/30 bg-[var(--card)]/70 px-2 py-0.5 text-[11px] font-medium text-[var(--destructive)] transition-colors hover:bg-[var(--card)]"
                    >
                      {t('copyDiagnosticBtn')}
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>

          <div className="shrink-0 bg-[var(--background)] px-5 pb-4 pt-2">
            <div className="mx-auto w-full max-w-[var(--chat-max-w,780px)]">
              {/* Council Checkpoint Resume Banner when interrupted mid-debate/relay */}
              {!busy && node.councilCheckpoint && node.kind === 'council' && (
                <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2 rounded-xl bg-[var(--card)] px-3.5 py-2.5 shadow-[var(--shadow-card)] ring-1 ring-[var(--warning)]/40">
                  <div className="min-w-0 flex-1 text-[12px] text-[var(--foreground)]">
                    {t('councilResumeBanner', {
                      r: node.councilCheckpoint.round,
                      t: Math.max(node.councilCheckpoint.totalRounds, node.councilRounds),
                      name:
                        node.members.find((m) => m.id === node.councilCheckpoint?.memberId)?.label ??
                        node.members[Math.min(node.councilCheckpoint.memberIndex, Math.max(0, node.members.length - 1))]?.label ??
                        node.councilCheckpoint.memberLabel,
                    })}
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        api.runNode(cid, node.id, { fresh: true }).catch(fail);
                      }}
                    >
                      <RotateCw size={11} />
                      <span>{t('councilRestartFreshBtn')}</span>
                    </Button>
                    <Button
                      variant="primary"
                      size="sm"
                      onClick={() => {
                        api.runNode(cid, node.id).catch(fail);
                      }}
                    >
                      <span>
                        {t('councilResumeBtn', {
                          name:
                            node.members.find((m) => m.id === node.councilCheckpoint?.memberId)?.label ??
                            node.members[Math.min(node.councilCheckpoint.memberIndex, Math.max(0, node.members.length - 1))]?.label ??
                            node.councilCheckpoint.memberLabel,
                        })}
                      </span>
                    </Button>
                  </div>
                </div>
              )}

              {/* Human-in-the-loop Approval Banner when node finishes in Manual Gate mode */}
              {!busy && node.status === 'done' && node.awaitingApproval && downstreamNodes.length > 0 && (
                <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2 rounded-xl bg-[var(--card)] px-3.5 py-2.5 shadow-[var(--shadow-card)] ring-1 ring-[var(--ring-accent)]/35">
                  <div className="flex min-w-0 flex-1 items-center gap-2 text-[12px] text-[var(--foreground)]">
                    <CheckCircle2 size={14} className="shrink-0 text-[var(--ring-accent)]" />
                    <span className="truncate">
                      {t('awaitingApprovalBanner', { names: downstreamNames })}
                    </span>
                  </div>
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={approving}
                    onClick={() => void handleApproveNext()}
                  >
                    <span>{t('approveNextBtn', { n: downstreamNodes.length })}</span>
                  </Button>
                </div>
              )}

              {/* Downstream Rework Request Banner when model emitted <rework> */}
              {!busy && node.reworkRequest && upstreamNodes.length > 0 && (
                <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2 rounded-xl bg-[var(--warning)]/10 px-3.5 py-2.5 ring-1 ring-[var(--warning)]/35">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 text-[12px] font-medium text-[var(--warning)]">
                      <Undo2 size={13} className="shrink-0" />
                      <span className="truncate">
                        {t('reworkRequestedBanner', { parent: node.reworkRequest.targetParentTitle })}
                      </span>
                    </div>
                    <div className="mt-0.5 line-clamp-2 text-[11.5px] text-[var(--muted-foreground)]">
                      {node.reworkRequest.reason}
                    </div>
                  </div>
                  <Button
                    variant="subtle"
                    size="sm"
                    disabled={reworking}
                    onClick={() =>
                      void handleReworkUpstream(
                        node.reworkRequest?.reason,
                        node.reworkRequest?.targetParentId,
                      )
                    }
                  >
                    <Undo2 size={12} />
                    <span>{t('sendBackReworkBtn', { parent: node.reworkRequest.targetParentTitle })}</span>
                  </Button>
                </div>
              )}

              {/* Queued Mid-Run Follow-Up Messages Tray */}
              {node.queuedMessages && node.queuedMessages.length > 0 && (
                <div className="mb-2.5 overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--card)] shadow-[var(--shadow-card)]">
                  <div className="flex items-center justify-between border-b border-[var(--border)] bg-[var(--secondary)]/60 px-3 py-1.5 text-[11px] font-medium text-[var(--muted-foreground)]">
                    <span className="inline-flex items-center gap-1.5">
                      <ListPlus size={12} className="text-[var(--ring-accent)]" />
                      <span>{t('queuedHeading', { n: node.queuedMessages.length })}</span>
                    </span>
                  </div>
                  <div className="divide-y divide-[var(--border)]">
                    {node.queuedMessages.map((item, idx) => {
                      const targetMember = item.targetMemberId
                        ? node.members.find((m) => m.id === item.targetMemberId)
                        : undefined;
                      return (
                        <div key={item.id} className="flex items-center justify-between gap-2 px-3 py-2 text-[12px]">
                          <div className="flex min-w-0 flex-1 items-center gap-2">
                            <span className="inline-flex h-4 min-w-[18px] shrink-0 items-center justify-center rounded bg-[var(--secondary)] px-1 font-mono text-[10px] text-[var(--muted-foreground)]">
                              {idx + 1}
                            </span>
                            {targetMember && (
                              <span className="inline-flex shrink-0 items-center gap-1 rounded bg-[var(--secondary)] px-1.5 py-0.5 text-[10.5px] font-medium text-[var(--foreground)]">
                                @{targetMember.label}
                              </span>
                            )}
                            <span className="min-w-0 flex-1 truncate text-[var(--foreground)]">
                              {item.message || (item.attachments?.length ? item.attachments.map((a) => a.name).join(', ') : '')}
                            </span>
                            {item.attachments && item.attachments.length > 0 && (
                              <span className="inline-flex shrink-0 items-center gap-1 rounded bg-[var(--secondary)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--muted-foreground)]">
                                <Paperclip size={10} />
                                {item.attachments.length}
                              </span>
                            )}
                          </div>
                          <div className="flex shrink-0 items-center gap-1">
                            <button
                              type="button"
                              onClick={() => void handlePromoteQueued(item.id)}
                              title={t('steerNowTip')}
                              className="inline-flex h-6 items-center gap-1 rounded-md bg-[var(--primary)]/10 px-2 text-[11px] font-medium text-[var(--foreground)] transition-colors hover:bg-[var(--primary)] hover:text-[var(--primary-foreground)]"
                            >
                              <Zap size={10.5} />
                              <span>{t('steerNowBtn')}</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleEditQueued(item)}
                              title={t('editQueuedBtn')}
                              className="grid h-6 w-6 place-items-center rounded-md text-[var(--muted-foreground)] transition-colors hover:bg-[var(--secondary)] hover:text-[var(--foreground)]"
                            >
                              <Pencil size={11} />
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleCancelQueued(item.id)}
                              title={t('cancelQueuedBtn')}
                              className="grid h-6 w-6 place-items-center rounded-md text-[var(--muted-foreground)] transition-colors hover:bg-[var(--destructive)]/15 hover:text-[var(--destructive)]"
                            >
                              <X size={12} />
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {upstreamBanner}
              {composerElement}
            </div>
          </div>
        </>
      )}

      {lightboxImage && (
        <div
          onClick={() => setLightboxImage(null)}
          className="fixed inset-0 z-[100] flex items-center justify-center bg-black/80 p-6 backdrop-blur-xs"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="relative flex max-h-[90vh] max-w-[90vw] flex-col items-center gap-2"
          >
            <button
              type="button"
              onClick={() => setLightboxImage(null)}
              className="absolute -right-2 -top-2 grid h-7 w-7 place-items-center rounded-full bg-[var(--card)] text-[var(--foreground)] shadow-lg ring-1 ring-[var(--border-strong)] hover:bg-[var(--secondary)]"
            >
              <X size={14} />
            </button>
            <img
              src={lightboxImage.url}
              alt={lightboxImage.name}
              className="max-h-[82vh] max-w-[86vw] rounded-xl border border-white/15 object-contain shadow-2xl"
            />
            <span className="max-w-[80vw] truncate rounded-md bg-black/65 px-2.5 py-1 font-mono text-[11px] text-white/90">
              {lightboxImage.name}
            </span>
          </div>
        </div>
      )}
    </div>
  );
}
