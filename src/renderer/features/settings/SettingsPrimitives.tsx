import type { ReactNode } from 'react';

interface SettingsPageHeaderProps {
  title: string;
  description: string;
  actions?: ReactNode;
}

export function SettingsPageHeader({ title, description, actions }: SettingsPageHeaderProps) {
  return (
    <div className="flex items-start justify-between gap-4 flex-wrap">
      <div className="min-w-0 flex-1">
        <h2 className="m-0 text-[1.2rem] font-semibold tracking-tight text-text-primary">
          {title}
        </h2>
        <p className="m-0 mt-1 text-[0.82rem] text-text-muted">{description}</p>
      </div>
      {actions ? <div className="flex items-center gap-2 shrink-0 flex-wrap">{actions}</div> : null}
    </div>
  );
}

interface SettingGroupProps {
  title?: string;
  headerRight?: ReactNode;
  children: ReactNode;
  testId?: string;
}

export function SettingGroup({ title, headerRight, children, testId }: SettingGroupProps) {
  return (
    <section data-testid={testId} className="flex flex-col gap-2">
      {title || headerRight ? (
        <div className="flex items-center justify-between gap-2 px-0.5">
          {title ? (
            <h3 className="m-0 text-[0.78rem] font-semibold text-text-secondary">{title}</h3>
          ) : (
            <span />
          )}
          {headerRight ? <div className="flex items-center gap-2 shrink-0">{headerRight}</div> : null}
        </div>
      ) : null}
      <div className="rounded-[0.875rem] bg-bg-elevated border border-border-subtle overflow-hidden divide-y divide-border-subtle">
        {children}
      </div>
    </section>
  );
}

interface SettingRowProps {
  title?: ReactNode;
  help?: ReactNode;
  right?: ReactNode;
  children?: ReactNode;
  column?: boolean;
  testId?: string;
  className?: string;
}

export function SettingRow({
  title,
  help,
  right,
  children,
  column = false,
  testId,
  className = '',
}: SettingRowProps) {
  if (column) {
    return (
      <div
        data-testid={testId}
        className={`px-[1.1rem] py-[0.9rem] flex flex-col items-stretch gap-2.5 ${className}`}
      >
        {title || help || right ? (
          <div className="flex items-center justify-between gap-4 flex-wrap">
            <div className="min-w-0 flex-1">
              {title ? (
                <div className="text-[0.86rem] font-medium text-text-primary">{title}</div>
              ) : null}
              {help ? <div className="text-[0.76rem] text-text-muted mt-0.5">{help}</div> : null}
            </div>
            {right ? <div className="flex items-center gap-2 shrink-0">{right}</div> : null}
          </div>
        ) : null}
        {children}
      </div>
    );
  }

  return (
    <div
      data-testid={testId}
      className={`px-[1.1rem] py-[0.9rem] flex items-center justify-between gap-5 ${className}`}
    >
      <div className="min-w-0 flex-1">
        {title ? (
          <div className="text-[0.86rem] font-medium text-text-primary">{title}</div>
        ) : null}
        {help ? <div className="text-[0.76rem] text-text-muted mt-0.5">{help}</div> : null}
      </div>
      {right || children ? (
        <div className="flex items-center gap-2 shrink-0">{right ?? children}</div>
      ) : null}
    </div>
  );
}

export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
  testId?: string;
}

interface SegmentedControlProps<T extends string> {
  value: T;
  onValueChange: (value: T) => void;
  options: Array<SegmentedOption<T>>;
  testId?: string;
  ariaLabel?: string;
  className?: string;
}

export function SegmentedControl<T extends string>({
  value,
  onValueChange,
  options,
  testId,
  ariaLabel,
  className = '',
}: SegmentedControlProps<T>) {
  return (
    <div
      role="group"
      aria-label={ariaLabel}
      data-testid={testId}
      className={`inline-flex p-[0.18rem] rounded-[0.5rem] bg-bg-inset border border-border-subtle gap-0.5 shrink-0 ${className}`}
    >
      {options.map((opt) => {
        const active = value === opt.value;
        return (
          <button
            key={opt.value}
            type="button"
            data-testid={opt.testId}
            aria-pressed={active}
            onClick={() => onValueChange(opt.value)}
            className={`px-3 py-[0.3rem] rounded-[0.38rem] text-[0.78rem] whitespace-nowrap shrink-0 cursor-pointer transition-all ${
              active
                ? 'bg-bg-surface text-text-primary font-semibold shadow-artifact'
                : 'text-text-secondary hover:text-text-primary'
            }`}
          >
            {opt.label}
          </button>
        );
      })}
    </div>
  );
}
