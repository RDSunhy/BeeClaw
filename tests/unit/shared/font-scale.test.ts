import { describe, expect, it } from 'vitest';
import { AllowedAppSettingsSchema } from '../../../src/shared/backup';
import {
  COLOR_PALETTES,
  DEFAULT_APP_SETTINGS,
  DEFAULT_COLOR_PALETTE,
  FONT_SCALE_MAX,
  FONT_SCALE_MIN,
  clampAndStepFontScale,
  parseFontScaleInput,
} from '../../../src/shared/constants';

describe('V11.2-04 fontScale schema & normalization', () => {
  it('normalizes numbers, legacy percentage strings, and clamps out-of-range inputs', () => {
    expect(clampAndStepFontScale(0.5)).toBe(FONT_SCALE_MIN);
    expect(clampAndStepFontScale(2.0)).toBe(FONT_SCALE_MAX);
    expect(clampAndStepFontScale(1.13)).toBe(1.15);

    expect(parseFontScaleInput('90')).toBe(0.9);
    expect(parseFontScaleInput('100')).toBe(1.0);
    expect(parseFontScaleInput('110')).toBe(1.1);
    expect(parseFontScaleInput('125')).toBe(1.25);
    expect(parseFontScaleInput('135%')).toBe(1.35);
    expect(parseFontScaleInput(1.15)).toBe(1.15);
    expect(parseFontScaleInput('50')).toBe(0.8);
    expect(parseFontScaleInput('200%')).toBe(1.5);
    expect(parseFontScaleInput('abc')).toBeNull();
    expect(parseFontScaleInput(0)).toBeNull();
  });

  it('validates AllowedAppSettingsSchema across legacy and continuous scales', () => {
    const legacyParsed = AllowedAppSettingsSchema.parse({
      ...DEFAULT_APP_SETTINGS,
      fontScale: '110',
    });
    expect(legacyParsed.fontScale).toBe(1.1);

    const continuousParsed = AllowedAppSettingsSchema.parse({
      ...DEFAULT_APP_SETTINGS,
      fontScale: 1.35,
    });
    expect(continuousParsed.fontScale).toBe(1.35);

    const clampedParsed = AllowedAppSettingsSchema.parse({
      ...DEFAULT_APP_SETTINGS,
      fontScale: 2.2,
    });
    expect(clampedParsed.fontScale).toBe(1.5);

    expect(() =>
      AllowedAppSettingsSchema.parse({
        ...DEFAULT_APP_SETTINGS,
        fontScale: 'invalid-scale',
      }),
    ).toThrow();
  });

  it('defaults colorPalette to cobalt, accepts all 6 palettes, and rejects unknown values', () => {
    expect(DEFAULT_APP_SETTINGS.colorPalette).toBe('cobalt');
    expect(DEFAULT_COLOR_PALETTE).toBe('cobalt');

    const { colorPalette: _omit, ...legacySettings } = DEFAULT_APP_SETTINGS;
    const defaulted = AllowedAppSettingsSchema.parse(legacySettings);
    expect(defaulted.colorPalette).toBe('cobalt');

    for (const palette of COLOR_PALETTES) {
      const parsed = AllowedAppSettingsSchema.parse({
        ...DEFAULT_APP_SETTINGS,
        colorPalette: palette,
      });
      expect(parsed.colorPalette).toBe(palette);
    }

    expect(() =>
      AllowedAppSettingsSchema.parse({
        ...DEFAULT_APP_SETTINGS,
        colorPalette: 'non-existent-palette',
      }),
    ).toThrow();
  });
});
