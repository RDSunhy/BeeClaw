import type { RoleDto, RoleUpsert } from '@shared/domain';

export type RoleFilterKey = 'all' | 'write' | 'readonly' | 'disabled';

const ROLE_AVATAR_KEYWORDS: Array<[RegExp, string]> = [
  [/ui|界面|设计/i, '绘'],
  [/需求|分析/, '析'],
  [/架构/, '架'],
  [/开发|工程|前端|后端/, '码'],
  [/审|检|核/, '审'],
  [/测|qa/i, '测'],
];

/** Extracts a concise single-character glyph for the square role card avatar. */
export function getRoleAvatarChar(roleName: string): string {
  const trimmed = roleName.trim();
  if (!trimmed) return '角';
  for (const [pattern, glyph] of ROLE_AVATAR_KEYWORDS) {
    if (pattern.test(trimmed)) return glyph;
  }
  return Array.from(trimmed)[0] ?? '角';
}

/** Returns human-readable stage transition label for role cards. */
export function getRoleFlowLabel(
  role: Pick<RoleDto, 'id' | 'name' | 'accessMode' | 'flowMode'>,
): string {
  if (
    role.accessMode === 'read-only' &&
    (role.id === 'role-review' || /审/.test(role.name))
  ) {
    return '审查裁决';
  }
  return role.flowMode === 'review' ? '需验收' : '自动交接';
}

/** Filters roles according to the 4 segmented role library tabs. */
export function filterRolesByTab(roles: RoleDto[], filter: RoleFilterKey): RoleDto[] {
  switch (filter) {
    case 'write':
      return roles.filter((r) => r.accessMode === 'write');
    case 'readonly':
      return roles.filter((r) => r.accessMode === 'read-only');
    case 'disabled':
      return roles.filter((r) => !r.enabled);
    case 'all':
    default:
      return roles;
  }
}

/** Clones an existing role into a new upsert payload with a copy suffix. */
export function buildDuplicateRolePayload(role: RoleDto, totalRolesCount: number): RoleUpsert {
  return {
    name: `${role.name} (副本)`,
    enabled: role.enabled,
    nicknames: [...role.nicknames],
    description: role.description,
    engine: role.engine,
    model: role.model,
    reasoningEffort: role.reasoningEffort,
    accessMode: role.accessMode,
    concurrencyLimit: role.concurrencyLimit,
    flowMode: role.flowMode,
    deliverableFormat: role.deliverableFormat ?? 'structured_markdown',
    guideMarkdown: role.guideMarkdown,
    routable: role.routable,
    scopeSummary: role.scopeSummary,
    notScopeSummary: role.notScopeSummary,
    sortOrder: totalRolesCount + 1,
  };
}
