import * as RadixDialog from '@radix-ui/react-dialog';
import { X } from 'lucide-react';
import type { ReactNode } from 'react';

export interface DialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: string;
  children: ReactNode;
  footer?: ReactNode;
  maxWidthClass?: string;
}

export function Dialog({
  open,
  onOpenChange,
  title,
  description,
  children,
  footer,
  maxWidthClass = 'max-w-[34rem]',
}: DialogProps) {
  return (
    <RadixDialog.Root open={open} onOpenChange={onOpenChange}>
      <RadixDialog.Portal>
        <RadixDialog.Overlay className="fixed inset-0 z-50 bg-black/55 backdrop-blur-[1px]" />
        <RadixDialog.Content
          onEscapeKeyDown={(e) => {
            e.preventDefault();
            onOpenChange(false);
          }}
          className={`fixed left-1/2 top-1/2 z-50 w-[92vw] ${maxWidthClass} -translate-x-1/2 -translate-y-1/2 rounded-[0.875rem] bg-bg-surface border border-border-strong p-5 shadow-[var(--shadow-modal)] focus:outline-none`}
        >
          <div className="flex items-start justify-between gap-3 mb-3">
            <div>
              <RadixDialog.Title className="text-[1.02rem] font-bold text-text-primary m-0">
                {title}
              </RadixDialog.Title>
              {description ? (
                <RadixDialog.Description className="text-[0.82rem] text-text-secondary mt-1">
                  {description}
                </RadixDialog.Description>
              ) : null}
            </div>
            <RadixDialog.Close asChild>
              <button
                type="button"
                aria-label="关闭"
                className="p-1 rounded-[0.35rem] text-text-muted hover:text-text-primary hover:bg-bg-elevated cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </RadixDialog.Close>
          </div>
          <div className="max-h-[70vh] overflow-y-auto">{children}</div>
          {footer ? (
            <div className="mt-4 pt-3 border-t border-border-subtle flex items-center justify-end gap-2">
              {footer}
            </div>
          ) : null}
        </RadixDialog.Content>
      </RadixDialog.Portal>
    </RadixDialog.Root>
  );
}
