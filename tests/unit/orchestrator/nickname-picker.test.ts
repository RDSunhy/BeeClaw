import { describe, expect, it } from 'vitest';
import { openDatabase } from '../../../src/main/db/database';
import { runMigrations } from '../../../src/main/db/migration-runner';
import { ProjectRepository } from '../../../src/main/db/repositories/project-repository';
import { RequirementRepository } from '../../../src/main/db/repositories/requirement-repository';
import { SessionRepository } from '../../../src/main/db/repositories/session-repository';
import { pickRoleAssignee } from '../../../src/main/orchestrator/nickname-picker';
import type { RoleSnapshot } from '../../../src/shared/domain';

function makeSnapshot(assignee: string): RoleSnapshot {
  return {
    roleId: 'role-dev',
    roleName: '开发',
    assignee,
    engine: 'mock',
    model: 'mock',
    reasoningEffort: 'medium',
    accessMode: 'write',
    guideMarkdown: '',
    flowMode: 'auto',
    concurrencyLimit: 2,
  };
}

describe('orchestrator/nickname-picker (D60)', () => {
  it('picks unused nicknames, ignores completed/stopped tasks, and appends -2/-3 when pool is exhausted', () => {
    const db = openDatabase(':memory:');
    try {
      runMigrations(db, { dbPath: ':memory:' });
      const projectRepo = new ProjectRepository(db);
      const sessionRepo = new SessionRepository(db);
      const reqRepo = new RequirementRepository(db);

      const proj = projectRepo.create({
        name: 'proj',
        rootPath: '/tmp/nick-proj',
        baseBranch: 'main',
        worktreeDir: '../nick-proj.sa-worktrees',
        activate: true,
      });
      const sess = sessionRepo.create(proj.id, 's1');

      // Empty pool returns ''
      expect(
        pickRoleAssignee(reqRepo, proj.id, { name: '开发', nicknames: [] }, () => 0),
      ).toBe('');

      const role = { name: '开发', nicknames: ['阿码', '铁柱'] };

      // 1st active picks 阿码
      const n1 = pickRoleAssignee(reqRepo, proj.id, role, () => 0);
      expect(n1).toBe('阿码');
      reqRepo.createWithFirstStage({
        projectId: proj.id,
        sessionId: sess.id,
        title: 't1',
        roleSnapshot: makeSnapshot(n1),
        promptSummary: 'p1',
      });

      // 2nd active picks 铁柱
      const n2 = pickRoleAssignee(reqRepo, proj.id, role, () => 0);
      expect(n2).toBe('铁柱');
      const r2 = reqRepo.createWithFirstStage({
        projectId: proj.id,
        sessionId: sess.id,
        title: 't2',
        roleSnapshot: makeSnapshot(n2),
        promptSummary: 'p2',
      });

      // 3rd active exceeds pool capacity -> 阿码-2
      const n3 = pickRoleAssignee(reqRepo, proj.id, role, () => 0);
      expect(n3).toBe('阿码-2');
      reqRepo.createWithFirstStage({
        projectId: proj.id,
        sessionId: sess.id,
        title: 't3',
        roleSnapshot: makeSnapshot(n3),
        promptSummary: 'p3',
      });

      // 4th active -> 阿码-3
      const n4 = pickRoleAssignee(reqRepo, proj.id, role, () => 0);
      expect(n4).toBe('阿码-3');

      // Stopping r2 frees 铁柱 for reuse
      reqRepo.updateFields(r2.id, { status: 'stopped' });
      const n5 = pickRoleAssignee(reqRepo, proj.id, role, () => 0);
      expect(n5).toBe('铁柱');
    } finally {
      db.close();
    }
  });
});
