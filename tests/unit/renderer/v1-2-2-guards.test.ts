import { describe, expect, it } from 'vitest';
import {
  IME_POST_COMPOSITION_GUARD_MS,
  isImeComposingKeyEvent,
} from '../../../src/renderer/utils/ime';
import { shouldUseWorkbenchPushSplit } from '../../../src/renderer/utils/workbench-layout';

describe('v1.2.2 workbench-layout anti-squeeze policy (V12.2-01)', () => {
  it('forces overlay drawer below 1600px regardless of sidebar state', () => {
    expect(shouldUseWorkbenchPushSplit(1280, false, 14)).toBe(false);
    expect(shouldUseWorkbenchPushSplit(1440, true, 14)).toBe(false);
    expect(shouldUseWorkbenchPushSplit(1599, true, 14)).toBe(false);
  });

  it('uses push split at >=1600px only when remaining chat width is >=560px', () => {
    // 1600 - 17*14(238) - 32*14(448) = 914 >= 560 -> push
    expect(shouldUseWorkbenchPushSplit(1600, false, 14)).toBe(true);
    // At 150% font scale (21px): 1600 - 17*21(357) - 32*21(672) = 571 >= 560 -> push
    expect(shouldUseWorkbenchPushSplit(1600, false, 21)).toBe(true);
    // At 155% font scale (21.7px): remaining = 1600 - 368.9 - 694.4 = 536.7 < 560 -> overlay
    expect(shouldUseWorkbenchPushSplit(1600, false, 21.7)).toBe(false);
    // With sidebar collapsed at 21.7px: 1600 - 0 - 694.4 = 905.6 >= 560 -> push
    expect(shouldUseWorkbenchPushSplit(1600, true, 21.7)).toBe(true);
  });
});

describe('v1.2.2 IME dual composition guard (V12.2-04)', () => {
  it('blocks Enter during active composition, keyCode 229, and 50ms post-compositionend window', () => {
    expect(
      isImeComposingKeyEvent({ nativeEvent: { isComposing: true } }, false, 0, 1000),
    ).toBe(true);
    expect(
      isImeComposingKeyEvent({ keyCode: 229, nativeEvent: { isComposing: false } }, false, 0, 1000),
    ).toBe(true);
    expect(isImeComposingKeyEvent({ nativeEvent: { isComposing: false } }, true, 0, 1000)).toBe(
      true,
    );
    expect(
      isImeComposingKeyEvent(
        { nativeEvent: { isComposing: false } },
        false,
        1000,
        1000 + IME_POST_COMPOSITION_GUARD_MS,
      ),
    ).toBe(true);
  });

  it('allows normal Enter when not composing and after guard window elapses', () => {
    expect(isImeComposingKeyEvent({ nativeEvent: { isComposing: false } }, false, 0, 1000)).toBe(
      false,
    );
    expect(
      isImeComposingKeyEvent(
        { nativeEvent: { isComposing: false } },
        false,
        1000,
        1000 + IME_POST_COMPOSITION_GUARD_MS + 1,
      ),
    ).toBe(false);
  });
});
