import { describe, expect, it } from 'vitest';
import { BUILTIN_PRESET_ROLES, DEFAULT_ROUTER_SYSTEM_PROMPT } from '../../../src/shared/constants';
import type { RoleDto } from '../../../src/shared/domain';
import {
  buildConfirmQuickPresets,
  resolveActiveConfirmPresetKey,
} from '../../../src/shared/pipeline-presets';

const NOW = '2026-12-18T12:00:00.000Z';

function makePresetRoles(filterIds?: string[]): RoleDto[] {
  return BUILTIN_PRESET_ROLES.filter((r) => !filterIds || filterIds.includes(r.id)).map((r) => ({
    ...r,
    engineLabel: 'Codex 订阅',
    createdAt: NOW,
    updatedAt: NOW,
  }));
}

describe('V13-01 CARD-02 4-preset quick switcher & lightweight Router triage prompt', () => {
  it('builds all 4 presets cleanly when all 5 built-in roles are enabled', () => {
    const roles = makePresetRoles();
    const presets = buildConfirmQuickPresets(roles);

    expect(presets.map((p) => [p.key, p.icon, p.label, p.available])).toEqual([
      ['solo_dev', '⚡', '仅开发', true],
      ['quick_dev', '🔧', '开发 → 审核', true],
      ['full', '🏗', '完整流程', true],
      ['analysis_only', '🔍', '仅调研', true],
    ]);

    expect(presets[0].pipeline?.nodes.map((n) => n.roleId)).toEqual(['role-dev']);
    expect(presets[1].pipeline?.nodes.map((n) => n.roleId)).toEqual(['role-dev', 'role-review']);
    expect(presets[2].pipeline?.templateId).toBe('ui_dev');
    expect(presets[2].pipeline?.nodes.map((n) => n.roleId)).toEqual([
      'role-analyst',
      'role-ui',
      'role-architect',
      'role-dev',
      'role-review',
    ]);
    expect(presets[3].pipeline?.templateId).toBe('analysis_only');
    expect(presets[3].pipeline?.requiresCommit).toBe(false);
    expect(presets[3].pipeline?.nodes.map((n) => n.roleId)).toEqual(['role-analyst']);
  });

  it('builds standard_dev for full preset when role-ui is omitted and handles partial role sets', () => {
    const noUiRoles = makePresetRoles(['role-analyst', 'role-architect', 'role-dev', 'role-review']);
    const noUiPresets = buildConfirmQuickPresets(noUiRoles);
    const fullPreset = noUiPresets.find((p) => p.key === 'full')!;
    expect(fullPreset.available).toBe(true);
    expect(fullPreset.pipeline?.templateId).toBe('standard_dev');
    expect(fullPreset.pipeline?.nodes.map((n) => n.roleId)).toEqual([
      'role-analyst',
      'role-architect',
      'role-dev',
      'role-review',
    ]);

    // Missing role-review disables quick_dev only
    const devAndAnalyst = makePresetRoles(['role-analyst', 'role-dev']);
    const noReviewPresets = buildConfirmQuickPresets(devAndAnalyst);
    expect(noReviewPresets.find((p) => p.key === 'solo_dev')?.available).toBe(true);
    expect(noReviewPresets.find((p) => p.key === 'quick_dev')?.available).toBe(false);
    expect(noReviewPresets.find((p) => p.key === 'quick_dev')?.disabledReason).toContain('审核');
    expect(noReviewPresets.find((p) => p.key === 'analysis_only')?.available).toBe(true);

    // Writable-only role disables analysis_only
    const devOnly = makePresetRoles(['role-dev']);
    const devOnlyPresets = buildConfirmQuickPresets(devOnly);
    expect(devOnlyPresets.find((p) => p.key === 'solo_dev')?.available).toBe(true);
    expect(devOnlyPresets.find((p) => p.key === 'analysis_only')?.available).toBe(false);

    // Read-only architect fallback when analyst is disabled
    const archOnly = makePresetRoles(['role-architect']);
    const archPresets = buildConfirmQuickPresets(archOnly);
    expect(archPresets.find((p) => p.key === 'solo_dev')?.available).toBe(false);
    expect(archPresets.find((p) => p.key === 'analysis_only')?.available).toBe(true);
    expect(
      archPresets.find((p) => p.key === 'analysis_only')?.pipeline?.nodes.map((n) => n.roleId),
    ).toEqual(['role-architect']);
  });

  it('resolves active preset key accurately and clears highlight when customized by unchecking a step', () => {
    const roles = makePresetRoles();
    const presets = buildConfirmQuickPresets(roles);

    for (const preset of presets) {
      expect(
        resolveActiveConfirmPresetKey(
          preset.pipeline!.templateId,
          preset.pipeline!.nodes,
          roles,
        ),
      ).toBe(preset.key);
    }

    const full = presets.find((p) => p.key === 'full')!.pipeline!;
    const customizedSteps = full.nodes.map((step) =>
      step.roleId === 'role-architect' ? { ...step, enabled: false } : step,
    );
    expect(resolveActiveConfirmPresetKey(full.templateId, customizedSteps, roles)).toBeNull();
  });

  it('DEFAULT_ROUTER_SYSTEM_PROMPT documents solo_dev and lightweight-first triage policy', () => {
    expect(DEFAULT_ROUTER_SYSTEM_PROMPT).toContain('solo_dev');
    expect(DEFAULT_ROUTER_SYSTEM_PROMPT).toContain('就轻不就重');
    expect(DEFAULT_ROUTER_SYSTEM_PROMPT).toContain('quick_dev');
    expect(DEFAULT_ROUTER_SYSTEM_PROMPT).toContain('standard_dev');
    expect(DEFAULT_ROUTER_SYSTEM_PROMPT).toContain('analysis_only');
  });
});
