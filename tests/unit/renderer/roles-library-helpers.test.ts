import { describe, expect, it } from 'vitest';
import type { RoleDto } from '../../../src/shared/domain';
import {
  buildDuplicateRolePayload,
  filterRolesByTab,
  getRoleAvatarChar,
  getRoleFlowLabel,
} from '../../../src/renderer/features/settings/roles-library-helpers';

function makeRole(overrides: Partial<RoleDto> = {}): RoleDto {
  return {
    id: 'role-dev',
    name: '开发工程师',
    enabled: true,
    nicknames: ['阿码', '铁柱'],
    description: '编写代码并自测',
    engine: 'codex',
    engineLabel: 'Codex CLI',
    model: 'gpt-5.4',
    reasoningEffort: 'medium',
    accessMode: 'write',
    concurrencyLimit: 3,
    flowMode: 'auto',
    deliverableFormat: 'structured_markdown',
    guideMarkdown: '## 指引',
    routable: true,
    scopeSummary: '编码实现',
    notScopeSummary: '不发布上线',
    sortOrder: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('roles-library-helpers', () => {
  it('picks readable Chinese avatar glyphs for common roles and falls back to first char', () => {
    expect(getRoleAvatarChar('需求分析师')).toBe('析');
    expect(getRoleAvatarChar('UI分析师')).toBe('绘');
    expect(getRoleAvatarChar('技术架构师')).toBe('架');
    expect(getRoleAvatarChar('开发工程师')).toBe('码');
    expect(getRoleAvatarChar('代码审核员')).toBe('审');
    expect(getRoleAvatarChar('安全专家')).toBe('安');
    expect(getRoleAvatarChar('')).toBe('角');
  });

  it('derives role flow labels cleanly', () => {
    expect(getRoleFlowLabel(makeRole({ flowMode: 'auto', accessMode: 'write' }))).toBe(
      '自动交接',
    );
    expect(getRoleFlowLabel(makeRole({ flowMode: 'review', accessMode: 'write' }))).toBe(
      '需验收',
    );
    expect(
      getRoleFlowLabel(
        makeRole({ id: 'role-review', name: '代码审核员', accessMode: 'read-only' }),
      ),
    ).toBe('审查裁决');
  });

  it('filters roles by all / write / readonly / disabled', () => {
    const roles: RoleDto[] = [
      makeRole({ id: 'r1', accessMode: 'write', enabled: true }),
      makeRole({ id: 'r2', accessMode: 'read-only', enabled: true }),
      makeRole({ id: 'r3', accessMode: 'write', enabled: false }),
    ];

    expect(filterRolesByTab(roles, 'all')).toHaveLength(3);
    expect(filterRolesByTab(roles, 'write').map((r) => r.id)).toEqual(['r1', 'r3']);
    expect(filterRolesByTab(roles, 'readonly').map((r) => r.id)).toEqual(['r2']);
    expect(filterRolesByTab(roles, 'disabled').map((r) => r.id)).toEqual(['r3']);
  });

  it('builds a clean duplicate role payload with (副本) suffix', () => {
    const dev = makeRole();
    const copy = buildDuplicateRolePayload(dev, 5);
    expect(copy.id).toBeUndefined();
    expect(copy.name).toBe('开发工程师 (副本)');
    expect(copy.nicknames).toEqual(['阿码', '铁柱']);
    expect(copy.sortOrder).toBe(6);
    expect(copy.deliverableFormat).toBe('structured_markdown');
  });
});
