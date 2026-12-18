import type { KeyboardEvent, MouseEvent, ReactNode } from 'react';
import { ArrowUpRight } from 'lucide-react';

interface CardShellProps {
  tone?: 'primary' | 'warning' | 'danger' | 'neutral';
  resolved?: boolean;
  header?: ReactNode;
  onHeaderClick?: () => void;
  headerClickTitle?: string;
  children: ReactNode;
  footer?: ReactNode;
  className?: string;
  testId?: string;
}

const TONE_CLASSES: Record<NonNullable<CardShellProps['tone']>, string> = {
  primary: 'bg-bg-surface border-border-strong',
  warning: 'bg-bg-surface border-border-subtle border-l-[3px] border-l-status-warning',
  danger: 'bg-bg-surface border-border-subtle border-l-[3px] border-l-status-danger',
  neutral: 'bg-bg-elevated border-border-subtle',
};

export function CardShell({
  tone = 'primary',
  resolved = false,
  header,
  onHeaderClick,
  headerClickTitle = '点击打开右侧详情抽屉并定位此阶段',
  children,
  footer,
  className = '',
  testId,
}: CardShellProps) {
  function handleHeaderClick(e: MouseEvent<HTMLDivElement>) {
    if (!onHeaderClick) return;
    const interactive = (e.target as HTMLElement | null)?.closest(
      'button, a, input, select, textarea',
    );
    if (interactive) return;
    onHeaderClick();
  }

  function handleHeaderKeyDown(e: KeyboardEvent<HTMLDivElement>) {
    if (!onHeaderClick) return;
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const interactive = (e.target as HTMLElement | null)?.closest(
      'button, a, input, select, textarea',
    );
    if (interactive) return;
    e.preventDefault();
    onHeaderClick();
  }

  return (
    <div
      data-testid={testId}
      className={`rounded-[0.875rem] border p-4 flex flex-col gap-2.5 transition-opacity ${TONE_CLASSES[tone]} ${
        resolved ? 'opacity-65 border-border-subtle' : ''
      } ${className}`}
    >
      {header ? (
        onHeaderClick ? (
          <div
            role="button"
            tabIndex={0}
            title={headerClickTitle}
            data-testid={testId ? `${testId}-header` : undefined}
            onClick={handleHeaderClick}
            onKeyDown={handleHeaderKeyDown}
            className="flex items-center justify-between gap-2 flex-wrap cursor-pointer group rounded-[0.45rem] -mx-1.5 -mt-1 px-1.5 py-1 hover:bg-bg-surface/75 transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-brand-primary"
          >
            {header}
            <ArrowUpRight className="w-3.5 h-3.5 text-text-muted group-hover:text-brand-primary shrink-0 transition-colors" />
          </div>
        ) : (
          <div className="flex items-center justify-between gap-2 flex-wrap">{header}</div>
        )
      ) : null}
      <div className="flex flex-col gap-2">{children}</div>
      {footer ? <div className="flex items-center justify-end gap-2 flex-wrap pt-1">{footer}</div> : null}
    </div>
  );
}
