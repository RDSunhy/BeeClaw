import { ChevronRight, Download, FileText } from 'lucide-react';

export interface ArtifactBlockProps {
  title: string;
  subtitle?: string;
  onOpen: () => void;
  onExport?: () => void;
  exporting?: boolean;
  openLabel?: string;
  exportLabel?: string;
  testId?: string;
  openTestId?: string;
  exportTestId?: string;
  compact?: boolean;
  className?: string;
}

/** Claude Artifacts style deliverable block for stage delivery, timeline, and drawer cards. */
export function ArtifactBlock({
  title,
  subtitle,
  onOpen,
  onExport,
  exporting = false,
  openLabel,
  exportLabel = '导出',
  testId,
  openTestId,
  exportTestId,
  compact = false,
  className = '',
}: ArtifactBlockProps) {
  return (
    <div
      data-testid={testId}
      className={`group flex items-center justify-between gap-2.5 rounded-[0.75rem] border border-border-strong bg-bg-surface hover:border-text-muted hover:bg-bg-elevated shadow-artifact transition-all ${
        compact ? 'px-2.5 py-2' : 'px-3 py-2.5'
      } ${className}`}
    >
      <button
        type="button"
        data-testid={openTestId}
        onClick={onOpen}
        title={openLabel ? `${openLabel}：${title}` : `打开文档：${title}`}
        className="flex items-center gap-2.5 min-w-0 flex-1 text-left cursor-pointer focus-visible:outline-none"
      >
        <span
          className={`rounded-[0.5rem] bg-bg-inset border border-border-subtle flex items-center justify-center text-text-secondary shrink-0 group-hover:text-text-primary transition-colors ${
            compact ? 'w-7 h-7' : 'w-8 h-8'
          }`}
        >
          <FileText className="w-4 h-4" />
        </span>
        <span className="min-w-0 flex-1 flex flex-col">
          <span className="text-[0.83rem] font-semibold text-text-primary truncate">{title}</span>
          {subtitle ? (
            <span className="text-[0.73rem] text-text-muted truncate">{subtitle}</span>
          ) : null}
        </span>
      </button>

      <div className="flex items-center gap-1 shrink-0">
        {onExport ? (
          <button
            type="button"
            data-testid={exportTestId}
            disabled={exporting}
            onClick={(e) => {
              e.stopPropagation();
              onExport();
            }}
            title={exportLabel}
            aria-label={exportLabel}
            className="inline-flex items-center gap-1 px-2 py-1 rounded-[0.45rem] text-[0.74rem] text-text-secondary hover:text-text-primary hover:bg-bg-hover border border-transparent hover:border-border-subtle whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
          >
            <Download className="w-3.5 h-3.5 shrink-0" />
            <span>{exporting ? '导出中...' : exportLabel}</span>
          </button>
        ) : null}
        <button
          type="button"
          onClick={onOpen}
          aria-label="阅读文档"
          className="p-1 rounded-[0.4rem] text-text-muted group-hover:text-text-primary cursor-pointer"
        >
          <ChevronRight className="w-4 h-4" />
        </button>
      </div>
    </div>
  );
}
