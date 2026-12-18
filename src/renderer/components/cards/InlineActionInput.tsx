import type { KeyboardEvent } from 'react';
import { Input } from '@renderer/components/ui/Input';
import { useImeCompositionGuard } from '@renderer/utils/ime';

interface InlineActionInputProps {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  disabled?: boolean;
  onSubmit?: () => void;
  ariaLabel?: string;
  testId?: string;
}

/** D61 / V12.2-04: Shared inline input ONLY mounted inside CARD-02, CARD-03, CARD-05, and CARD-06 with dual IME guard. */
export function InlineActionInput({
  value,
  onChange,
  placeholder,
  disabled = false,
  onSubmit,
  ariaLabel,
  testId,
}: InlineActionInputProps) {
  const ime = useImeCompositionGuard<HTMLInputElement>();

  function handleKeyDown(e: KeyboardEvent<HTMLInputElement>) {
    if (ime.isComposingEvent(e)) return;
    if (e.key === 'Enter' && !e.shiftKey && onSubmit && !disabled) {
      e.preventDefault();
      onSubmit();
    }
  }

  return (
    <Input
      data-testid={testId}
      value={value}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={handleKeyDown}
      onCompositionStart={ime.onCompositionStart}
      onCompositionEnd={ime.onCompositionEnd}
      placeholder={placeholder}
      aria-label={ariaLabel ?? placeholder}
    />
  );
}
