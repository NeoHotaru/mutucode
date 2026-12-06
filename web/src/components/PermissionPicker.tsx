import { useState } from 'react';
import { Check, ChevronDown, Eye, ShieldAlert, ShieldCheck } from 'lucide-react';
import type { PermissionMode } from '../../../shared/types';
import { useI18n } from '../i18n';
import type { I18nKey } from '../i18n';
import { cn } from '../lib/cn';
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover';

const MODES: ReadonlyArray<{
  id: PermissionMode;
  labelKey: I18nKey;
  descKey: I18nKey;
  Icon: typeof Eye;
}> = [
  { id: 'plan', labelKey: 'permPlan', descKey: 'permPlanDesc', Icon: Eye },
  { id: 'workspace', labelKey: 'permWorkspace', descKey: 'permWorkspaceDesc', Icon: ShieldCheck },
  { id: 'full', labelKey: 'permFull', descKey: 'permFullDesc', Icon: ShieldAlert },
];

interface Props {
  value: PermissionMode;
  disabled?: boolean;
  placement?: 'up' | 'down';
  onChange: (next: PermissionMode) => void;
}

export function PermissionPicker({ value, disabled, placement = 'up', onChange }: Props) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const current = MODES.find((m) => m.id === value) ?? MODES[1];
  const CurrentIcon = current.Icon;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          disabled={disabled}
          title={t('permissionLevel')}
          className={cn(
            'inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-[11.5px] font-medium transition-colors outline-none disabled:opacity-45',
            value === 'full'
              ? 'bg-[var(--warning)]/12 text-[var(--warning)] hover:bg-[var(--warning)]/18'
              : open
              ? 'bg-[var(--foreground)]/[0.08] text-[var(--foreground)]'
              : 'bg-transparent text-[var(--muted-foreground)] hover:bg-[var(--foreground)]/[0.05] hover:text-[var(--foreground)]',
          )}
        >
          <CurrentIcon size={13} className="shrink-0" />
          <span>{t(current.labelKey)}</span>
          <ChevronDown
            size={12}
            className={cn('shrink-0 opacity-70 transition-transform duration-150', open && 'rotate-180')}
          />
        </button>
      </PopoverTrigger>

      <PopoverContent
        side={placement === 'down' ? 'bottom' : 'top'}
        align="end"
        sideOffset={8}
        onEscapeKeyDown={(e) => e.stopPropagation()}
        className="w-[264px] p-1.5"
      >
        <div className="px-2 py-1 text-[11px] font-medium text-[var(--muted-foreground)]">
          {t('permissionLevel')}
        </div>
        <div className="space-y-0.5">
          {MODES.map(({ id, labelKey, descKey, Icon }) => {
            const active = value === id;
            const isDanger = id === 'full';
            return (
              <button
                key={id}
                type="button"
                onClick={() => {
                  onChange(id);
                  setOpen(false);
                }}
                className={cn(
                  'flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors',
                  active ? 'bg-[var(--accent)]' : 'hover:bg-[var(--secondary)]',
                )}
              >
                <Icon
                  size={14}
                  className={cn(
                    'mt-0.5 shrink-0',
                    isDanger
                      ? 'text-[var(--warning)]'
                      : active
                      ? 'text-[var(--foreground)]'
                      : 'text-[var(--muted-foreground)]',
                  )}
                />
                <div className="min-w-0 flex-1">
                  <div
                    className={cn(
                      'text-[12.5px] font-medium leading-tight',
                      isDanger ? 'text-[var(--warning)]' : 'text-[var(--foreground)]',
                    )}
                  >
                    {t(labelKey)}
                  </div>
                  <div className="mt-0.5 text-[11px] leading-snug text-[var(--muted-foreground)]">
                    {t(descKey)}
                  </div>
                </div>
                {active && <Check size={13} className="mt-0.5 shrink-0 text-[var(--foreground)]" />}
              </button>
            );
          })}
        </div>
      </PopoverContent>
    </Popover>
  );
}
