import { useState } from 'react';
import { Check, ChevronDown } from 'lucide-react';
import { cn } from '../../lib/cn';
import { Popover, PopoverContent, PopoverTrigger } from './popover';

export function SelectMenu<T extends string>({
  value,
  options,
  onChange,
  minWidth = 148,
  align = 'end',
}: {
  value: T;
  options: { value: T; label: string }[];
  onChange: (v: T) => void;
  minWidth?: number;
  align?: 'start' | 'center' | 'end';
}) {
  const [open, setOpen] = useState(false);
  const active = options.find((o) => o.value === value) ?? options[0];

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          style={{ minWidth }}
          className={cn(
            'inline-flex h-7 items-center justify-between gap-2 rounded-md px-2.5 text-[12px] font-medium text-[var(--foreground)] transition-colors',
            'bg-[var(--foreground)]/[0.045] hover:bg-[var(--foreground)]/[0.08] shadow-[inset_0_0_0_1px_var(--border)]',
          )}
        >
          <span className="truncate">{active?.label ?? value}</span>
          <ChevronDown size={12} className="shrink-0 text-[var(--muted-foreground)]" />
        </button>
      </PopoverTrigger>
      <PopoverContent align={align} sideOffset={5} className="min-w-[176px] rounded-lg p-1">
        {options.map((opt) => {
          const isSelected = opt.value === value;
          return (
            <button
              key={opt.value}
              type="button"
              onClick={() => {
                onChange(opt.value);
                setOpen(false);
              }}
              className={cn(
                'flex h-7 w-full items-center justify-between gap-2 rounded-md px-2 text-left text-[12px] transition-colors',
                isSelected
                  ? 'bg-[var(--foreground)]/[0.08] font-medium text-[var(--foreground)]'
                  : 'text-[var(--muted-foreground)] hover:bg-[var(--foreground)]/[0.05] hover:text-[var(--foreground)]',
              )}
            >
              <span className="truncate">{opt.label}</span>
              {isSelected && <Check size={12} className="shrink-0 text-[var(--ring-accent)]" />}
            </button>
          );
        })}
      </PopoverContent>
    </Popover>
  );
}
