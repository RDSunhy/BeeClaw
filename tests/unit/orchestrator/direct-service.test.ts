import { describe, expect, it, vi } from 'vitest';
import { openDatabase } from '../../../src/main/db/database';
import { runMigrations } from '../../../src/main/db/migration-runner';
import { ProjectRepository } from '../../../src/main/db/repositories/project-repository';
import { RequirementRepository } from '../../../src/main/db/repositories/requirement-repository';
import { RoleRepository } from '../../../src/main/db/repositories/role-repository';
import { SessionRepository } from '../../../src/main/db/repositories/session-repository';
import { StageRepository } from '../../../src/main/db/repositories/stage-repository';
import { DirectService } from '../../../src/main/orchestrator/direct-service';
import { ERROR_CODES } from '../../../src/shared/constants';
import type { RoleSnapshot } from '../../../src/shared/domain';

describe('orchestrator/direct-service (D65)', () => {
  it('enforces state guards, protects read-only roles, creates return stage, pins to head, and writes audit trail', () => {
    const db = openDatabase(':memory:');
    try {
      runMigrations(db, { dbPath: ':memory:' });
      const projectRepo = new ProjectRepository(db);
      const roleRepo = new RoleRepository(db);
      const sessionRepo = new SessionRepository(db);
      const reqRepo = new RequirementRepository(db);
      const stageRepo = new StageRepository(db);

      roleRepo.importPresets();
      const devRole = roleRepo.getById('role-dev')!;
      const reviewRole = roleRepo.getById('role-review')!;

      const proj = projectRepo.create({
        name: 'proj',
        rootPath: '/tmp/direct-proj',
        baseBranch: 'main',
        worktreeDir: '../direct-proj.sa-worktrees',
        enabledRoleIds: ['role-dev', 'role-review'],
        activate: true,
      });
      const sess = sessionRepo.create(proj.id, 's1');

      const reviewSnapshot: RoleSnapshot = {
        roleId: reviewRole.id,
        roleName: reviewRole.name,
        assignee: '严哥',
        engine: 'mock',
        model: 'mock',
        reasoningEffort: 'high',
        accessMode: 'read-only',
        guideMarkdown: '',
        flowMode: 'review',
        concurrencyLimit: 2,
      };

      const req = reqRepo.createWithFirstStage({
        projectId: proj.id,
        sessionId: sess.id,
        title: '登录页修复',
        roleSnapshot: reviewSnapshot,
        promptSummary: '代码审查',
      });
      reqRepo.updateFields(req.id, { status: 'review', reviewKind: 'stage' });

      const direct = new DirectService(db, reqRepo, stageRepo, roleRepo, sessionRepo);
      const onScheduleRequested = vi.fn();
      direct.setHooks({ onScheduleRequested });

      // Read-only protection rejects rework to read-only role unless forceReadonly=true
      expect(() =>
        direct.sendDirectToRequirement({
          projectId: proj.id,
          sessionId: sess.id,
          requirementId: req.id,
          actionType: 'rework',
          message: '请修改 CSS',
          targetRoleId: reviewRole.id,
        }),
      ).toThrow(expect.objectContaining({ code: ERROR_CODES.ERR_READONLY_ROLE_REWORK }));

      // Cross-session rejection
      expect(() =>
        direct.sendDirectToRequirement({
          projectId: proj.id,
          sessionId: 'other-sess',
          requirementId: req.id,
          actionType: 'rework',
          message: '请修改 CSS',
          targetRoleId: devRole.id,
        }),
      ).toThrow(expect.objectContaining({ code: ERROR_CODES.ERR_CROSS_SESSION_FORBIDDEN }));

      // Valid rework targeting writable Dev role
      const updated = direct.sendDirectToRequirement({
        projectId: proj.id,
        sessionId: sess.id,
        requirementId: req.id,
        actionType: 'rework',
        message: '请把按钮对齐改回 flex-end',
        targetRoleId: devRole.id,
      });

      expect(updated.status).toBe('queued');
      expect(updated.priorityTier).toBe(0);
      expect(updated.currentRoleId).toBe(devRole.id);
      expect(onScheduleRequested).toHaveBeenCalledWith(proj.id);

      const stages = stageRepo.listByRequirement(req.id);
      expect(stages).toHaveLength(2);
      expect(stages[0].status).toBe('returned');
      expect(stages[1].status).toBe('queued');
      expect(stages[1].inputSource).toBe('direct_rework');

      const events = stageRepo.listWorkerEventsByStage(stages[1].id);
      expect(events[0].eventType).toBe('direct_input');
      expect(events[0].payload.label).toBe('来自你直达（返工）');

      const msgs = sessionRepo.listMessages(proj.id, sess.id)!;
      expect(msgs).toHaveLength(1);
      expect(msgs[0].kind).toBe('system_notice');
      expect(msgs[0].contentText).toContain('⚡ 已直达 #');

      // retry_hint rejected while queued, accepted when blocked
      expect(() =>
        direct.sendDirectToRequirement({
          projectId: proj.id,
          sessionId: sess.id,
          requirementId: req.id,
          actionType: 'retry_hint',
          message: '换个命令',
        }),
      ).toThrow(expect.objectContaining({ code: ERROR_CODES.ERR_INVALID_STATE_TRANSITION }));

      reqRepo.updateFields(req.id, { status: 'blocked', activeExecutionId: null });
      const retried = direct.sendDirectToRequirement({
        projectId: proj.id,
        sessionId: sess.id,
        requirementId: req.id,
        actionType: 'retry_hint',
        message: '请使用 npm run test:unit',
      });
      expect(retried.status).toBe('queued');
      expect(retried.priorityTier).toBe(0);
    } finally {
      db.close();
    }
  });
});
