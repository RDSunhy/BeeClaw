import { useCallback, useRef } from 'react';
import type { KeyboardEvent } from 'react';

export const IME_POST_COMPOSITION_GUARD_MS = 50;

export interface ImeKeyEventLike {
  keyCode?: number;
  nativeEvent?: {
    isComposing?: boolean;
    keyCode?: number;
  };
}

/**
 * V12.2-04: Dual IME composition guard for Chromium/Electron on macOS & Windows.
 * Guards against both active composition and Enter keydown arriving within 50ms after compositionend.
 */
export function isImeComposingKeyEvent(
  event: ImeKeyEventLike,
  isComposing: boolean,
  lastCompositionEndAt: number,
  nowMs = Date.now(),
): boolean {
  if (event.nativeEvent?.isComposing) return true;
  if (event.keyCode === 229 || event.nativeEvent?.keyCode === 229) return true;
  if (isComposing) return true;
  if (lastCompositionEndAt > 0 && nowMs - lastCompositionEndAt <= IME_POST_COMPOSITION_GUARD_MS) {
    return true;
  }
  return false;
}

export function useImeCompositionGuard<T extends HTMLElement = HTMLTextAreaElement>() {
  const composingRef = useRef(false);
  const lastCompositionEndAtRef = useRef(0);

  const onCompositionStart = useCallback(() => {
    composingRef.current = true;
  }, []);

  const onCompositionEnd = useCallback(() => {
    composingRef.current = false;
    lastCompositionEndAtRef.current = Date.now();
  }, []);

  const isComposingEvent = useCallback((e: KeyboardEvent<T>) => {
    return isImeComposingKeyEvent(
      e as unknown as ImeKeyEventLike,
      composingRef.current,
      lastCompositionEndAtRef.current,
    );
  }, []);

  return {
    onCompositionStart,
    onCompositionEnd,
    isComposingEvent,
  };
}
