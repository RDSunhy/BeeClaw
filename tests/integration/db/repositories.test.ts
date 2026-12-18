import { describe, expect, it } from 'vitest';
import { openDatabase } from '../../../src/main/db/database';
import { runMigrations } from '../../../src/main/db/migration-runner';
import { MemoryRepository } from '../../../src/main/db/repositories/memory-repository';
import { ProjectRepository } from '../../../src/main/db/repositories/project-repository';
import { RequirementRepository } from '../../../src/main/db/repositories/requirement-repository';
import { RoleRepository } from '../../../src/main/db/repositories/role-repository';
import { SessionRepository } from '../../../src/main/db/repositories/session-repository';
import { StageRepository } from '../../../src/main/db/repositories/stage-repository';
import type { RoleSnapshot } from '../../../src/shared/domain';

function makeSnapshot(roleId = 'role-dev', assignee = '阿码'): RoleSnapshot {
  return {
    roleId,
    roleName: '开发',
    assignee,
    engine: 'mock',
    model: 'mock-coder',
    reasoningEffort: 'medium',
    accessMode: 'write',
    guideMarkdown: '',
    flowMode: 'auto',
    concurrencyLimit: 2,
  };
}

describe('db repositories isolation, active gating & restart scan', () => {
  it('enforces project/session scoping and counts active/H1 tasks across ALL projects', () => {
    const db = openDatabase(':memory:');
    try {
      runMigrations(db, { dbPath: ':memory:' });
      const projectRepo = new ProjectRepository(db);
      const roleRepo = new RoleRepository(db);
      const sessionRepo = new SessionRepository(db);
      const reqRepo = new RequirementRepository(db);
      const stageRepo = new StageRepository(db);
      const memoryRepo = new MemoryRepository(db);

      const partialRoles = roleRepo.importPresets(['role-analyst', 'role-dev']);
      expect(partialRoles.map((r) => r.id)).toEqual(['role-analyst', 'role-dev']);

      const roles = roleRepo.importPresets();
      expect(roles).toHaveLength(5);

      const projA = projectRepo.create({
        name: 'repo-a',
        rootPath: '/tmp/repo-a',
        baseBranch: 'main',
        worktreeDir: '../repo-a.sa-worktrees',
        enabledRoleIds: ['role-dev'],
        activate: true,
      });
      const projB = projectRepo.create({
        name: 'repo-b',
        rootPath: '/tmp/repo-b',
        baseBranch: 'main',
        worktreeDir: '../repo-b.sa-worktrees',
        enabledRoleIds: ['role-dev'],
        activate: false,
      });

      const sessA = sessionRepo.create(projA.id, '会话 A');
      const sessB = sessionRepo.create(projB.id, '会话 B');

      // Cross-project lookup rejected
      expect(sessionRepo.getByIdScoped(projA.id, sessB.id)).toBeNull();
      expect(sessionRepo.getByIdScoped(projB.id, sessA.id)).toBeNull();

      // Draft persistence
      sessionRepo.saveDraft(projA.id, sessA.id, {
        textContent: '草稿内容',
        images: [],
        files: [],
        pastes: [],
      });
      expect(sessionRepo.getDraft(projA.id, sessA.id)?.textContent).toBe('草稿内容');

      // Memories isolated by project
      memoryRepo.upsert({
        projectId: projA.id,
        memoryType: 'must_do',
        content: 'CSV 用逗号',
        source: '手动添加',
      });
      expect(memoryRepo.listByProject(projA.id)).toHaveLength(1);
      expect(memoryRepo.listByProject(projB.id)).toHaveLength(0);

      // Requirement in non-active project B stuck in H1 guardrail
      const reqB = reqRepo.createWithFirstStage({
        projectId: projB.id,
        sessionId: sessB.id,
        title: '项目 B 需求',
        roleSnapshot: makeSnapshot('role-dev', '铁柱'),
        promptSummary: '测试跨项目 H1',
      });
      stageRepo.insertWorkerEvent({
        requirementId: reqB.id,
        stageId: reqB.currentStageId!,
        eventType: 'guardrail',
        payload: {
          interactionId: 'int-h1',
          executionId: 'exec-b',
          ruleId: 'g-add-dep',
          ruleName: '新增或升级项目依赖',
          toolName: 'shell',
          commandOrPath: 'npm install dayjs',
        },
      });
      reqRepo.updateFields(reqB.id, {
        status: 'decision',
        pendingInteractionId: 'int-h1',
        pendingInteractionType: 'guardrail',
        activeExecutionId: 'exec-b',
      });

      // Even though projA is active and idle, projB H1 counts globally
      expect(reqRepo.countActiveSlotsGlobal(projA.id)).toBe(0);
      expect(reqRepo.countAllActiveAcrossAllProjects()).toBe(1);

      // Cross-session / cross-project scoped lookup returns null
      expect(reqRepo.getByIdScoped(projA.id, sessA.id, reqB.id)).toBeNull();
      expect(reqRepo.getByIdInProject(projA.id, reqB.id)).toBeNull();

      // Restart scan marks H1 guardrail & running across projects as interrupted and clears locks
      const interruptedCount = reqRepo.markRestartInterrupted();
      expect(interruptedCount).toBe(1);

      const reloaded = reqRepo.getByIdScoped(projB.id, sessB.id, reqB.id)!;
      expect(reloaded.status).toBe('interrupted');
      expect(reloaded.activeExecutionId).toBeNull();
      expect(reloaded.pendingInteractionId).toBeNull();
      expect(reloaded.pendingInteractionType).toBeNull();
    } finally {
      db.close();
    }
  });

  it('supports paged message loading, matchedMessageId search, and requirement source traceability', () => {
    const db = openDatabase(':memory:');
    try {
      runMigrations(db, { dbPath: ':memory:' });
      const projectRepo = new ProjectRepository(db);
      const roleRepo = new RoleRepository(db);
      const sessionRepo = new SessionRepository(db);
      const reqRepo = new RequirementRepository(db);

      roleRepo.importPresets();
      const proj = projectRepo.create({
        name: 'repo-trace',
        rootPath: '/tmp/repo-trace',
        baseBranch: 'main',
        worktreeDir: '../repo-trace.sa-worktrees',
        enabledRoleIds: ['role-dev'],
        activate: true,
      });
      const sess = sessionRepo.create(proj.id, '分页与溯源测试');

      const insertedIds: string[] = [];
      for (let i = 1; i <= 5; i += 1) {
        const msg = sessionRepo.insertMessage({
          sessionId: sess.id,
          kind: i % 2 === 1 ? 'user' : 'router',
          contentText: i === 2 ? '关键关键词命中消息' : `消息正文 ${i}`,
          createdAt: `2026-01-01T00:00:0${i}.000Z`,
        });
        insertedIds.push(msg.id);
      }

      const page1 = sessionRepo.listMessagesPage(proj.id, sess.id, { limit: 2 });
      expect(page1).not.toBeNull();
      expect(page1!.totalCount).toBe(5);
      expect(page1!.hasMore).toBe(true);
      expect(page1!.messages.map((m) => m.id)).toEqual([insertedIds[3], insertedIds[4]]);

      const page2 = sessionRepo.listMessagesPage(proj.id, sess.id, {
        limit: 2,
        beforeMessageId: page1!.messages[0].id,
      });
      expect(page2!.hasMore).toBe(true);
      expect(page2!.messages.map((m) => m.id)).toEqual([insertedIds[1], insertedIds[2]]);

      const page3 = sessionRepo.listMessagesPage(proj.id, sess.id, {
        limit: 2,
        beforeMessageId: page2!.messages[0].id,
      });
      expect(page3!.hasMore).toBe(false);
      expect(page3!.messages.map((m) => m.id)).toEqual([insertedIds[0]]);

      const searchResults = sessionRepo.searchByProject(proj.id, '关键关键词');
      expect(searchResults).toHaveLength(1);
      expect(searchResults[0].matchedMessageId).toBe(insertedIds[1]);

      const req = reqRepo.createWithFirstStage({
        projectId: proj.id,
        sessionId: sess.id,
        title: '带原始需求的任务',
        roleSnapshot: makeSnapshot('role-dev', '阿码'),
        promptSummary: '实现某个功能',
        sourceMessageId: insertedIds[0],
        sourceUserText: '请帮我实现导出按钮',
      });
      const fetched = reqRepo.getByIdScoped(proj.id, sess.id, req.id)!;
      expect(fetched.sourceMessageId).toBe(insertedIds[0]);
      expect(fetched.sourceUserText).toBe('请帮我实现导出按钮');
    } finally {
      db.close();
    }
  });
});
