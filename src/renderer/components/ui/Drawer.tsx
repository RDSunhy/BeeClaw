import type { ReactNode, RefObject, UIEventHandler } from 'react';

interface DrawerProps {
  open: boolean;
  wide?: boolean;
  scrollRef?: RefObject<HTMLElement | null>;
  onScroll?: UIEventHandler<HTMLElement>;
  children: ReactNode;
}

/** D22: Right slide-over drawer covering TaskPanel while keeping ChatPane visible and interactive. */
export function Drawer({ open, wide = false, scrollRef, onScroll, children }: DrawerProps) {
  if (!open) return null;
  return (
    <aside
      ref={scrollRef}
      onScroll={onScroll}
      data-testid="requirement-drawer"
      className={`absolute top-0 right-0 bottom-0 z-30 bg-bg-surface border-l border-border-strong shadow-[var(--shadow-drawer)] flex flex-col p-4 gap-3 overflow-hidden ${
        wide ? 'w-[44rem]' : 'w-[39rem]'
      } max-w-[62vw]`}
    >
      {children}
    </aside>
  );
}
