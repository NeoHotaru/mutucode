import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUpRight,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  ExternalLink,
  FileCode2,
  Image as ImageIcon,
  Maximize2,
  Minimize2,
  PackageCheck,
  RotateCcw,
} from 'lucide-react';
import type { CanvasDocument, CanvasNodeData } from '../../../shared/types';
import { api } from '../api';
import { useI18n } from '../i18n';
import { cn } from '../lib/cn';
import { renderMarkdown } from '../markdown';
import { useToast } from './Toast';

interface Props {
  canvas: CanvasDocument;
  expanded: boolean;
  onToggleExpand: () => void;
  onOpenNode: (nodeId: string) => void;
  onPreviewFile: (relPath: string) => void;
  onOpenInEditor: (relPath: string) => void;
}

export interface TouchedFileSummary {
  relPath: string;
  nodes: Array<{ id: string; title: string }>;
}

function normalizeRelPath(raw: string, workspaceDir: string): string {
  const cleanRaw = raw.trim().replace(/^['"`]|['"`]$/g, '').replace(/\\/g, '/');
  const cleanRoot = workspaceDir.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (cleanRoot && cleanRaw.toLowerCase().startsWith(`${cleanRoot.toLowerCase()}/`)) {
    return cleanRaw.slice(cleanRoot.length + 1);
  }
  return cleanRaw.replace(/^\.\//, '');
}

/** Collect all files modified/created across every node from tool activities (works without Git). */
export function collectCanvasTouchedFiles(canvas: CanvasDocument): TouchedFileSummary[] {
  const map = new Map<string, Map<string, string>>();
  for (const node of canvas.nodes) {
    for (const msg of node.messages) {
      for (const act of msg.activities ?? []) {
        if (act.kind !== 'edit' || !act.filePath) continue;
        const rel = normalizeRelPath(act.filePath, canvas.workspaceDir);
        if (!rel) continue;
        let owners = map.get(rel);
        if (!owners) {
          owners = new Map();
          map.set(rel, owners);
        }
        owners.set(node.id, node.title || node.id);
      }
    }
  }
  return [...map.entries()]
    .map(([relPath, owners]) => ({
      relPath,
      nodes: [...owners.entries()].map(([id, title]) => ({ id, title })),
    }))
    .sort((a, b) => a.relPath.localeCompare(b.relPath));
}

function nodeLatestOutput(node: CanvasNodeData): string {
  if (node.lastOutput?.trim()) return node.lastOutput.trim();
  for (let i = node.messages.length - 1; i >= 0; i -= 1) {
    const m = node.messages[i];
    if (m.role === 'assistant' && m.content.trim()) return m.content.trim();
  }
  return '';
}

function extractImages(text: string, cwd?: string): Array<{ src: string; alt: string }> {
  const found: Array<{ src: string; alt: string }> = [];
  const seen = new Set<string>();
  const re = /!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const alt = m[1] || 'Generated image';
    const raw = m[2].trim();
    let src = raw;
    if (!/^(\/api\/media\?|https?:\/\/|data:image\/)/i.test(raw)) {
      if (/\.(png|jpe?g|webp|gif|avif|bmp)$/i.test(raw)) {
        const cwdParam = cwd ? `&cwd=${encodeURIComponent(cwd)}` : '';
        src = `/api/media?path=${encodeURIComponent(raw)}${cwdParam}`;
      } else {
        continue;
      }
    }
    if (/\.svg(?:[?#&].*)?$/i.test(raw) || /^data:image\/svg/i.test(raw)) continue;
    if (seen.has(src)) continue;
    seen.add(src);
    found.push({ src, alt });
  }
  return found;
}

/** Topological order (upstream first, then +N leaves left-to-right / top-to-bottom). */
function sortNodesTopologically(canvas: CanvasDocument): CanvasNodeData[] {
  const byId = new Map(canvas.nodes.map((n) => [n.id, n]));
  const indeg = new Map<string, number>();
  const adj = new Map<string, string[]>();
  for (const n of canvas.nodes) {
    indeg.set(n.id, 0);
    adj.set(n.id, []);
  }
  for (const e of canvas.edges) {
    if (!byId.has(e.source) || !byId.has(e.target)) continue;
    adj.get(e.source)!.push(e.target);
    indeg.set(e.target, (indeg.get(e.target) ?? 0) + 1);
  }
  const byPos = (a: CanvasNodeData, b: CanvasNodeData) =>
    a.position.x - b.position.x || a.position.y - b.position.y;
  const ready = canvas.nodes.filter((n) => (indeg.get(n.id) ?? 0) === 0).sort(byPos);
  const result: CanvasNodeData[] = [];
  const visited = new Set<string>();
  while (ready.length > 0) {
    const cur = ready.shift()!;
    if (visited.has(cur.id)) continue;
    visited.add(cur.id);
    result.push(cur);
    const nextReady: CanvasNodeData[] = [];
    for (const targetId of adj.get(cur.id) ?? []) {
      const nextDeg = (indeg.get(targetId) ?? 1) - 1;
      indeg.set(targetId, nextDeg);
      if (nextDeg === 0) {
        const target = byId.get(targetId);
        if (target) nextReady.push(target);
      }
    }
    if (nextReady.length > 0) {
      ready.push(...nextReady);
      ready.sort(byPos);
    }
  }
  for (const n of canvas.nodes) {
    if (!visited.has(n.id)) result.push(n);
  }
  return result;
}

const STATUS_DOT: Record<CanvasNodeData['status'], string> = {
  idle: 'bg-[var(--muted-foreground)]/40',
  waiting: 'bg-amber-400',
  running: 'bg-[var(--ring-accent)] animate-pulse',
  done: 'bg-[var(--success)]',
  error: 'bg-[var(--destructive)]',
  stopped: 'bg-[var(--muted-foreground)]/60',
};

export function DeliverablesPane({
  canvas,
  expanded,
  onToggleExpand,
  onOpenNode,
  onPreviewFile,
  onOpenInEditor,
}: Props) {
  const { t } = useI18n();
  const toast = useToast();
  const [scope, setScope] = useState<'leaves' | 'all'>('all');
  const userToggledScope = useRef(false);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [filesOpen, setFilesOpen] = useState(true);
  const sectionRefs = useRef<Record<string, HTMLElement | null>>({});

  const outgoingCount = useMemo(() => {
    const m = new Map<string, number>();
    for (const e of canvas.edges) m.set(e.source, (m.get(e.source) ?? 0) + 1);
    return m;
  }, [canvas.edges]);

  const incomingParents = useMemo(() => {
    const m = new Map<string, CanvasNodeData[]>();
    const byId = new Map(canvas.nodes.map((n) => [n.id, n]));
    for (const e of canvas.edges) {
      const p = byId.get(e.source);
      if (!p) continue;
      const list = m.get(e.target) ?? [];
      list.push(p);
      m.set(e.target, list);
    }
    return m;
  }, [canvas.edges, canvas.nodes]);

  const orderedWithOutput = useMemo(() => {
    return sortNodesTopologically(canvas)
      .map((node) => {
        const output = nodeLatestOutput(node);
        const isLeaf = canvas.edges.length > 0 && (outgoingCount.get(node.id) ?? 0) === 0 && (incomingParents.get(node.id)?.length ?? 0) > 0;
        const files = new Set<string>();
        for (const msg of node.messages) {
          for (const act of msg.activities ?? []) {
            if (act.kind === 'edit' && act.filePath) {
              const rel = normalizeRelPath(act.filePath, canvas.workspaceDir);
              if (rel) files.add(rel);
            }
          }
        }
        return {
          node,
          output,
          isLeaf,
          touchedFiles: [...files],
          parents: incomingParents.get(node.id) ?? [],
        };
      })
      .filter((item) => Boolean(item.output) || item.touchedFiles.length > 0 || item.node.status === 'running' || item.node.status === 'error');
  }, [canvas, outgoingCount, incomingParents]);

  const leafItems = useMemo(() => orderedWithOutput.filter((i) => i.isLeaf), [orderedWithOutput]);

  // Auto-select "Final (+N)" view once downstream leaves actually produce deliverables
  useEffect(() => {
    if (userToggledScope.current) return;
    if (leafItems.length > 0 && leafItems.some((i) => Boolean(i.output))) {
      setScope('leaves');
    } else {
      setScope('all');
    }
  }, [canvas.id, leafItems]);

  const visibleItems = scope === 'leaves' && leafItems.length > 0 ? leafItems : orderedWithOutput;

  const touchedFiles = useMemo(() => collectCanvasTouchedFiles(canvas), [canvas]);

  const mediaGallery = useMemo(() => {
    const items: Array<{ src: string; alt: string; nodeId: string; nodeTitle: string }> = [];
    const seen = new Set<string>();
    for (const item of orderedWithOutput) {
      const imgs = extractImages(item.output, item.node.cwd || canvas.workspaceDir);
      for (const img of imgs) {
        if (seen.has(img.src)) continue;
        seen.add(img.src);
        items.push({ ...img, nodeId: item.node.id, nodeTitle: item.node.title });
      }
    }
    return items;
  }, [orderedWithOutput, canvas.workspaceDir]);

  const buildCombinedMarkdown = () => {
    const lines: string[] = [`# ${canvas.name}`, ''];
    if (touchedFiles.length > 0) {
      lines.push(`## ${t('deliverablesTouchedFiles')} (${touchedFiles.length})`, '');
      for (const f of touchedFiles) {
        lines.push(`- \`${f.relPath}\` (${f.nodes.map((n) => n.title).join(', ')})`);
      }
      lines.push('');
    }
    for (const item of visibleItems) {
      const models = item.node.members.map((m) => m.model).join(', ');
      lines.push(`## ${item.node.title}${models ? ` (${models})` : ''}`, '');
      lines.push(item.output || `_${item.node.errorMessage || t('noOutputReturned')}_`, '');
    }
    return lines.join('\n').trim() + '\n';
  };

  const copyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedId(key);
      toast.push('success', t('deliverablesCopied'));
      setTimeout(() => setCopiedId((cur) => (cur === key ? null : cur)), 1800);
    } catch {
      /* ignore */
    }
  };

  const downloadReport = () => {
    const md = buildCombinedMarkdown();
    const blob = new Blob([md], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const safeName = (canvas.name || 'mutucode').replace(/[<>:"/\\|?*]+/g, '-').trim() || 'deliverables';
    const a = document.createElement('a');
    a.href = url;
    a.download = `${safeName}-deliverables.md`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    toast.push('success', t('deliverablesExported'));
  };

  const triggerRework = async (item: (typeof orderedWithOutput)[number]) => {
    const parent = item.parents[0];
    if (!parent) return;
    const reason = window.prompt(t('reworkManualPrompt', { parent: parent.title }))?.trim();
    if (!reason) return;
    try {
      await api.reworkNode(canvas.id, item.node.id, { parentNodeId: parent.id, reason });
      toast.push('info', t('reworkSentToast', { parent: parent.title }));
    } catch (err) {
      toast.push('error', t('requestFailed'), err instanceof Error ? err.message : String(err));
    }
  };

  if (orderedWithOutput.length === 0 && touchedFiles.length === 0) {
    return (
      <div className="flex min-h-0 flex-1 flex-col items-center justify-center px-6 py-12 text-center">
        <PackageCheck size={20} className="mb-2.5 text-[var(--muted-foreground)]/50" />
        <p className="text-[12.5px] font-medium text-[var(--foreground)]/85">{t('deliverablesEmptyTitle')}</p>
        <p className="mt-1 max-w-[260px] text-[11.5px] leading-relaxed text-[var(--muted-foreground)]">
          {t('deliverablesEmptyDesc')}
        </p>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {/* Compact Toolbar: Scope filter + Copy/Export + Expand */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-1.5 border-b border-[var(--border)] px-2.5 py-1.5">
        <div className="inline-flex items-center rounded-md bg-[var(--foreground)]/[0.045] p-0.5 shadow-[inset_0_0_0_1px_var(--border)]">
          {leafItems.length > 0 && (
            <button
              type="button"
              onClick={() => {
                userToggledScope.current = true;
                setScope('leaves');
              }}
              className={cn(
                'h-5 rounded px-2 text-[11px] font-medium transition-colors',
                scope === 'leaves'
                  ? 'bg-[var(--card)] text-[var(--foreground)] shadow-xs'
                  : 'text-[var(--muted-foreground)] hover:text-[var(--foreground)]',
              )}
            >
              {t('deliverablesLeavesOnly', { n: leafItems.length })}
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              userToggledScope.current = true;
              setScope('all');
            }}
            className={cn(
              'h-5 rounded px-2 text-[11px] font-medium transition-colors',
              scope === 'all' || leafItems.length === 0
                ? 'bg-[var(--card)] text-[var(--foreground)] shadow-xs'
                : 'text-[var(--muted-foreground)] hover:text-[var(--foreground)]',
            )}
          >
            {t('deliverablesAllNodes', { n: orderedWithOutput.length })}
          </button>
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => void copyText('__all__', buildCombinedMarkdown())}
            title={t('deliverablesCopyAll')}
            className="inline-flex h-6 items-center gap-1 rounded px-1.5 text-[11px] text-[var(--muted-foreground)] transition-colors hover:bg-[var(--secondary)] hover:text-[var(--foreground)]"
          >
            {copiedId === '__all__' ? <Check size={11} className="text-[var(--success)]" /> : <Copy size={11} />}
            <span>{t('deliverablesCopyAll')}</span>
          </button>
          <button
            type="button"
            onClick={downloadReport}
            title={t('deliverablesExportMd')}
            className="grid h-6 w-6 place-items-center rounded text-[var(--muted-foreground)] transition-colors hover:bg-[var(--secondary)] hover:text-[var(--foreground)]"
          >
            <Download size={11.5} />
          </button>
          <button
            type="button"
            onClick={onToggleExpand}
            title={expanded ? t('previewShrink') : t('previewExpand')}
            className="grid h-6 w-6 place-items-center rounded text-[var(--muted-foreground)] transition-colors hover:bg-[var(--secondary)] hover:text-[var(--foreground)]"
          >
            {expanded ? <Minimize2 size={11.5} /> : <Maximize2 size={11.5} />}
          </button>
        </div>
      </div>

      {/* Quick-jump TOC strip when viewing multiple nodes */}
      {visibleItems.length >= 2 && (
        <div className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-[var(--border)] px-2.5 py-1.5">
          {visibleItems.map((item) => (
            <button
              key={item.node.id}
              type="button"
              onClick={() => {
                setCollapsed((prev) => ({ ...prev, [item.node.id]: false }));
                sectionRefs.current[item.node.id]?.scrollIntoView({ behavior: 'smooth', block: 'start' });
              }}
              className="inline-flex h-5 shrink-0 items-center gap-1.5 rounded-full bg-[var(--foreground)]/[0.045] px-2 text-[10.5px] font-medium text-[var(--foreground)]/85 transition-colors hover:bg-[var(--foreground)]/[0.09]"
            >
              <span className={cn('h-1.5 w-1.5 rounded-full', STATUS_DOT[item.node.status])} />
              <span className="max-w-[120px] truncate">{item.node.title}</span>
            </button>
          ))}
        </div>
      )}

      {/* Main Scrollable Deliverables Feed */}
      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-2.5">
        {/* Touched Files (works with or without Git!) */}
        {touchedFiles.length > 0 && (
          <section className="rounded-lg bg-[var(--card)]/75 shadow-[inset_0_0_0_1px_var(--border)]">
            <button
              type="button"
              onClick={() => setFilesOpen((v) => !v)}
              className="flex h-8 w-full items-center gap-1.5 px-2.5 text-left text-[11.5px] font-medium text-[var(--foreground)]"
            >
              {filesOpen ? (
                <ChevronDown size={12} className="text-[var(--muted-foreground)]" />
              ) : (
                <ChevronRight size={12} className="text-[var(--muted-foreground)]" />
              )}
              <FileCode2 size={12} className="text-[var(--muted-foreground)]" />
              <span className="flex-1">{t('deliverablesTouchedFiles')}</span>
              <span className="font-mono text-[10.5px] tabular-nums text-[var(--muted-foreground)]">
                {touchedFiles.length}
              </span>
            </button>
            {filesOpen && (
              <div className="border-t border-[var(--border)] p-1">
                {touchedFiles.map((f) => (
                  <div
                    key={f.relPath}
                    className="group flex h-7 items-center gap-1.5 rounded px-1.5 transition-colors hover:bg-[var(--secondary)]"
                  >
                    <button
                      type="button"
                      onClick={() => onPreviewFile(f.relPath)}
                      className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                      title={f.relPath}
                    >
                      <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-[var(--foreground)]">
                        {f.relPath}
                      </span>
                      <span className="shrink-0 truncate max-w-[96px] rounded bg-[var(--foreground)]/[0.05] px-1.5 py-0.5 text-[10px] text-[var(--muted-foreground)]">
                        {f.nodes.map((n) => n.title).join(', ')}
                      </span>
                    </button>
                    <button
                      type="button"
                      onClick={() => onOpenInEditor(f.relPath)}
                      title={t('openInEditor')}
                      className="grid h-5 w-5 shrink-0 place-items-center rounded text-[var(--muted-foreground)] opacity-0 transition-opacity hover:bg-[var(--accent)] hover:text-[var(--foreground)] group-hover:opacity-100"
                    >
                      <ExternalLink size={10.5} />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </section>
        )}

        {/* Generated Images Gallery across all nodes */}
        {mediaGallery.length > 0 && (
          <section className="rounded-lg bg-[var(--card)]/75 p-2.5 shadow-[inset_0_0_0_1px_var(--border)]">
            <div className="mb-2 flex items-center gap-1.5 text-[11.5px] font-medium text-[var(--foreground)]">
              <ImageIcon size={12} className="text-[var(--muted-foreground)]" />
              <span>{t('deliverablesImages')}</span>
              <span className="font-mono text-[10.5px] tabular-nums text-[var(--muted-foreground)]">
                {mediaGallery.length}
              </span>
            </div>
            <div className="grid grid-cols-2 gap-2">
              {mediaGallery.map((img) => (
                <a
                  key={img.src}
                  href={img.src}
                  target="_blank"
                  rel="noreferrer noopener"
                  className="group overflow-hidden rounded-md bg-[var(--background)] shadow-[inset_0_0_0_1px_var(--border)] transition-opacity hover:opacity-95"
                >
                  <img src={img.src} alt={img.alt} loading="lazy" className="h-28 w-full object-cover" />
                  <div className="truncate px-2 py-1 text-[10px] text-[var(--muted-foreground)]">
                    {img.nodeTitle}
                  </div>
                </a>
              ))}
            </div>
          </section>
        )}

        {/* Per-Node Deliverable Cards */}
        {visibleItems.map((item) => {
          const isCollapsed = Boolean(collapsed[item.node.id]);
          const models = item.node.members.map((m) => m.model).join(' · ');
          const html = item.output ? renderMarkdown(item.output, item.node.cwd || canvas.workspaceDir) : '';
          return (
            <section
              key={item.node.id}
              ref={(el) => {
                sectionRefs.current[item.node.id] = el;
              }}
              className="overflow-hidden rounded-lg bg-[var(--card)] shadow-[inset_0_0_0_1px_var(--border)]"
            >
              {/* Card Header */}
              <div className="flex items-center gap-1.5 px-2.5 py-2">
                <button
                  type="button"
                  onClick={() => setCollapsed((prev) => ({ ...prev, [item.node.id]: !isCollapsed }))}
                  className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
                >
                  {isCollapsed ? (
                    <ChevronRight size={12} className="shrink-0 text-[var(--muted-foreground)]" />
                  ) : (
                    <ChevronDown size={12} className="shrink-0 text-[var(--muted-foreground)]" />
                  )}
                  <span className={cn('h-1.5 w-1.5 shrink-0 rounded-full', STATUS_DOT[item.node.status])} />
                  <span className="truncate text-[12px] font-medium text-[var(--foreground)]">
                    {item.node.title}
                  </span>
                  {item.touchedFiles.length > 0 && (
                    <span className="shrink-0 rounded bg-[var(--foreground)]/[0.06] px-1.5 py-0.5 font-mono text-[10px] text-[var(--muted-foreground)]">
                      {item.touchedFiles.length}F
                    </span>
                  )}
                </button>

                <div className="flex shrink-0 items-center gap-0.5">
                  {item.output && (
                    <button
                      type="button"
                      onClick={() => void copyText(item.node.id, item.output)}
                      title={t('deliverablesCopyNode')}
                      className="grid h-6 w-6 place-items-center rounded text-[var(--muted-foreground)] transition-colors hover:bg-[var(--secondary)] hover:text-[var(--foreground)]"
                    >
                      {copiedId === item.node.id ? (
                        <Check size={11} className="text-[var(--success)]" />
                      ) : (
                        <Copy size={11} />
                      )}
                    </button>
                  )}
                  {item.parents.length > 0 && item.node.status !== 'running' && (
                    <button
                      type="button"
                      onClick={() => void triggerRework(item)}
                      title={t('reworkManualBtn')}
                      className="grid h-6 w-6 place-items-center rounded text-[var(--muted-foreground)] transition-colors hover:bg-amber-500/10 hover:text-amber-500"
                    >
                      <RotateCcw size={11} />
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => onOpenNode(item.node.id)}
                    title={t('openNode')}
                    className="grid h-6 w-6 place-items-center rounded text-[var(--muted-foreground)] transition-colors hover:bg-[var(--secondary)] hover:text-[var(--foreground)]"
                  >
                    <ArrowUpRight size={12} />
                  </button>
                </div>
              </div>

              {/* Meta sub-row (models + touched files chips) */}
              {!isCollapsed && (models || item.touchedFiles.length > 0) && (
                <div className="flex flex-wrap items-center gap-1.5 border-t border-[var(--border)]/70 bg-[var(--foreground)]/[0.015] px-3 py-1.5 text-[10.5px] text-[var(--muted-foreground)]">
                  {models && <span className="truncate font-mono">{models}</span>}
                  {item.touchedFiles.slice(0, 4).map((rel) => (
                    <button
                      key={rel}
                      type="button"
                      onClick={() => onPreviewFile(rel)}
                      className="max-w-[160px] truncate rounded bg-[var(--foreground)]/[0.05] px-1.5 py-0.5 font-mono text-[10px] text-[var(--foreground)]/80 hover:bg-[var(--foreground)]/[0.1]"
                      title={rel}
                    >
                      {rel.split('/').pop()}
                    </button>
                  ))}
                  {item.touchedFiles.length > 4 && (
                    <span className="font-mono text-[10px]">+{item.touchedFiles.length - 4}</span>
                  )}
                </div>
              )}

              {/* Markdown Output Body */}
              {!isCollapsed && (
                <div className="border-t border-[var(--border)] px-3 py-2.5">
                  {item.output ? (
                    <div
                      className="nm-md text-[12px] leading-[1.6]"
                      dangerouslySetInnerHTML={{ __html: html }}
                    />
                  ) : item.node.status === 'running' ? (
                    <div className="text-[11.5px] text-[var(--muted-foreground)]">{t('statusRunning')}…</div>
                  ) : item.node.errorMessage ? (
                    <div className="text-[11.5px] text-[var(--destructive)]">{item.node.errorMessage}</div>
                  ) : (
                    <div className="text-[11.5px] text-[var(--muted-foreground)]">{t('noOutputReturned')}</div>
                  )}
                </div>
              )}
            </section>
          );
        })}
      </div>
    </div>
  );
}
