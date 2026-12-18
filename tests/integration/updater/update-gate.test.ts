import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ERROR_CODES } from '@shared/constants';
import type { RequirementCardDto } from '@shared/domain';
import type { NavigateToRequirementEvent, UpdaterStateEvent } from '@shared/ipc';
import { BackupService } from '@main/backup/backup-service';
import { openDatabase, type SqliteDatabase } from '@main/db/database';
import { runMigrations } from '@main/db/migration-runner';
import { AppSettingsRepository } from '@main/db/repositories/app-settings-repository';
import { GuardrailRepository } from '@main/db/repositories/guardrail-repository';
import { ProjectRepository } from '@main/db/repositories/project-repository';
import { RequirementRepository } from '@main/db/repositories/requirement-repository';
import { RoleRepository } from '@main/db/repositories/role-repository';
import { SessionRepository } from '@main/db/repositories/session-repository';
import { IpcEventBus } from '@main/ipc/event-bus';
import { AppLogger } from '@main/logging/app-logger';
import {
  buildNotificationCopy,
  NotificationService,
  shouldNotifyRequirementTransition,
} from '@main/notifications';
import { buildTrayMenuState, shouldMinimizeToTrayOnClose } from '@main/tray';
import {
  UpdaterService,
  type AutoUpdaterDriver,
  type AutoUpdaterProgressInfo,
  type AutoUpdaterUpdateInfo,
} from '@main/updater/updater-service';

type DriverListener =
  | (() => void)
  | ((info: AutoUpdaterUpdateInfo) => void)
  | ((progress: AutoUpdaterProgressInfo) => void)
  | ((error: Error) => void);

class MockAutoUpdaterDriver implements AutoUpdaterDriver {
  private readonly handlers = new Map<string, DriverListener[]>();
  quitAndInstallCalls: Array<{ isSilent: boolean; isForceRunAfter: boolean }> = [];

  on(event: 'checking-for-update', listener: () => void): void;
  on(event: 'update-available', listener: (info: AutoUpdaterUpdateInfo) => void): void;
  on(event: 'update-not-available', listener: (info: AutoUpdaterUpdateInfo) => void): void;
  on(event: 'download-progress', listener: (progress: AutoUpdaterProgressInfo) => void): void;
  on(event: 'update-downloaded', listener: (info: AutoUpdaterUpdateInfo) => void): void;
  on(event: 'error', listener: (error: Error) => void): void;
  on(event: string, listener: DriverListener): void {
    const list = this.handlers.get(event) ?? [];
    list.push(listener);
    this.handlers.set(event, list);
  }

  emit(event: string, payload?: unknown): void {
    for (const fn of this.handlers.get(event) ?? []) {
      (fn as (arg?: unknown) => void)(payload);
    }
  }

  async checkForUpdates(): Promise<unknown> {
    this.emit('update-available', {
      version: '0.2.0',
      releaseNotes: 'Added Phase 3 observability',
    });
    return { version: '0.2.0' };
  }

  async downloadUpdate(): Promise<unknown> {
    this.emit('download-progress', { percent: 55.4 });
    this.emit('update-downloaded', { version: '0.2.0' });
    return undefined;
  }

  quitAndInstall(isSilent = false, isForceRunAfter = true): void {
    this.quitAndInstallCalls.push({ isSilent, isForceRunAfter });
  }
}

function makeRequirement(overrides: Partial<RequirementCardDto> = {}): RequirementCardDto {
  const now = new Date().toISOString();
  return {
    id: 1,
    projectId: 'proj-1',
    sessionId: 'sess-1',
    title: 'Implement Updater Gate',
    currentStageId: 'stg-1',
    currentRoleId: 'role-dev',
    roleName: '开发',
    assignee: '阿码',
    engine: 'mock',
    engineLabel: 'MockAdapter',
    model: 'mock-worker',
    status: 'running',
    reviewKind: null,
    pauseReason: null,
    pausedFromStatus: null,
    pendingInteractionId: null,
    pendingInteractionType: null,
    pendingDecision: null,
    pendingGuardrail: null,
    activeExecutionId: null,
    priorityTier: 1,
    queueOrder: 1,
    autoRelayHops: 0,
    branchName: 'sa/1-updater',
    worktreePath: null,
    workspaceMode: 'direct',
    baseBranch: 'main',
    baseCommitSha: null,
    finalCommitSha: null,
    lastReportSummary: '',
    statusSubInfo: '',
    diffViolations: [],
    usage: null,
    pendingFollowupCount: 0,
    diffStats: null,
    createdAt: now,
    updatedAt: now,
    pipeline: null,
    pipelineTemplateId: null,
    currentNodeId: null,
    reworkRound: 0,
    nextOwner: 'worker',
    ...overrides,
  };
}

describe('Phase 3 UpdaterService, Tray Helpers & NotificationService', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    for (const fn of cleanups.splice(0)) {
      fn();
    }
  });

  function setupUpdaterEnv(options?: { unsignedMac?: boolean }) {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'beeclaw-updater-test-'));
    const dbPath = path.join(tmpRoot, 'beeclaw.sqlite');
    const backupsDir = path.join(tmpRoot, 'backups');
    const logsDir = path.join(tmpRoot, 'logs');
    const db: SqliteDatabase = openDatabase(dbPath);
    runMigrations(db, { dbPath, backupsDir });

    const settingsRepo = new AppSettingsRepository(db);
    const projectRepo = new ProjectRepository(db);
    const roleRepo = new RoleRepository(db);
    const sessionRepo = new SessionRepository(db);
    const reqRepo = new RequirementRepository(db);
    const guardrailRepo = new GuardrailRepository(db);
    const logger = new AppLogger({ logsDir, level: 'INFO' });
    const eventBus = new IpcEventBus();
    const emittedStates: UpdaterStateEvent[] = [];
    const navigatedEvents: NavigateToRequirementEvent[] = [];

    eventBus.registerTarget({
      isDestroyed: () => false,
      send: (channel, payload) => {
        if (channel === 'event:updater-state') {
          emittedStates.push(payload as UpdaterStateEvent);
        }
        if (channel === 'event:navigate-to-requirement') {
          navigatedEvents.push(payload as NavigateToRequirementEvent);
        }
      },
    });

    const backupService = new BackupService(
      db,
      backupsDir,
      settingsRepo,
      roleRepo,
      guardrailRepo,
      projectRepo,
      reqRepo,
      logger,
    );
    const driver = new MockAutoUpdaterDriver();
    const beforeInstall = vi.fn(async () => {});
    const updater = new UpdaterService({
      reqRepo,
      backupService,
      eventBus,
      logger,
      driver,
      currentVersion: '0.1.0',
      isUnsignedMac: async () => options?.unsignedMac ?? false,
      beforeInstall,
    });

    cleanups.push(() => {
      db.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    });

    return {
      backupsDir,
      projectRepo,
      sessionRepo,
      reqRepo,
      eventBus,
      logger,
      driver,
      updater,
      beforeInstall,
      emittedStates,
      navigatedEvents,
    };
  }

  it('enforces cross-project active-task gate, writes auto-before-update snapshot, and completes installUpdate', async () => {
    const env = setupUpdaterEnv({ unsignedMac: false });

    const projA = env.projectRepo.create({
      name: 'ProjA',
      rootPath: '/tmp/proj-a',
      baseBranch: 'main',
      worktreeDir: '.beeclaw-worktrees',
    });
    const sessA = env.sessionRepo.create(projA.id, 'Main');
    env.projectRepo.create({
      name: 'ProjB',
      rootPath: '/tmp/proj-b',
      baseBranch: 'main',
      worktreeDir: '.beeclaw-worktrees',
      activate: true,
    });

    const checkState = await env.updater.checkForUpdates();
    expect(checkState.status).toBe('available');
    expect(checkState.version).toBe('0.2.0');
    expect(checkState.downloadUrl).toBe('https://github.com/beeclaw/beeclaw/releases/tag/v0.2.0');

    // P3-4: unconfirmed installUpdate must be rejected
    await expect(env.updater.installUpdate({ confirm: false })).rejects.toMatchObject({
      code: ERROR_CODES.ERR_VALIDATION_FAILED,
    });

    // P2-1: installUpdate before download completes must be rejected without teardown/snapshot
    await expect(env.updater.installUpdate({ confirm: true })).rejects.toMatchObject({
      code: ERROR_CODES.ERR_UPDATE_NOT_READY,
    });
    expect(env.beforeInstall).not.toHaveBeenCalled();
    expect(env.driver.quitAndInstallCalls).toHaveLength(0);

    const dlState = await env.updater.downloadUpdate();
    expect(dlState.status).toBe('downloaded');
    expect(env.emittedStates.some((s) => s.status === 'downloading' && s.percent === 55)).toBe(true);

    // Active task in non-active ProjA must block installUpdate
    const req = env.reqRepo.createWithFirstStage({
      projectId: projA.id,
      sessionId: sessA.id,
      title: 'Running Task',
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
      promptSummary: 'keep running',
    });

    await expect(env.updater.installUpdate()).rejects.toMatchObject({
      code: ERROR_CODES.ERR_ACTIVE_TASKS_BLOCKING,
    });
    expect(env.driver.quitAndInstallCalls).toHaveLength(0);

    // Pause task -> installUpdate writes pre-update backup snapshot and triggers quitAndInstall
    env.reqRepo.updateFields(req.id, { status: 'paused', pauseReason: 'manual_global' });
    const installRes = await env.updater.installUpdate();
    expect(installRes.started).toBe(true);
    expect(installRes.snapshotPath).toBeTruthy();
    expect(fs.existsSync(installRes.snapshotPath!)).toBe(true);
    expect(path.basename(installRes.snapshotPath!)).toMatch(/^auto-before-update-/);
    expect(env.beforeInstall).toHaveBeenCalledTimes(1);
    expect(env.driver.quitAndInstallCalls).toEqual([{ isSilent: false, isForceRunAfter: true }]);
  });

  it('degrades gracefully on unsigned macOS builds with unsupported-unsigned and DMG release link', async () => {
    const env = setupUpdaterEnv({ unsignedMac: true });

    const checkState = await env.updater.checkForUpdates();
    expect(checkState.status).toBe('available');

    const dlState = await env.updater.downloadUpdate();
    expect(dlState.status).toBe('unsupported-unsigned');
    expect(dlState.downloadUrl).toBe('https://github.com/beeclaw/beeclaw/releases/tag/v0.2.0');

    const installRes = await env.updater.installUpdate();
    expect(installRes.started).toBe(false);
    expect(installRes.unsupportedUnsigned).toBe(true);
    expect(installRes.snapshotPath).toBeTruthy();
    expect(fs.existsSync(installRes.snapshotPath!)).toBe(true);
    expect(env.driver.quitAndInstallCalls).toHaveLength(0);
  });

  it('Tray helpers compute close minimization & dynamic pause/resume menu labels accurately', () => {
    expect(shouldMinimizeToTrayOnClose('tray', false, true)).toBe(true);
    expect(shouldMinimizeToTrayOnClose('tray', false, false)).toBe(false);
    expect(shouldMinimizeToTrayOnClose('tray', true, true)).toBe(false);
    expect(shouldMinimizeToTrayOnClose('quit', false, true)).toBe(false);

    expect(
      buildTrayMenuState({
        runningCount: 2,
        queuedCount: 1,
        pausedCount: 0,
        activeBlockingCount: 3,
      }),
    ).toEqual({
      statusLabel: '运行 2 · 排队 1 · 暂停 0',
      actionKind: 'pause',
      actionLabel: '全局暂停全部活跃任务',
    });

    expect(
      buildTrayMenuState({
        runningCount: 0,
        queuedCount: 0,
        pausedCount: 2,
        activeBlockingCount: 0,
        activeProjectPausedCount: 2,
      }),
    ).toEqual({
      statusLabel: '运行 0 · 排队 0 · 暂停 2',
      actionKind: 'resume',
      actionLabel: '恢复当前项目已暂停任务',
      resumeScope: 'active',
    });

    expect(
      buildTrayMenuState({
        runningCount: 0,
        queuedCount: 0,
        pausedCount: 2,
        activeBlockingCount: 0,
        activeProjectPausedCount: 0,
      }),
    ).toEqual({
      statusLabel: '运行 0 · 排队 0 · 暂停 2',
      actionKind: 'resume',
      actionLabel: '恢复全部项目已暂停任务',
      resumeScope: 'all',
    });

    const env = setupUpdaterEnv();
    const p1 = env.projectRepo.create({
      name: 'P1',
      rootPath: '/tmp/p1',
      baseBranch: 'main',
      worktreeDir: '.wt',
    });
    const p2 = env.projectRepo.create({
      name: 'P2',
      rootPath: '/tmp/p2',
      baseBranch: 'main',
      worktreeDir: '.wt',
      activate: true,
    });
    const s1 = env.sessionRepo.create(p1.id, 'S1');
    const pausedReq = env.reqRepo.createWithFirstStage({
      projectId: p1.id,
      sessionId: s1.id,
      title: 'Paused in P1',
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
      promptSummary: 'paused task',
    });
    env.reqRepo.updateFields(pausedReq.id, { status: 'paused', pauseReason: 'manual_global' });
    expect(env.reqRepo.getGlobalTrayCounts(p2.id)).toEqual({
      runningCount: 0,
      queuedCount: 0,
      pausedCount: 1,
      activeBlockingCount: 0,
      activeProjectPausedCount: 0,
    });
  });

  it('NotificationService skips focused windows & visible open drawers, fires on background transitions, and emits click navigation', () => {
    const env = setupUpdaterEnv();
    const shown: Array<{ title: string; body: string; triggerClick: () => void }> = [];
    const onShowWindow = vi.fn();

    const notifService = new NotificationService({
      eventBus: env.eventBus,
      logger: env.logger,
      onShowWindow,
      createNotification: (opts) => {
        let clickCb: (() => void) | null = null;
        return {
          on: (_ev, cb) => {
            clickCb = cb;
          },
          show: () => {
            shown.push({
              ...opts,
              triggerClick: () => clickCb?.(),
            });
          },
        };
      },
    });

    expect(
      shouldNotifyRequirementTransition({
        prevStatus: 'running',
        prevInteractionId: null,
        nextStatus: 'review',
        nextInteractionId: null,
        notifyAll: true,
        isWindowFocused: true,
        isWindowVisible: true,
      }),
    ).toBe(false);

    // P3-1: visible window with matching drawer open suppresses notification even if unfocused
    expect(
      shouldNotifyRequirementTransition({
        prevStatus: 'running',
        prevInteractionId: null,
        nextStatus: 'review',
        nextInteractionId: null,
        notifyAll: true,
        isWindowFocused: false,
        isWindowVisible: true,
        isCurrentDrawerOpen: true,
      }),
    ).toBe(false);

    // Hidden/minimized window still notifies even if that drawer was previously open
    expect(
      shouldNotifyRequirementTransition({
        prevStatus: 'running',
        prevInteractionId: null,
        nextStatus: 'review',
        nextInteractionId: null,
        notifyAll: true,
        isWindowFocused: false,
        isWindowVisible: false,
        isCurrentDrawerOpen: true,
      }),
    ).toBe(true);

    // First notify while focused -> suppressed
    const reviewReq = makeRequirement({
      id: 42,
      status: 'review',
      reviewKind: 'final',
    });
    expect(
      notifService.notifyIfNeeded(reviewReq, {
        notifyAll: true,
        isWindowFocused: true,
        isWindowVisible: true,
      }),
    ).toBe(false);
    expect(shown).toHaveLength(0);

    // Transition into guardrail while window hidden/unfocused -> shown
    const h1Req = makeRequirement({
      id: 42,
      status: 'decision',
      pendingInteractionType: 'guardrail',
      pendingInteractionId: 'grd-99',
    });
    expect(
      notifService.notifyIfNeeded(h1Req, {
        notifyAll: true,
        isWindowFocused: false,
        isWindowVisible: true,
      }),
    ).toBe(true);
    expect(shown).toHaveLength(1);
    expect(buildNotificationCopy(h1Req).title).toContain('安全审批');

    // Clicking notification restores window & navigates to exact requirement
    shown[0].triggerClick();
    expect(onShowWindow).toHaveBeenCalledTimes(1);
    expect(env.navigatedEvents).toEqual([
      {
        projectId: 'proj-1',
        sessionId: 'sess-1',
        requirementId: 42,
      },
    ]);
  });
});
