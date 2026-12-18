import { useEffect, useRef, useState, type ReactNode } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';

interface CollapsibleBlockProps {
  title: string;
  badge?: ReactNode;
  defaultOpen?: boolean;
  tone?: 'neutral' | 'danger' | 'info';
  children: ReactNode;
  autoScrollContent?: boolean;
}

const TONE_BORDER: Record<NonNullable<CollapsibleBlockProps['tone']>, string> = {
  neutral: 'border-border-subtle bg-bg-elevated',
  danger: 'border-status-danger bg-tint-danger',
  info: 'border-status-info/40 bg-tint-info',
};

export function CollapsibleBlock({
  title,
  badge,
  defaultOpen = false,
  tone = 'neutral',
  children,
  autoScrollContent = false,
}: CollapsibleBlockProps) {
  const [open, setOpen] = useState(defaultOpen);
  const [pinnedToBottom, setPinnedToBottom] = useState(true);
  const bodyRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open || !autoScrollContent || !pinnedToBottom || !bodyRef.current) return;
    bodyRef.current.scrollTop = bodyRef.current.scrollHeight;
  }, [children, open, autoScrollContent, pinnedToBottom]);

  function handleScroll() {
    const el = bodyRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    setPinnedToBottom(distance < 24);
  }

  return (
    <div className={`rounded-[0.45rem] border ${TONE_BORDER[tone]}`}>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className="w-full flex items-center justify-between gap-2 px-3 py-1.5 text-left text-[0.8rem] text-text-secondary hover:text-text-primary cursor-pointer"
      >
        <span className="flex items-center gap-1.5 min-w-0 font-medium">
          {open ? <ChevronDown className="w-3.5 h-3.5 shrink-0" /> : <ChevronRight className="w-3.5 h-3.5 shrink-0" />}
          <span className="truncate">{title}</span>
        </span>
        {badge ? <span className="shrink-0">{badge}</span> : null}
      </button>
      {open ? (
        <div
          ref={bodyRef}
          onScroll={autoScrollContent ? handleScroll : undefined}
          className="px-3 pb-2.5 pt-1 border-t border-border-subtle max-h-[18rem] overflow-y-auto text-[0.8rem] text-text-secondary relative"
        >
          {children}
          {autoScrollContent && !pinnedToBottom ? (
            <button
              type="button"
              onClick={() => {
                if (bodyRef.current) {
                  bodyRef.current.scrollTop = bodyRef.current.scrollHeight;
                  setPinnedToBottom(true);
                }
              }}
              className="sticky bottom-1 float-right px-2 py-0.5 rounded-[0.35rem] bg-brand-primary text-brand-primary-fg text-[0.72rem] cursor-pointer"
            >
              ↓ 回到最新
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
