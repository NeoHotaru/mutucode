import { forwardRef } from 'react';
import type { ButtonHTMLAttributes } from 'react';
import { cn } from '../../lib/cn';

export type ButtonVariant = 'ghost' | 'subtle' | 'primary' | 'danger';
export type ButtonSize = 'xs' | 'sm' | 'md';

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  active?: boolean;
}

const VARIANT_CLS: Record<ButtonVariant, string> = {
  ghost:
    'bg-transparent text-[var(--muted-foreground)] hover:bg-[var(--foreground)]/[0.06] hover:text-[var(--foreground)]',
  subtle:
    'bg-[var(--secondary)]/75 text-[var(--foreground)] hover:bg-[var(--accent)] shadow-[inset_0_0_0_1px_var(--border)]',
  primary:
    'bg-[var(--primary)] text-[var(--primary-foreground)] hover:opacity-90 shadow-[0_1px_2px_rgba(0,0,0,0.18)]',
  danger:
    'bg-[var(--destructive)]/10 text-[var(--destructive)] hover:bg-[var(--destructive)]/18',
};

const SIZE_CLS: Record<ButtonSize, string> = {
  xs: 'h-6 px-2 text-[11.5px] gap-1 rounded-md',
  sm: 'h-7 px-2.5 text-[12px] gap-1.5 rounded-md',
  md: 'h-8 px-3 text-[12.5px] gap-1.5 rounded-lg',
};

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = 'ghost', size = 'sm', active = false, className, type = 'button', ...props },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      className={cn(
        'inline-flex shrink-0 items-center justify-center font-medium transition-colors duration-150 select-none disabled:opacity-40',
        VARIANT_CLS[variant],
        SIZE_CLS[size],
        active && 'bg-[var(--foreground)]/[0.08] text-[var(--foreground)]',
        className,
      )}
      {...props}
    />
  );
});

interface IconButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  size?: ButtonSize;
  active?: boolean;
  tone?: 'default' | 'danger';
}

const ICON_SIZE_CLS: Record<ButtonSize, string> = {
  xs: 'h-6 w-6 rounded-md',
  sm: 'h-7 w-7 rounded-md',
  md: 'h-8 w-8 rounded-lg',
};

export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  { size = 'sm', active = false, tone = 'default', className, type = 'button', ...props },
  ref,
) {
  return (
    <button
      ref={ref}
      type={type}
      className={cn(
        'grid shrink-0 place-items-center transition-colors duration-150 select-none disabled:opacity-35',
        tone === 'danger'
          ? 'text-[var(--muted-foreground)] hover:bg-[var(--destructive)]/12 hover:text-[var(--destructive)]'
          : 'text-[var(--muted-foreground)] hover:bg-[var(--foreground)]/[0.06] hover:text-[var(--foreground)]',
        active && 'bg-[var(--foreground)]/[0.09] text-[var(--foreground)]',
        ICON_SIZE_CLS[size],
        className,
      )}
      {...props}
    />
  );
});
