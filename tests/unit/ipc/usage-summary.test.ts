import { describe, expect, it } from 'vitest';
import { openDatabase } from '../../../src/main/db/database';
import { runMigrations } from '../../../src/main/db/migration-runner';
import { AppSettingsRepository } from '../../../src/main/db/repositories/app-settings-repository';
import { ProjectRepository } from '../../../src/main/db/repositories/project-repository';
import { RequirementRepository } from '../../../src/main/db/repositories/requirement-repository';
import { RoleRepository } from '../../../src/main/db/repositories/role-repository';
import { SessionRepository } from '../../../src/main/db/repositories/session-repository';
import { StageRepository } from '../../../src/main/db/repositories/stage-repository';
import { computeUsageSummary } from '../../../src/main/ipc/app-handlers';
import type { AppServices } from '../../../src/main/ipc/register-all';
import type { RoleSnapshot, TokenUsageSnapshot } from '../../../src/shared/domain';

function makeUsage(totalTokens: number, contextPercent: number | null = null): TokenUsageSnapshot {
  return {
    inputTokens: Math.round(totalTokens * 0.7),
    cachedInputTokens: 0,
    cacheWriteInputTokens: 0,
    outputTokens: Math.round(totalTokens * 0.3),
    reasoningOutputTokens: 0,
    totalTokens,
    contextWindow: 100_000,
    contextPercent,
  };
}

describe('computeUsageSummary per-session isolation and multi-stage aggregation', () => {
  it('zeros empty sessions and sums Router tokens plus all stage tokens per session', async () => {
    const db = openDatabase(':memory:');
    try {
      runMigrations(db, { dbPath: ':memory:' });
      const settingsRepo = new AppSettingsRepository(db);
      const projectRepo = new ProjectRepository(db);
      const roleRepo = new RoleRepository(db);
      const sessionRepo = new SessionRepository(db);
      const reqRepo = new RequirementRepository(db);
      const stageRepo = new StageRepository(db);

      settingsRepo.updatePartial({ routerEngine: 'mock', routerModel: 'mock-router' });
      roleRepo.importPresets();

      const project = projectRepo.create({
        name: 'usage-proj',
        rootPath: '/tmp/usage-proj',
        baseBranch: 'main',
        defaultWorkspaceMode: 'direct',
        worktreeDir: '/tmp/usage-wt',
        enabledRoleIds: ['role-dev', 'role-review'],
        activate: true,
      });
      const sessHistory = sessionRepo.create(project.id, '历史会话');
      const sessEmpty = sessionRepo.create(project.id, '空会话');

      sessionRepo.addRouterTokens(sessHistory.id, 1500);

      const devSnap: RoleSnapshot = {
        roleId: 'role-dev',
        roleName: '开发工程师',
        assignee: '阿码',
        engine: 'mock',
        model: 'mock-worker',
        reasoningEffort: 'medium',
        accessMode: 'write',
        guideMarkdown: 'guide',
        flowMode: 'auto',
        concurrencyLimit: 1,
        deliverableFormat: 'structured_markdown',
      };
      const reviewSnap: RoleSnapshot = {
        ...devSnap,
        roleId: 'role-review',
        roleName: '代码审核员',
        assignee: '墨鱼',
        accessMode: 'read-only',
      };

      const req = reqRepo.createWithFirstStage({
        projectId: project.id,
        sessionId: sessHistory.id,
        title: '实现统计明细',
        roleSnapshot: devSnap,
        promptSummary: '开发',
      });
      stageRepo.updateStage(req.currentStageId!, { usage: makeUsage(4000, 12) });
      const reviewStage = stageRepo.createStage({
        requirementId: req.id,
        stageIndex: 1,
        roleId: 'role-review',
        roleSnapshot: reviewSnap,
        inputSource: 'pipeline_advance',
        promptSummary: '审查',
      });
      stageRepo.updateStage(reviewStage.id, { usage: makeUsage(2500, 8) });
      reqRepo.updateFields(req.id, { currentStageId: reviewStage.id });

      const services = {
        settingsRepo,
        projectRepo,
        roleRepo,
        sessionRepo,
        reqRepo,
        stageRepo,
        codexAdapter: {
          probeQuota: () => ({ readable: false, percent: null, label: '' }),
          detectAvailability: async () => ({
            available: false,
            loggedIn: false,
            version: null,
            executablePath: null,
            errorCode: null,
            message: '',
          }),
        },
        routerLoop: {
          getSessionRouterTokens: (sessionId: string) => sessionRepo.getRouterTokens(sessionId),
        },
      } as unknown as AppServices;

      // Historical session aggregates router (1500) + dev stage (4000) + review stage (2500) = 8000
      const historyUsage = await computeUsageSummary(services, project.id, sessHistory.id);
      expect(historyUsage.routerTokens).toBe(1500);
      expect(historyUsage.requirementTokens).toEqual([
        {
          requirementId: req.id,
          title: '实现统计明细',
          totalTokens: 6500,
          contextPercent: 8,
        },
      ]);
      expect(historyUsage.sessionTotalTokens).toBe(8000);
      expect(historyUsage.quotaReadable).toBe(false);
      expect(historyUsage.quotaPercent).toBeNull();
      expect(historyUsage.quotaLabel).toBe('当前引擎/模型暂不提供订阅窗口额度查询');

      // Empty session returns zero cleanly with no leaked items
      const emptyUsage = await computeUsageSummary(services, project.id, sessEmpty.id);
      expect(emptyUsage.routerTokens).toBe(0);
      expect(emptyUsage.requirementTokens).toEqual([]);
      expect(emptyUsage.sessionTotalTokens).toBe(0);
    } finally {
      db.close();
    }
  });
});
