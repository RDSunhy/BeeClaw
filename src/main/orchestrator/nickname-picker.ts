import type { RoleDto } from '@shared/domain';
import type { RequirementRepository } from '@main/db/repositories/requirement-repository';

/** D60: Picks an unused nickname from the role's pool for the active project, or falls back safely. */
export function pickRoleAssignee(
  reqRepo: Pick<RequirementRepository, 'listActiveAssigneesInProject'>,
  projectId: string,
  role: Pick<RoleDto, 'name' | 'nicknames'>,
  randomFn: () => number = Math.random,
): string {
  const pool = Array.from(
    new Set(role.nicknames.map((n) => n.trim()).filter((n) => n.length > 0)),
  );
  if (pool.length === 0) {
    return '';
  }

  const activeNames = new Set(reqRepo.listActiveAssigneesInProject(projectId));
  const available = pool.filter((nick) => !activeNames.has(nick));
  if (available.length > 0) {
    const index = Math.min(available.length - 1, Math.floor(randomFn() * available.length));
    return available[index];
  }

  const baseIndex = Math.min(pool.length - 1, Math.floor(randomFn() * pool.length));
  const baseName = pool[baseIndex];
  let suffix = 2;
  while (activeNames.has(`${baseName}-${suffix}`)) {
    suffix += 1;
  }
  return `${baseName}-${suffix}`;
}
