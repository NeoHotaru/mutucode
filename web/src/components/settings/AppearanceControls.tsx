import type { CSSProperties } from 'react';
import { Check } from 'lucide-react';
import type { AppIconId, AppSettings, ColorThemeId } from '../../../../shared/types';
import { cn } from '../../lib/cn';
import type { ThemeMode } from '../../theme';
import { BrandLogo } from '../BrandLogo';

export const THEME_PALETTES: {
  id: ColorThemeId;
  name: string;
  lightSurface: string;
  darkSurface: string;
  accent: string;
}[] = [
  { id: 'zinc', name: 'MutuCode', lightSurface: '#f5f5f7', darkSurface: '#141418', accent: '#4c82fb' },
  { id: 'ocean', name: 'Ocean', lightSurface: '#eef5fc', darkSurface: '#101b2b', accent: '#38bdf8' },
  { id: 'grove', name: 'Grove', lightSurface: '#eff6f1', darkSurface: '#131e18', accent: '#10b981' },
  { id: 'ember', name: 'Ember', lightSurface: '#f6efe9', darkSurface: '#1e1611', accent: '#f97316' },
  { id: 'iris', name: 'Iris', lightSurface: '#f3f0fc', darkSurface: '#171424', accent: '#8b5cf6' },
  { id: 'rose', name: 'Rose', lightSurface: '#f9eff4', darkSurface: '#20141c', accent: '#ec4899' },
];

function MiniWindow({ dark }: { dark: boolean }) {
  return (
    <div
      className={cn(
        'flex h-full w-full overflow-hidden rounded-[6px]',
        dark ? 'bg-[#0d0d10]' : 'bg-[#fbfbfc]',
      )}
    >
      <div
        className={cn(
          'flex w-[28%] flex-col gap-1.5 border-r p-2',
          dark ? 'border-white/[0.06] bg-[#141418]' : 'border-black/[0.06] bg-[#f1f1f4]',
        )}
      >
        <div className={cn('h-1.5 w-8 rounded-full', dark ? 'bg-white/20' : 'bg-black/18')} />
        <div className={cn('h-1 w-full rounded-full', dark ? 'bg-white/10' : 'bg-black/8')} />
        <div className={cn('h-1 w-4/5 rounded-full', dark ? 'bg-white/10' : 'bg-black/8')} />
      </div>
      <div className="flex flex-1 flex-col justify-between p-2.5">
        <div className="space-y-1.5">
          <div className={cn('h-1.5 w-3/5 rounded-full', dark ? 'bg-white/18' : 'bg-black/15')} />
          <div className={cn('h-1 w-4/5 rounded-full', dark ? 'bg-white/10' : 'bg-black/9')} />
          <div className={cn('h-1 w-2/3 rounded-full', dark ? 'bg-white/8' : 'bg-black/7')} />
        </div>
        <div
          className={cn(
            'h-3.5 w-full rounded border',
            dark ? 'border-white/[0.08] bg-[#16161b]' : 'border-black/[0.08] bg-white',
          )}
        />
      </div>
    </div>
  );
}

export function ColorSchemeCard({
  mode,
  label,
  active,
  onSelect,
}: {
  mode: ThemeMode;
  label: string;
  active: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onSelect}
      className={cn(
        'group flex flex-col rounded-xl bg-[var(--card)] p-1.5 text-left transition-all',
        active
          ? 'shadow-[0_0_0_1.5px_var(--ring-accent)]'
          : 'shadow-[var(--shadow-card)] hover:shadow-[var(--shadow-card-hover)]',
      )}
    >
      <div className="relative h-[78px] w-full overflow-hidden rounded-[6px] shadow-[inset_0_0_0_1px_var(--border)]">
        {mode === 'system' ? (
          <>
            <div className="absolute inset-0">
              <MiniWindow dark />
            </div>
            <div className="absolute inset-0" style={{ clipPath: 'inset(0 50% 0 0)' }}>
              <MiniWindow dark={false} />
            </div>
            <div className="pointer-events-none absolute inset-y-0 left-1/2 w-px bg-black/15" />
          </>
        ) : (
          <MiniWindow dark={mode === 'dark'} />
        )}
      </div>
      <div className="flex items-center justify-between px-1.5 pt-2 pb-0.5">
        <span
          className={cn(
            'text-[12px] font-medium',
            active ? 'text-[var(--foreground)]' : 'text-[var(--muted-foreground)] group-hover:text-[var(--foreground)]',
          )}
        >
          {label}
        </span>
        {active && <Check size={12} className="text-[var(--ring-accent)]" />}
      </div>
    </button>
  );
}

export function PaletteSwatchCard({
  palette,
  active,
  onSelect,
}: {
  palette: (typeof THEME_PALETTES)[number];
  active: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onSelect}
      className={cn(
        'group flex items-center justify-between gap-2.5 rounded-xl bg-[var(--card)] px-3 py-2.5 text-left transition-all',
        active
          ? 'shadow-[0_0_0_1.5px_var(--ring-accent)]'
          : 'shadow-[var(--shadow-card)] hover:shadow-[var(--shadow-card-hover)]',
      )}
    >
      <div className="flex items-center gap-2.5">
        {/* Crisp architectural dual-surface swatch */}
        <span className="relative flex h-6 w-10 shrink-0 overflow-hidden rounded-md shadow-[inset_0_0_0_1px_var(--border-strong)]">
          <span className="h-full w-1/2" style={{ background: palette.lightSurface }} />
          <span className="h-full w-1/2" style={{ background: palette.darkSurface }} />
          <span
            className="absolute right-1 bottom-1 h-2 w-2 rounded-full ring-1 ring-black/20"
            style={{ background: palette.accent }}
          />
        </span>
        <span className="text-[12.5px] font-medium tracking-[-0.01em] text-[var(--foreground)]">
          {palette.name}
        </span>
      </div>
      {active && <Check size={13} className="shrink-0 text-[var(--ring-accent)]" />}
    </button>
  );
}

export function CanvasGridCard({
  variant,
  label,
  active,
  onSelect,
}: {
  variant: AppSettings['canvasBackground'];
  label: string;
  active: boolean;
  onSelect: () => void;
}) {
  const patternStyle: CSSProperties =
    variant === 'dots'
      ? {
          backgroundImage: 'radial-gradient(var(--muted-foreground) 0.9px, transparent 0.9px)',
          backgroundSize: '12px 12px',
        }
      : variant === 'lines'
      ? {
          backgroundImage:
            'linear-gradient(to right, var(--border-strong) 1px, transparent 1px), linear-gradient(to bottom, var(--border-strong) 1px, transparent 1px)',
          backgroundSize: '16px 16px',
        }
      : {};

  return (
    <button
      type="button"
      onClick={onSelect}
      className={cn(
        'group flex flex-col rounded-xl bg-[var(--card)] p-1.5 text-left transition-all',
        active
          ? 'shadow-[0_0_0_1.5px_var(--ring-accent)]'
          : 'shadow-[var(--shadow-card)] hover:shadow-[var(--shadow-card-hover)]',
      )}
    >
      <div className="relative flex h-[54px] w-full items-center justify-center overflow-hidden rounded-[6px] bg-[var(--background)] shadow-[inset_0_0_0_1px_var(--border)]">
        <div className="absolute inset-0 opacity-45" style={patternStyle} />
        <div className="relative z-10 flex items-center gap-2">
          <div className="h-4 w-9 rounded bg-[var(--card)] shadow-[var(--shadow-card)]" />
          <div className="h-px w-4 bg-[var(--muted-foreground)]/45" />
          <div className="h-4 w-9 rounded bg-[var(--card)] shadow-[var(--shadow-card)]" />
        </div>
      </div>
      <div className="flex items-center justify-between px-1.5 pt-1.5 pb-0.5">
        <span
          className={cn(
            'text-[12px] font-medium',
            active ? 'text-[var(--foreground)]' : 'text-[var(--muted-foreground)] group-hover:text-[var(--foreground)]',
          )}
        >
          {label}
        </span>
        {active && <Check size={12} className="text-[var(--ring-accent)]" />}
      </div>
    </button>
  );
}

export function AppIconCard({
  iconId,
  label,
  tag,
  active,
  onSelect,
}: {
  iconId: AppIconId;
  label: string;
  tag: string;
  active: boolean;
  onSelect: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onSelect}
      className={cn(
        'group flex items-center justify-between gap-2.5 rounded-xl bg-[var(--card)] px-3 py-2.5 text-left transition-all',
        active
          ? 'shadow-[0_0_0_1.5px_var(--ring-accent)]'
          : 'shadow-[var(--shadow-card)] hover:shadow-[var(--shadow-card-hover)]',
      )}
    >
      <div className="flex min-w-0 items-center gap-2.5">
        <BrandLogo iconId={iconId} size={32} className="rounded-[8px] shadow-xs" />
        <div className="min-w-0">
          <div className="truncate text-[12.5px] font-medium tracking-[-0.01em] text-[var(--foreground)]">
            {label}
          </div>
          <div className="truncate font-mono text-[10.5px] text-[var(--muted-foreground)]/80">
            {tag}
          </div>
        </div>
      </div>
      {active && <Check size={13} className="shrink-0 text-[var(--ring-accent)]" />}
    </button>
  );
}
