import type { ButtonHTMLAttributes, ReactNode } from 'react';
import { Loader2 } from 'lucide-react';

export type ButtonVariant =
  | 'primary'
  | 'secondary'
  | 'success'
  | 'warning'
  | 'danger'
  | 'ghost';

export type ButtonSize = 'sm' | 'md';

export interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant;
  size?: ButtonSize;
  loading?: boolean;
  icon?: ReactNode;
}

const VARIANT_CLASSES: Record<ButtonVariant, string> = {
  primary:
    'bg-brand-primary text-brand-primary-fg border-transparent hover:bg-brand-primary-hover',
  secondary:
    'bg-bg-surface text-text-primary border-border-strong hover:bg-bg-hover',
  success:
    'bg-tint-success text-status-success border-status-success/35 hover:border-status-success/60',
  warning:
    'bg-tint-warning text-status-warning border-status-warning/35 hover:border-status-warning/60',
  danger:
    'bg-tint-danger text-status-danger border-status-danger/35 hover:border-status-danger/60',
  ghost:
    'bg-transparent text-text-secondary border-transparent hover:bg-bg-hover hover:text-text-primary',
};

const SIZE_CLASSES: Record<ButtonSize, string> = {
  sm: 'px-2.5 py-1 text-[0.78rem] rounded-[0.45rem]',
  md: 'px-3.5 py-1.5 text-[0.83rem] rounded-[0.55rem]',
};

export function Button({
  variant = 'secondary',
  size = 'md',
  loading = false,
  icon,
  disabled,
  className = '',
  children,
  type = 'button',
  ...rest
}: ButtonProps) {
  return (
    <button
      type={type}
      disabled={disabled || loading}
      className={`inline-flex items-center justify-center gap-1.5 font-semibold whitespace-nowrap shrink-0 border transition-colors cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-2 focus-visible:outline-brand-primary ${VARIANT_CLASSES[variant]} ${SIZE_CLASSES[size]} ${className}`}
      {...rest}
    >
      {loading ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : icon}
      {children}
    </button>
  );
}
