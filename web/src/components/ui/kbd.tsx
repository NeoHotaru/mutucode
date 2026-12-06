import type { ReactNode } from 'react';
import { cn } from '../../lib/cn';

export function Kbd({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <kbd
      className={cn(
        'inline-flex h-[18px] min-w-[18px] items-center justify-center rounded px-1 font-mono text-[10px] font-medium text-[var(--muted-foreground)]',
        'bg-[var(--foreground)]/[0.05] shadow-[inset_0_0_0_1px_var(--border)]',
        className,
      )}
    >
      {children}
    </kbd>
  );
}
