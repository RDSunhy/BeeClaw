import * as RadixSelect from '@radix-ui/react-select';
import * as RadixSwitch from '@radix-ui/react-switch';
import * as RadixTabs from '@radix-ui/react-tabs';
import { Check, ChevronDown, ChevronUp } from 'lucide-react';

export interface SelectOption {
  value: string;
  label: string;
}

interface SelectProps {
  value: string;
  onValueChange: (val: string) => void;
  options: SelectOption[];
  placeholder?: string;
  ariaLabel?: string;
  disabled?: boolean;
  testId?: string;
  className?: string;
}

export function Select({
  value,
  onValueChange,
  options,
  placeholder = '请选择',
  ariaLabel,
  disabled = false,
  testId,
  className = '',
}: SelectProps) {
  return (
    <RadixSelect.Root value={value} onValueChange={onValueChange} disabled={disabled}>
      <RadixSelect.Trigger
        aria-label={ariaLabel}
        data-testid={testId}
        disabled={disabled}
        className={`inline-flex items-center justify-between gap-2 rounded-[0.5rem] bg-bg-surface border border-border-strong px-2.5 py-1.5 text-[0.84rem] text-text-primary whitespace-nowrap shrink-0 focus:outline-none focus:border-brand-primary cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed ${className}`}
      >
        <RadixSelect.Value placeholder={placeholder} />
        <RadixSelect.Icon>
          <ChevronDown className="w-3.5 h-3.5 text-text-muted shrink-0" />
        </RadixSelect.Icon>
      </RadixSelect.Trigger>
      <RadixSelect.Portal>
        <RadixSelect.Content
          position="popper"
          sideOffset={4}
          collisionPadding={8}
          className="z-50 flex flex-col min-w-[var(--radix-select-trigger-width)] max-h-[min(20rem,var(--radix-select-content-available-height))] overflow-hidden rounded-[0.45rem] bg-bg-surface border border-border-strong shadow-[var(--shadow-popover)]"
        >
          <RadixSelect.ScrollUpButton className="flex items-center justify-center gap-1 py-1 bg-bg-surface border-b border-border-subtle text-text-muted text-[0.72rem] cursor-default select-none shrink-0">
            <ChevronUp className="w-3.5 h-3.5" />
            <span>向上滚动查看更多</span>
          </RadixSelect.ScrollUpButton>
          <RadixSelect.Viewport className="p-1 flex-1 overflow-y-auto">
            {options.map((opt) => (
              <RadixSelect.Item
                key={opt.value}
                value={opt.value}
                className="flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-[0.32rem] text-[0.82rem] text-text-primary hover:bg-bg-elevated data-[highlighted]:bg-bg-elevated cursor-pointer outline-none"
              >
                <RadixSelect.ItemText>{opt.label}</RadixSelect.ItemText>
                <RadixSelect.ItemIndicator>
                  <Check className="w-3.5 h-3.5 text-brand-primary" />
                </RadixSelect.ItemIndicator>
              </RadixSelect.Item>
            ))}
          </RadixSelect.Viewport>
          <RadixSelect.ScrollDownButton className="flex items-center justify-center gap-1 py-1 bg-bg-surface border-t border-border-subtle text-text-muted text-[0.72rem] cursor-default select-none shrink-0">
            <ChevronDown className="w-3.5 h-3.5" />
            <span>向下滚动查看更多</span>
          </RadixSelect.ScrollDownButton>
        </RadixSelect.Content>
      </RadixSelect.Portal>
    </RadixSelect.Root>
  );
}

interface SwitchProps {
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
  ariaLabel?: string;
  disabled?: boolean;
}

export function Switch({
  checked,
  onCheckedChange,
  ariaLabel,
  disabled = false,
}: SwitchProps) {
  return (
    <RadixSwitch.Root
      checked={checked}
      onCheckedChange={onCheckedChange}
      aria-label={ariaLabel}
      disabled={disabled}
      className={`w-[2.4rem] h-[1.35rem] rounded-full relative transition-colors cursor-pointer disabled:opacity-50 ${
        checked ? 'bg-brand-primary' : 'bg-border-strong'
      }`}
    >
      <RadixSwitch.Thumb
        className={`block w-[1rem] h-[1rem] rounded-full transition-transform ${
          checked ? 'translate-x-[1.2rem] bg-brand-primary-fg' : 'translate-x-[0.2rem] bg-bg-surface'
        }`}
      />
    </RadixSwitch.Root>
  );
}

interface TabsProps<T extends string> {
  value: T;
  onValueChange: (val: T) => void;
  items: Array<{ value: T; label: string }>;
}

export function Tabs<T extends string>({ value, onValueChange, items }: TabsProps<T>) {
  return (
    <RadixTabs.Root value={value} onValueChange={(v) => onValueChange(v as T)}>
      <RadixTabs.List className="flex items-center gap-2 border-b border-border-subtle pb-2">
        {items.map((item) => (
          <RadixTabs.Trigger
            key={item.value}
            value={item.value}
            className={`px-2.5 py-1 rounded-[0.45rem] text-[0.84rem] font-semibold cursor-pointer transition-colors ${
              value === item.value
                ? 'bg-brand-primary-tint text-brand-primary'
                : 'text-text-secondary hover:text-text-primary hover:bg-bg-hover'
            }`}
          >
            {item.label}
          </RadixTabs.Trigger>
        ))}
      </RadixTabs.List>
    </RadixTabs.Root>
  );
}
