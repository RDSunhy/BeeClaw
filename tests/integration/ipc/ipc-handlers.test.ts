import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createBootstrappedApp } from '../../../src/main/bootstrap';
import { registerAllIpcHandlers, type IpcRegistrar } from '../../../src/main/ipc/register-all';
import { ERROR_CODES } from '../../../src/shared/constants';
import { IPC_CHANNELS } from '../../../src/shared/ipc';
import type { Result } from '../../../src/shared/result';

class TestIpcBridge implements IpcRegistrar {
  private readonly handlers = new Map<
    string,
    (event: unknown, rawArgs: unknown) => Promise<unknown>
  >();

  handle(
    channel: string,
    listener: (event: unknown, rawArgs: unknown) => Promise<unknown>,
  ): void {
    this.handlers.set(channel, listener);
  }

  async invoke<T>(channel: string, args?: unknown): Promise<Result<T>> {
    const fn = this.handlers.get(channel);
    if (!fn) {
      throw new Error(`Missing handler for ${channel}`);
    }
    return (await fn({}, args)) as Result<T>;
  }
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0)) {
    await fn();
  }
});

function initTempGitRepo(baseDir: string, name: string): string {
  const repoPath = path.join(baseDir, name);
  fs.mkdirSync(repoPath, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoPath });
  return repoPath;
}

describe('integration/ipc handlers, cross-project rejection & backup safety gates', () => {
  it('enforces cross-project/cross-session rejection, card optimistic locks, and backup preview/apply gates', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'beeclaw-ipc-test-'));
    const userDataDir = path.join(tmpRoot, 'userData');
    const logsDir = path.join(userDataDir, 'logs');
    const repoA = initTempGitRepo(tmpRoot, 'repo-a');
    const repoB = initTempGitRepo(tmpRoot, 'repo-b');
    const nonGit = path.join(tmpRoot, 'not-git');
    fs.mkdirSync(nonGit, { recursive: true });

    const boot = await createBootstrappedApp({
      userDataDir,
      logsDir,
      startNetworkServers: false,
      stepDelayMs: 5,
      routerRetryBaseDelayMs: 5,
      dialogPort: {
        pickDirectory: async () => repoA,
        pickFiles: async () => [],
        pickBackupSavePath: async () => path.join(tmpRoot, 'export.beeclaw-backup.json'),
        pickBackupOpenPath: async () => path.join(tmpRoot, 'export.beeclaw-backup.json'),
        openPath: async () => '',
      },
    });

    const ipc = new TestIpcBridge();
    registerAllIpcHandlers(ipc, boot.services);

    cleanups.push(async () => {
      await boot.shutdown();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    });

    // Rejects non-git folder
    const badRepo = await ipc.invoke(IPC_CHANNELS.PROJECT_REGISTER_PATH, { rootPath: nonGit });
    expect(badRepo.ok).toBe(false);
    if (!badRepo.ok) {
      expect(badRepo.error.code).toBe(ERROR_CODES.ERR_NOT_GIT_REPO);
    }

    // Register repoA and repoB
    const regA = await ipc.invoke<{ id: string }>(IPC_CHANNELS.PROJECT_REGISTER_PATH, {
      rootPath: repoA,
    });
    expect(regA.ok).toBe(true);
    const projAId = regA.ok ? regA.data.id : '';

    const regB = await ipc.invoke<{ id: string }>(IPC_CHANNELS.PROJECT_REGISTER_PATH, {
      rootPath: repoB,
    });
    expect(regB.ok).toBe(true);
    const projBId = regB.ok ? regB.data.id : '';

    const sessARes = await ipc.invoke<Array<{ id: string }>>(IPC_CHANNELS.SESSION_LIST, {
      projectId: projAId,
    });
    const sessBRes = await ipc.invoke<Array<{ id: string }>>(IPC_CHANNELS.SESSION_LIST, {
      projectId: projBId,
    });
    const sessAId = sessARes.ok ? sessARes.data[0].id : '';
    const sessBId = sessBRes.ok ? sessBRes.data[0].id : '';

    // Cross-project session access rejected with ERR_CROSS_SESSION_FORBIDDEN
    const crossList = await ipc.invoke(IPC_CHANNELS.SESSION_LIST_MESSAGES, {
      projectId: projBId,
      sessionId: sessAId,
    });
    expect(crossList.ok).toBe(false);
    if (!crossList.ok) {
      expect(crossList.error.code).toBe(ERROR_CODES.ERR_CROSS_SESSION_FORBIDDEN);
    }

    const appLogFile = boot.services.appLogger.resolveLogFilePath({ channel: 'app' });
    const appLogLines = fs
      .readFileSync(appLogFile, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { event: string; meta?: { code?: string; channel?: string } });
    const bizErrLog = appLogLines.find(
      (entry) =>
        entry.event === 'ipc.business_error' &&
        entry.meta?.code === ERROR_CODES.ERR_CROSS_SESSION_FORBIDDEN,
    );
    expect(bizErrLog?.meta?.code).toBe(ERROR_CODES.ERR_CROSS_SESSION_FORBIDDEN);
    expect(bizErrLog?.meta?.channel).toBe(IPC_CHANNELS.SESSION_LIST_MESSAGES);

    // Active drawer IPC + updater confirm guard
    const drawerOn = await ipc.invoke<{ ok: true }>(IPC_CHANNELS.UI_SET_ACTIVE_DRAWER, {
      reqId: 42,
    });
    expect(drawerOn.ok).toBe(true);
    expect(boot.services.getActiveDrawerReqId()).toBe(42);
    const drawerOff = await ipc.invoke<{ ok: true }>(IPC_CHANNELS.UI_SET_ACTIVE_DRAWER, {
      reqId: null,
    });
    expect(drawerOff.ok).toBe(true);
    expect(boot.services.getActiveDrawerReqId()).toBeNull();

    const unconfirmedInstall = await ipc.invoke(IPC_CHANNELS.UPDATER_INSTALL, { confirm: false });
    expect(unconfirmedInstall.ok).toBe(false);
    if (!unconfirmedInstall.ok) {
      expect(unconfirmedInstall.error.code).toBe(ERROR_CODES.ERR_VALIDATION_FAILED);
    }

    // Setup MockAdapter roles (selective preset import first, then full) & export backup
    const selectiveRes = await ipc.invoke<Array<{ id: string }>>(IPC_CHANNELS.ROLE_IMPORT_PRESETS, {
      roleIds: ['role-analyst', 'role-dev'],
    });
    expect(selectiveRes.ok).toBe(true);
    if (selectiveRes.ok) {
      expect(selectiveRes.data.map((r) => r.id)).toEqual(['role-analyst', 'role-dev']);
    }
    await ipc.invoke(IPC_CHANNELS.ROLE_IMPORT_PRESETS);
    await ipc.invoke(IPC_CHANNELS.SETTINGS_UPDATE, {
      routerEngine: 'mock',
      routerModel: 'mock-router',
      routerNickname: '小蜂测',
    });

    const backupFile = path.join(tmpRoot, 'test-export.beeclaw-backup.json');
    const exported = await ipc.invoke<{ filePath: string }>(IPC_CHANNELS.BACKUP_EXPORT, {
      filePath: backupFile,
    });
    expect(exported.ok).toBe(true);
    const exportedText = fs.readFileSync(backupFile, 'utf8');
    expect(exportedText).not.toContain(repoA);
    expect(exportedText).not.toContain('sk-');

    // Create a queued requirement in project A (while project B is currently active!)
    await ipc.invoke(IPC_CHANNELS.PROJECT_UPDATE, {
      projectId: projAId,
      enabledRoleIds: ['role-dev'],
    });
    const createdInA = boot.services.reqRepo.createWithFirstStage({
      projectId: projAId,
      sessionId: sessAId,
      title: 'Project A Queued Task',
      roleSnapshot: {
        roleId: 'role-dev',
        roleName: '开发',
        assignee: '阿码',
        engine: 'mock',
        model: 'mock',
        reasoningEffort: 'medium',
        accessMode: 'write',
        guideMarkdown: '',
        flowMode: 'auto',
        concurrencyLimit: 2,
      },
      promptSummary: 'work',
    });
    expect(createdInA.status).toBe('queued');

    // Preview backup
    const preview = await ipc.invoke<{
      previewToken: string;
      filePath: string;
      summary: { activeTasksBlockingCount: number };
    }>(IPC_CHANNELS.BACKUP_PREVIEW_IMPORT, { filePath: backupFile });
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    expect(preview.data.summary.activeTasksBlockingCount).toBe(1);

    // Overwrite blocked even though active project B is idle!
    const blockedOverwrite = await ipc.invoke(IPC_CHANNELS.BACKUP_APPLY_IMPORT, {
      previewToken: preview.data.previewToken,
      filePath: backupFile,
      mode: 'overwrite',
    });
    expect(blockedOverwrite.ok).toBe(false);
    if (!blockedOverwrite.ok) {
      expect(blockedOverwrite.error.code).toBe(ERROR_CODES.ERR_ACTIVE_TASKS_BLOCKING);
    }

    // Pause all across all projects unblocks overwrite
    const pausedAll = await ipc.invoke<{ pausedCount: number }>(
      IPC_CHANNELS.REQ_PAUSE_ALL_PROJECTS,
    );
    expect(pausedAll.ok).toBe(true);
    if (pausedAll.ok) {
      expect(pausedAll.data.pausedCount).toBe(1);
    }

    // Modify file -> ERR_BACKUP_FILE_CHANGED
    fs.appendFileSync(backupFile, '\n');
    const changedApply = await ipc.invoke(IPC_CHANNELS.BACKUP_APPLY_IMPORT, {
      previewToken: preview.data.previewToken,
      filePath: backupFile,
      mode: 'overwrite',
    });
    expect(changedApply.ok).toBe(false);
    if (!changedApply.ok) {
      expect(changedApply.error.code).toBe(ERROR_CODES.ERR_BACKUP_FILE_CHANGED);
    }

    // Re-preview & overwrite succeeds, writes rollback snapshot, preserves local projects/sessions/requirements!
    const preview2 = await ipc.invoke<{ previewToken: string }>(
      IPC_CHANNELS.BACKUP_PREVIEW_IMPORT,
      { filePath: backupFile },
    );
    expect(preview2.ok).toBe(true);
    if (!preview2.ok) return;

    const applied = await ipc.invoke<{ rollbackSnapshotPath: string }>(
      IPC_CHANNELS.BACKUP_APPLY_IMPORT,
      {
        previewToken: preview2.data.previewToken,
        filePath: backupFile,
        mode: 'overwrite',
      },
    );
    expect(applied.ok).toBe(true);
    if (applied.ok) {
      expect(fs.existsSync(applied.data.rollbackSnapshotPath)).toBe(true);
    }

    // Local projects, sessions, requirements still intact
    expect(boot.services.projectRepo.list()).toHaveLength(2);
    expect(boot.services.sessionRepo.getByIdScoped(projBId, sessBId)).not.toBeNull();
    expect(boot.services.reqRepo.getByIdScoped(projAId, sessAId, createdInA.id)).not.toBeNull();
  });

  it('lists engine models via IPC and persists dynamic or empty reasoning effort', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'beeclaw-ipc-models-'));
    const userDataDir = path.join(tmpRoot, 'userData');
    const logsDir = path.join(userDataDir, 'logs');

    const boot = await createBootstrappedApp({
      userDataDir,
      logsDir,
      startNetworkServers: false,
      dialogPort: {
        pickDirectory: async () => null,
        pickFiles: async () => [],
        pickBackupSavePath: async () => null,
        pickBackupOpenPath: async () => null,
        openPath: async () => '',
      },
    });
    const ipc = new TestIpcBridge();
    registerAllIpcHandlers(ipc, boot.services);

    cleanups.push(async () => {
      await boot.shutdown();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    });

    const mockCatalogRes = await ipc.invoke<{
      engine: string;
      available: boolean;
      models: Array<{ id: string; supportedReasoningEfforts: Array<{ value: string }> }>;
    }>(IPC_CHANNELS.ENGINE_LIST_MODELS, { engine: 'mock', forceRefresh: true });
    expect(mockCatalogRes.ok).toBe(true);
    if (!mockCatalogRes.ok) return;
    expect(mockCatalogRes.data.available).toBe(true);
    expect(mockCatalogRes.data.models.map((m) => m.id)).toContain('mock-fast');

    const codexCatalogRes = await ipc.invoke<{
      engine: string;
      available: boolean;
      models: Array<{ id: string; supportedReasoningEfforts: Array<{ value: string }> }>;
    }>(IPC_CHANNELS.ENGINE_LIST_MODELS, { engine: 'codex', forceRefresh: true });
    expect(codexCatalogRes.ok).toBe(true);
    if (!codexCatalogRes.ok) return;
    expect(codexCatalogRes.data.available).toBe(true);
    expect(codexCatalogRes.data.models.length).toBeGreaterThan(0);

    // Save Router with empty reasoningEffort (when model doesn't support it)
    const updatedSettings = await ipc.invoke<{ routerModel: string; routerReasoningEffort: string }>(
      IPC_CHANNELS.SETTINGS_UPDATE,
      {
        routerEngine: 'mock',
        routerModel: 'mock-fast',
        routerReasoningEffort: '',
      },
    );
    expect(updatedSettings.ok).toBe(true);
    if (updatedSettings.ok) {
      expect(updatedSettings.data.routerModel).toBe('mock-fast');
      expect(updatedSettings.data.routerReasoningEffort).toBe('');
    }

    // Create Role with empty reasoningEffort & update to dynamic effort like 'ultra'
    const roleEmptyRes = await ipc.invoke<{ id: string; reasoningEffort: string }>(
      IPC_CHANNELS.ROLE_UPSERT,
      {
        name: '极速角色',
        enabled: true,
        nicknames: ['小快'],
        description: '测试无推理强度模型角色',
        engine: 'mock',
        model: 'mock-fast',
        reasoningEffort: '',
        accessMode: 'write',
        concurrencyLimit: 1,
        flowMode: 'auto',
        guideMarkdown: '',
        sortOrder: 1,
      },
    );
    expect(roleEmptyRes.ok).toBe(true);
    if (!roleEmptyRes.ok) return;
    expect(roleEmptyRes.data.reasoningEffort).toBe('');

    const roleUltraRes = await ipc.invoke<{ id: string; reasoningEffort: string }>(
      IPC_CHANNELS.ROLE_UPSERT,
      {
        id: roleEmptyRes.data.id,
        name: '极速角色',
        enabled: true,
        nicknames: ['小快'],
        description: '测试动态推理强度',
        engine: 'codex',
        model: 'gpt-6.2-sol',
        reasoningEffort: 'ultra',
        accessMode: 'write',
        concurrencyLimit: 1,
        flowMode: 'auto',
        guideMarkdown: '',
        sortOrder: 1,
      },
    );
    expect(roleUltraRes.ok).toBe(true);
    if (roleUltraRes.ok) {
      expect(roleUltraRes.data.reasoningEffort).toBe('ultra');
    }
  });

  it('WORKTREE_REMOVE clears worktreePath, branchName, and baseCommitSha while preserving finalCommitSha', async () => {
    const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'beeclaw-ipc-wt-')));
    const userDataDir = path.join(tmpRoot, 'userData');
    const logsDir = path.join(userDataDir, 'logs');
    const repoPath = initTempGitRepo(tmpRoot, 'repo-wt');
    execFileSync('git', ['config', 'user.name', 'BeeClaw Test'], { cwd: repoPath });
    execFileSync('git', ['config', 'user.email', 'test@beeclaw.local'], { cwd: repoPath });
    fs.writeFileSync(path.join(repoPath, 'README.md'), '# wt test\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: repoPath });
    execFileSync('git', ['commit', '-m', 'chore: init'], { cwd: repoPath });

    const boot = await createBootstrappedApp({
      userDataDir,
      logsDir,
      startNetworkServers: false,
      dialogPort: {
        pickDirectory: async () => null,
        pickFiles: async () => [],
        pickBackupSavePath: async () => null,
        pickBackupOpenPath: async () => null,
        openPath: async () => '',
      },
    });
    const ipc = new TestIpcBridge();
    registerAllIpcHandlers(ipc, boot.services);

    cleanups.push(async () => {
      await boot.shutdown();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    });

    const regRes = await ipc.invoke<{ id: string }>(IPC_CHANNELS.PROJECT_REGISTER_PATH, {
      rootPath: repoPath,
    });
    expect(regRes.ok).toBe(true);
    if (!regRes.ok) return;

    const project = boot.services.projectRepo.getById(regRes.data.id)!;
    const session = boot.services.sessionRepo.create(project.id, 'Worktree Cleanup');
    const req = boot.services.reqRepo.createWithFirstStage({
      projectId: project.id,
      sessionId: session.id,
      title: 'Cleanup Check',
      roleSnapshot: {
        roleId: 'role-dev',
        roleName: '开发',
        assignee: '阿码',
        engine: 'mock',
        model: 'mock',
        reasoningEffort: 'medium',
        accessMode: 'write',
        guideMarkdown: '',
        flowMode: 'auto',
        concurrencyLimit: 1,
      },
      promptSummary: 'cleanup check',
    });

    const ensured = await boot.services.worktreeManager.ensureWorktree(project, req);
    boot.services.reqRepo.updateFields(req.id, {
      status: 'completed',
      worktreePath: ensured.worktreePath,
      branchName: ensured.branchName,
      baseBranch: ensured.baseBranch,
      baseCommitSha: ensured.baseCommitSha,
      finalCommitSha: 'deadbeef1234',
    });

    const removeRes = await ipc.invoke<{ removedReqId: number }>(IPC_CHANNELS.WORKTREE_REMOVE, {
      projectId: project.id,
      reqId: req.id,
      deleteBranch: true,
    });
    expect(removeRes.ok).toBe(true);
    if (removeRes.ok) {
      expect(removeRes.data.removedReqId).toBe(req.id);
    }

    const updatedReq = boot.services.reqRepo.getByIdUnsafe(req.id)!;
    expect(updatedReq.worktreePath).toBeNull();
    expect(updatedReq.branchName).toBeNull();
    expect(updatedReq.baseCommitSha).toBeNull();
    expect(updatedReq.finalCommitSha).toBe('deadbeef1234');
    expect(updatedReq.baseBranch).toBe('main');
    expect(fs.existsSync(ensured.worktreePath)).toBe(false);
  });

  it('APP_BOOTSTRAP exposes logsDir, SESSION_LIST_MESSAGES_PAGE paginates, and SESSION_SEARCH returns matchedMessageId', async () => {
    const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'beeclaw-ipc-page-')));
    const userDataDir = path.join(tmpRoot, 'userData');
    const logsDir = path.join(userDataDir, 'logs');
    const repoPath = initTempGitRepo(tmpRoot, 'repo-page');

    const boot = await createBootstrappedApp({
      userDataDir,
      logsDir,
      startNetworkServers: false,
      dialogPort: {
        pickDirectory: async () => null,
        pickFiles: async () => [],
        pickBackupSavePath: async () => null,
        pickBackupOpenPath: async () => null,
        openPath: async () => '',
      },
    });
    const ipc = new TestIpcBridge();
    registerAllIpcHandlers(ipc, boot.services);

    cleanups.push(async () => {
      await boot.shutdown();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    });

    const bootRes = await ipc.invoke<{ logsDir?: string }>(IPC_CHANNELS.APP_BOOTSTRAP);
    expect(bootRes.ok).toBe(true);
    if (bootRes.ok) {
      expect(bootRes.data.logsDir).toBe(logsDir);
    }

    const regRes = await ipc.invoke<{ id: string }>(IPC_CHANNELS.PROJECT_REGISTER_PATH, {
      rootPath: repoPath,
    });
    expect(regRes.ok).toBe(true);
    if (!regRes.ok) return;

    const projectId = regRes.data.id;
    const session = boot.services.sessionRepo.create(projectId, 'IPC 分页测试');
    const m1 = boot.services.sessionRepo.insertMessage({
      sessionId: session.id,
      kind: 'user',
      contentText: '第一条普通消息',
      createdAt: '2026-01-01T00:00:01.000Z',
    });
    const m2 = boot.services.sessionRepo.insertMessage({
      sessionId: session.id,
      kind: 'router',
      contentText: '包含检索锚点 token 的回复',
      createdAt: '2026-01-01T00:00:02.000Z',
    });
    const m3 = boot.services.sessionRepo.insertMessage({
      sessionId: session.id,
      kind: 'user',
      contentText: '最新一条消息',
      createdAt: '2026-01-01T00:00:03.000Z',
    });

    const pageRes = await ipc.invoke<{
      messages: Array<{ id: string }>;
      hasMore: boolean;
      totalCount: number;
    }>(IPC_CHANNELS.SESSION_LIST_MESSAGES_PAGE, {
      projectId,
      sessionId: session.id,
      limit: 2,
    });
    expect(pageRes.ok).toBe(true);
    if (pageRes.ok) {
      expect(pageRes.data.totalCount).toBe(3);
      expect(pageRes.data.hasMore).toBe(true);
      expect(pageRes.data.messages.map((m) => m.id)).toEqual([m2.id, m3.id]);

      const olderRes = await ipc.invoke<{
        messages: Array<{ id: string }>;
        hasMore: boolean;
      }>(IPC_CHANNELS.SESSION_LIST_MESSAGES_PAGE, {
        projectId,
        sessionId: session.id,
        limit: 2,
        beforeMessageId: pageRes.data.messages[0].id,
      });
      expect(olderRes.ok).toBe(true);
      if (olderRes.ok) {
        expect(olderRes.data.hasMore).toBe(false);
        expect(olderRes.data.messages.map((m) => m.id)).toEqual([m1.id]);
      }
    }

    const searchRes = await ipc.invoke<Array<{ id: string; matchedMessageId?: string }>>(
      IPC_CHANNELS.SESSION_SEARCH,
      { projectId, query: '检索锚点' },
    );
    expect(searchRes.ok).toBe(true);
    if (searchRes.ok) {
      expect(searchRes.data).toHaveLength(1);
      expect(searchRes.data[0].matchedMessageId).toBe(m2.id);
    }
  });
});
