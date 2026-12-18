import type { InputHTMLAttributes, TextareaHTMLAttributes } from 'react';

export function Input({ className = '', ...rest }: InputHTMLAttributes<HTMLInputElement>) {
  return (
    <input
      className={`w-full rounded-[0.5rem] bg-bg-surface border border-border-strong px-2.5 py-1.5 text-[0.84rem] text-text-primary placeholder:text-text-muted focus:outline-none focus:border-brand-primary ${className}`}
      {...rest}
    />
  );
}

export function Textarea({
  className = '',
  ...rest
}: TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return (
    <textarea
      className={`w-full rounded-[0.5rem] bg-bg-surface border border-border-strong px-2.5 py-1.5 text-[0.84rem] text-text-primary placeholder:text-text-muted focus:outline-none focus:border-brand-primary ${className}`}
      {...rest}
    />
  );
}
