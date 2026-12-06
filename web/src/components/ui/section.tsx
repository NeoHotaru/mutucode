import type { ReactNode } from 'react';

export function SettingSection({
  title,
  action,
  children,
}: {
  title: string;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="space-y-2">
      <div className="flex items-center justify-between gap-2 px-0.5">
        <h3 className="text-[12px] font-medium tracking-[-0.005em] text-[var(--muted-foreground)]">
          {title}
        </h3>
        {action}
      </div>
      {children}
    </section>
  );
}

export function SettingGroup({ children }: { children: ReactNode }) {
  return (
    <div className="divide-y divide-[var(--border)] overflow-hidden rounded-xl bg-[var(--card)] shadow-[var(--shadow-card)]">
      {children}
    </div>
  );
}

export function SettingRow({
  title,
  description,
  control,
}: {
  title: string;
  description?: string;
  control: ReactNode;
}) {
  return (
    <div className="flex items-center justify-between gap-6 px-4 py-3">
      <div className="min-w-0 flex-1">
        <div className="text-[13px] font-medium tracking-[-0.01em] text-[var(--foreground)]">{title}</div>
        {description && (
          <div className="mt-0.5 text-[11.5px] leading-relaxed text-[var(--muted-foreground)]">
            {description}
          </div>
        )}
      </div>
      <div className="shrink-0">{control}</div>
    </div>
  );
}
