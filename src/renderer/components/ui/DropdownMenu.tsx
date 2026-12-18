import * as RadixDropdown from '@radix-ui/react-dropdown-menu';
import type { ReactNode } from 'react';

export interface DropdownItem {
  id: string;
  label: string;
  danger?: boolean;
  onSelect: () => void;
}

interface DropdownMenuProps {
  trigger: ReactNode;
  items: DropdownItem[];
}

export function DropdownMenu({ trigger, items }: DropdownMenuProps) {
  return (
    <RadixDropdown.Root>
      <RadixDropdown.Trigger asChild>{trigger}</RadixDropdown.Trigger>
      <RadixDropdown.Portal>
        <RadixDropdown.Content
          sideOffset={4}
          align="end"
          className="z-50 min-w-[9rem] rounded-[0.5rem] bg-bg-surface border border-border-strong p-1 shadow-[var(--shadow-popover)]"
        >
          {items.map((item) => (
            <RadixDropdown.Item
              key={item.id}
              onSelect={item.onSelect}
              className={`px-2.5 py-1.5 rounded-[0.35rem] text-[0.82rem] cursor-pointer outline-none ${
                item.danger
                  ? 'text-status-danger hover:bg-tint-danger'
                  : 'text-text-primary hover:bg-bg-elevated'
              }`}
            >
              {item.label}
            </RadixDropdown.Item>
          ))}
        </RadixDropdown.Content>
      </RadixDropdown.Portal>
    </RadixDropdown.Root>
  );
}
