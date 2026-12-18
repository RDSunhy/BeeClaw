import type { ReactNode } from 'react';
import { useOverlayStore } from '@renderer/stores/use-overlay-store';
import { X } from 'lucide-react';

interface PanelBannerProps {
  tone: 'danger' | 'warning' | 'info' | 'neutral';
  children: ReactNode;
  actions?: ReactNode;
  className?: string;
}

const BANNER_CLASSES: Record<PanelBannerProps['tone'], string> = {
  danger: 'bg-tint-danger border-status-danger/30 text-status-danger',
  warning: 'bg-tint-warning border-status-warning/30 text-status-warning',
  info: 'bg-brand-primary-tint border-brand-primary/25 text-brand-primary',
  neutral: 'bg-bg-elevated border-border-subtle text-text-secondary',
};

export function PanelBanner({
  tone,
  children,
  actions,
  className = '',
}: PanelBannerProps) {
  return (
    <div
      className={`rounded-[0.65rem] border px-3 py-2 flex items-center justify-between gap-2.5 flex-wrap text-[0.82rem] ${BANNER_CLASSES[tone]} ${className}`}
    >
      <div className="min-w-0 flex-1 text-text-primary">{children}</div>
      {actions ? <div className="flex items-center gap-1.5 shrink-0">{actions}</div> : null}
    </div>
  );
}

const TOAST_CLASSES = {
  info: 'bg-bg-surface border-status-info text-text-primary',
  success: 'bg-bg-surface border-status-success text-text-primary',
  warning: 'bg-bg-surface border-status-warning text-text-primary',
  danger: 'bg-tint-danger border-status-danger text-status-danger',
};

export function ToastContainer() {
  const toasts = useOverlayStore((s) => s.toastQueue);
  const dismiss = useOverlayStore((s) => s.dismissToast);
  if (toasts.length === 0) return null;

  return (
    <div
      aria-live="polite"
      className="fixed bottom-4 right-4 z-[60] flex flex-col gap-2 max-w-[26rem]"
    >
      {toasts.map((toast) => (
        <div
          key={toast.id}
          className={`flex items-center justify-between gap-3 rounded-[0.5rem] border px-3.5 py-2 text-[0.82rem] shadow-[var(--shadow-popover)] ${TOAST_CLASSES[toast.tone]}`}
        >
          <span>{toast.message}</span>
          <button
            type="button"
            aria-label="关闭提示"
            onClick={() => dismiss(toast.id)}
            className="text-text-muted hover:text-text-primary cursor-pointer"
          >
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      ))}
    </div>
  );
}
