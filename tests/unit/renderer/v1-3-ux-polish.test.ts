import { describe, expect, it } from 'vitest';
import {
  formatCompactTokenCount,
  formatTopbarUsageLabel,
} from '../../../src/renderer/utils/ux-helpers';

describe('formatCompactTokenCount', () => {
  it('formats safely across 0, raw, k, M, and B ranges without awkward rounding boundaries', () => {
    expect(formatCompactTokenCount(-10)).toBe('0');
    expect(formatCompactTokenCount(Number.NaN)).toBe('0');
    expect(formatCompactTokenCount(0)).toBe('0');
    expect(formatCompactTokenCount(850)).toBe('850');
    expect(formatCompactTokenCount(999)).toBe('999');
    expect(formatCompactTokenCount(1_000)).toBe('1.0k');
    expect(formatCompactTokenCount(12_240)).toBe('12.2k');
    expect(formatCompactTokenCount(99_949)).toBe('99.9k');
    expect(formatCompactTokenCount(99_950)).toBe('100k');
    expect(formatCompactTokenCount(245_600)).toBe('246k');
    expect(formatCompactTokenCount(999_499)).toBe('999k');
    expect(formatCompactTokenCount(999_500)).toBe('1.00M');
    expect(formatCompactTokenCount(1_250_000)).toBe('1.25M');
    expect(formatCompactTokenCount(9_994_999)).toBe('9.99M');
    expect(formatCompactTokenCount(9_995_000)).toBe('10.0M');
    expect(formatCompactTokenCount(12_400_000)).toBe('12.4M');
    expect(formatCompactTokenCount(128_000_000)).toBe('128M');
    expect(formatCompactTokenCount(999_500_000)).toBe('1.0B');
    expect(formatCompactTokenCount(1_200_000_000)).toBe('1.2B');
    expect(formatCompactTokenCount(120_000_000_000)).toBe('120B');
  });
});

describe('formatTopbarUsageLabel', () => {
  it('shows compact tokens and percentage when subscription window quota is readable', () => {
    expect(
      formatTopbarUsageLabel({
        sessionTotalTokens: 12_240,
        quotaReadable: true,
        quotaPercent: 72,
      }),
    ).toEqual({
      primary: '12.2k',
      secondary: '· 72%',
    });

    expect(
      formatTopbarUsageLabel({
        sessionTotalTokens: 1_250_000,
        quotaReadable: true,
        quotaPercent: 64,
      }),
    ).toEqual({
      primary: '1.25M',
      secondary: '· 64%',
    });
  });

  it('shows clean adaptive unit with tok suffix and no degraded wording when quota is unavailable', () => {
    const label = formatTopbarUsageLabel({
      sessionTotalTokens: 12_240,
      quotaReadable: false,
      quotaPercent: null,
    });
    expect(label).toEqual({
      primary: '12.2k tok',
      secondary: null,
    });
    expect(`${label.primary}${label.secondary ?? ''}`).not.toContain('降级');

    expect(
      formatTopbarUsageLabel({
        sessionTotalTokens: 0,
        quotaReadable: false,
        quotaPercent: null,
      }),
    ).toEqual({
      primary: '0 tok',
      secondary: null,
    });

    expect(
      formatTopbarUsageLabel({
        sessionTotalTokens: 245_600,
        quotaReadable: false,
        quotaPercent: null,
      }),
    ).toEqual({
      primary: '246k tok',
      secondary: null,
    });

    expect(
      formatTopbarUsageLabel({
        sessionTotalTokens: 12_400_000,
        quotaReadable: false,
        quotaPercent: null,
      }),
    ).toEqual({
      primary: '12.4M tok',
      secondary: null,
    });
  });
});
