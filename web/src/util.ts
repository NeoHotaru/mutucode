import { useEffect, useState } from 'react';
import type { NodeStatus, TokenUsage } from '../../shared/types';
import { ApiError } from './api';
import type { I18nKey, TFn } from './i18n';

export function cls(...parts: (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(' ');
}

/** Ticks once per second while `active`, so elapsed timers stay live. */
export function useNow(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [active]);
  return now;
}

export function formatElapsed(startedAt: string | undefined, finishedAt: string | undefined, now: number): string | null {
  if (!startedAt) return null;
  const start = Date.parse(startedAt);
  if (Number.isNaN(start)) return null;
  const end = finishedAt ? Date.parse(finishedAt) : now;
  const total = Math.max(0, Math.floor(((Number.isNaN(end) ? now : end) - start) / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (v: number) => String(v).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

export const STATUS_KEY: Record<NodeStatus, I18nKey> = {
  idle: 'statusIdle',
  waiting: 'statusWaiting',
  running: 'statusRunning',
  done: 'statusDone',
  error: 'statusError',
  stopped: 'statusStopped',
};

export function errorText(err: unknown, t: TFn): string {
  if (err instanceof ApiError) {
    if (err.status === 0 || err.message === 'network') return t('serverOffline');
    if (err.status >= 500 && /ECONNREFUSED|proxy/i.test(err.message)) return t('serverOffline');
    return err.message || t('requestFailed');
  }
  if (err instanceof Error) return err.message;
  return t('requestFailed');
}

export function tail(text: string, max: number): string {
  const s = text.replace(/\s+\n/g, '\n').trim();
  return s.length > max ? `…${s.slice(s.length - max)}` : s;
}

export function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 10_000) return `${(n / 1_000).toFixed(1)}k`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(n);
}

export function sumUsage(items: Array<TokenUsage | undefined>): TokenUsage | undefined {
  let inputTokens = 0;
  let cachedInputTokens = 0;
  let outputTokens = 0;
  let costUsd = 0;
  let hasCost = false;
  let count = 0;
  for (const item of items) {
    if (!item) continue;
    count += 1;
    inputTokens += item.inputTokens;
    cachedInputTokens += item.cachedInputTokens ?? 0;
    outputTokens += item.outputTokens;
    if (item.costUsd !== undefined) {
      hasCost = true;
      costUsd += item.costUsd;
    }
  }
  if (count === 0) return undefined;
  return {
    inputTokens,
    outputTokens,
    ...(cachedInputTokens > 0 ? { cachedInputTokens } : {}),
    ...(hasCost ? { costUsd: Number(costUsd.toFixed(6)) } : {}),
  };
}

export function formatUsageParts(u: TokenUsage): {
  compact: string;
  inline: string;
  tooltip: string;
  cachePct?: number;
} {
  const total = u.inputTokens + u.outputTokens;
  const cachePct =
    u.cachedInputTokens && u.inputTokens > 0
      ? Math.min(100, Math.round((u.cachedInputTokens / u.inputTokens) * 100))
      : undefined;
  const costStr =
    u.costUsd !== undefined ? `$${u.costUsd < 0.01 ? u.costUsd.toFixed(4) : u.costUsd.toFixed(2)}` : undefined;
  const compact = `${formatTokens(total)} tok${cachePct !== undefined ? ` · ${cachePct}% cache` : ''}`;
  const inline = [
    `↑${formatTokens(u.inputTokens)}${cachePct !== undefined ? ` (${cachePct}% cached)` : ''}`,
    `↓${formatTokens(u.outputTokens)}`,
    ...(costStr ? [costStr] : []),
  ].join(' · ');
  const tooltip = [
    `Input: ${u.inputTokens.toLocaleString()}${
      u.cachedInputTokens ? ` (${u.cachedInputTokens.toLocaleString()} cached · ${cachePct}%)` : ''
    }`,
    `Output: ${u.outputTokens.toLocaleString()}`,
    `Total: ${total.toLocaleString()} tokens`,
    ...(costStr ? [`Cost: ${costStr}`] : []),
  ].join(' · ');
  return { compact, inline, tooltip, cachePct };
}
