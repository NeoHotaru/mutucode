import type { AgentMember, CanvasNodeData, DetectedProvider, NodeStatus, ProviderId } from '../../../shared/types';
import { useI18n } from '../i18n';
import type { I18nKey, TFn } from '../i18n';
import { cn } from '../lib/cn';
import { STATUS_KEY } from '../util';
import { PROVIDER_META } from './ProviderIcon';

export type ProviderMap = Map<ProviderId, DetectedProvider>;

const STATUS_DOT: Record<NodeStatus, string> = {
  idle: 'bg-[var(--muted-foreground)]/50',
  waiting: 'bg-[var(--warning)] animate-pulse',
  running: 'bg-[var(--success)] animate-pulse',
  done: 'bg-[var(--success)]',
  error: 'bg-[var(--destructive)]',
  stopped: 'bg-[var(--muted-foreground)]/60',
};

const STATUS_TEXT: Record<NodeStatus, string> = {
  idle: 'text-[var(--muted-foreground)]',
  waiting: 'text-[var(--warning)]',
  running: 'text-[var(--success)]',
  done: 'text-[var(--muted-foreground)]',
  error: 'text-[var(--destructive)]',
  stopped: 'text-[var(--muted-foreground)]',
};

export function StatusPill({ status, compact }: { status: NodeStatus; compact?: boolean }) {
  const { t } = useI18n();
  return (
    <span
      className={cn(
        'inline-flex shrink-0 items-center gap-1.5 rounded-full border border-[var(--border)] bg-[var(--secondary)] font-medium leading-none',
        compact ? 'px-2 py-0.5 text-[10.5px]' : 'px-2.5 py-1 text-[11.5px]',
        STATUS_TEXT[status],
      )}
    >
      <span className={cn('h-1.5 w-1.5 rounded-full', STATUS_DOT[status])} />
      <span>{t(STATUS_KEY[status])}</span>
    </span>
  );
}

const EFFORT_KEYS: Record<string, I18nKey> = {
  none: 'effortNone',
  low: 'effortLow',
  medium: 'effortMedium',
  high: 'effortHigh',
  xhigh: 'effortExtra',
  extra: 'effortExtra',
  max: 'effortMax',
  ultra: 'effortUltra',
  ultrathink: 'effortUltrathink',
};

export function formatEffort(effort: string | undefined, t: TFn, short = false): string {
  if (!effort) return '';
  const key = EFFORT_KEYS[effort.toLowerCase()];
  if (!key) return effort;
  const full = t(key);
  if (!short) return full;
  // Compact form for badges/pills: "高 (High)" -> "高", "High" -> "High"
  const idx = full.indexOf(' (');
  return idx > 0 ? full.slice(0, idx) : full;
}

export function modelLabelFor(member: Pick<AgentMember, 'provider' | 'model'>, providers: ProviderMap): string {
  const p = providers.get(member.provider);
  const opt = p?.models.find(
    (m) => m.id === member.model || (m.effortModelIds && Object.values(m.effortModelIds).includes(member.model)),
  );
  return opt?.label ?? (member.model || p?.defaultModel || '—');
}

export function providerName(id: ProviderId, providers: ProviderMap): string {
  return providers.get(id)?.displayName ?? PROVIDER_META[id]?.name ?? id;
}

export function isBlankNode(n: CanvasNodeData): boolean {
  return n.kind === 'blank' || n.members.length === 0;
}

export function isCouncilNode(n: CanvasNodeData): boolean {
  return n.kind === 'council' || n.members.length > 1;
}

/** Label of whoever is currently streaming in this node, if anyone. */
export function currentSpeaker(n: CanvasNodeData): string | null {
  for (let i = n.messages.length - 1; i >= 0; i--) {
    const m = n.messages[i];
    if (m.role === 'assistant' && m.streaming) {
      if (m.senderLabel) return m.senderLabel;
      const member = n.members.find((x) => x.id === m.memberId);
      return member?.label ?? null;
    }
  }
  return null;
}
