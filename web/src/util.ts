import { useEffect, useState } from 'react';
import type { NodeStatus } from '../../shared/types';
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
