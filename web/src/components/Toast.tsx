import { createContext, useCallback, useContext, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { AlertTriangle, CheckCircle2, Info, X } from 'lucide-react';
import { cn } from '../lib/cn';

type ToastKind = 'error' | 'success' | 'info';
interface ToastItem {
  id: number;
  kind: ToastKind;
  title: string;
  detail?: string;
}

interface ToastApi {
  push: (kind: ToastKind, title: string, detail?: string) => void;
}

const ToastContext = createContext<ToastApi | null>(null);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<ToastItem[]>([]);
  const seq = useRef(0);

  const dismiss = useCallback((id: number) => setItems((xs) => xs.filter((x) => x.id !== id)), []);

  const push = useCallback(
    (kind: ToastKind, title: string, detail?: string) => {
      const id = ++seq.current;
      setItems((xs) => {
        const filtered = xs.filter((x) => !(x.title === title && x.detail === detail));
        return [...filtered.slice(-3), { id, kind, title, detail }];
      });
      setTimeout(() => dismiss(id), kind === 'error' ? 6000 : 3200);
    },
    [dismiss],
  );

  const api = useMemo(() => ({ push }), [push]);

  return (
    <ToastContext.Provider value={api}>
      {children}
      <div
        className="pointer-events-none fixed bottom-4 right-4 z-[100] flex w-[340px] max-w-[calc(100vw-2rem)] flex-col gap-2"
        role="status"
        aria-live="polite"
      >
        {items.map((it) => (
          <div
            key={it.id}
            className={cn(
              'pointer-events-auto flex items-start gap-2.5 rounded-xl border bg-[var(--popover)] px-3.5 py-2.5 text-[var(--popover-foreground)] shadow-xl',
              it.kind === 'error'
                ? 'border-[var(--destructive)]/40'
                : 'border-[var(--border-strong)]',
            )}
          >
            <span
              className={cn(
                'mt-0.5 shrink-0',
                it.kind === 'error'
                  ? 'text-[var(--destructive)]'
                  : it.kind === 'success'
                  ? 'text-[var(--success)]'
                  : 'text-[var(--muted-foreground)]',
              )}
            >
              {it.kind === 'error' ? (
                <AlertTriangle size={15} />
              ) : it.kind === 'success' ? (
                <CheckCircle2 size={15} />
              ) : (
                <Info size={15} />
              )}
            </span>
            <div className="min-w-0 flex-1">
              <div className="text-[12.5px] font-medium leading-snug">{it.title}</div>
              {it.detail && (
                <div className="mt-0.5 break-words text-[11.5px] leading-snug text-[var(--muted-foreground)]">
                  {it.detail}
                </div>
              )}
            </div>
            <button
              type="button"
              onClick={() => dismiss(it.id)}
              aria-label="Dismiss"
              className="shrink-0 rounded-md p-1 text-[var(--muted-foreground)] transition-colors hover:bg-[var(--secondary)] hover:text-[var(--foreground)]"
            >
              <X size={13} />
            </button>
          </div>
        ))}
      </div>
    </ToastContext.Provider>
  );
}

export function useToast(): ToastApi {
  const v = useContext(ToastContext);
  if (!v) throw new Error('useToast must be used inside <ToastProvider>');
  return v;
}
