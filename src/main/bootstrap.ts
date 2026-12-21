import type { RequirementCardDto } from '@shared/domain';
import path from 'node:path';
import { openDatabase, type SqliteDatabase } from './db/database';
import { runMigrations } from './db/migration-runner';
import { AppSettingsRepository } from './db/repositories/app-settings-repository';
import { GuardrailRepository } from './db/repositories/guardrail-repository';
import { McpIdempotencyRepository } from './db/repositories/mcp-idempotency-repository';
import { MemoryRepository } from './db/repositories/memory-repository';
import { ProjectRepository } from './db/repositories/project-repository';
import { RequirementRepository } from './db/repositories/requirement-repository';
import { RoleRepository } from './db/repositories/role-repository';
import { SessionRepository } from './db/repositories/session-repository';
import { StageRepository } from './db/repositories/stage-repository';
import { BackupService } from './backup/backup-service';
import { CodexAdapter, resolveRouterWorkspaceDir } from './engine/codex-adapter';
import { MockAdapter } from './engine/mock-adapter';
import {
  getCachedShellPathInfo,
  initLoginShellPath,
  resolveEffectivePath,
} from './engine/shell-path';
import { DiffService } from './git/diff-service';
import { ExternalToolsService } from './git/external-tools';
import { GitService } from './git/git-service';
import { HeadWatcher } from './git/head-watcher';
import { WorktreeManager } from './git/worktree-manager';
import { GuardrailHookServer } from './guardrail/guardrail-hook-server';
import { PendingGuardrailRegistry } from './guardrail/mock-guardrail-handle';
import { ActiveProcessRegistry } from './guardrail/process-tree-killer';
import { cleanupExpiredScratchDirs } from './guardrail/sandbox-roots';
import { IpcEventBus } from './ipc/event-bus';
import type { AppServices, DialogPort } from './ipc/register-all';
import { AppLogger } from './logging/app-logger';
import {
  RouterThoughtLogTracker,
  resolveWorkerEventLogLevel,
} from './logging/log-level-helpers';
import { LocalHttpMcpBridge } from './mcp/local-http-mcp-bridge';
import { RouterToolsService } from './mcp/router-tools';
import { WorkerToolsService } from './mcp/worker-tools';
import { DirectService } from './orchestrator/direct-service';
import { RouterLoop } from './orchestrator/router-loop';
import { Scheduler } from './orchestrator/scheduler';
import { StageDocumentStore } from './orchestrator/stage-document-store';
import { UpdaterService, type AutoUpdaterDriver } from './updater/updater-service';

export interface BootstrapOptions {
  userDataDir: string;
  logsDir: string;
  dbPath?: string;
  dialogPort: DialogPort;
  stepDelayMs?: number;
  routerRetryBaseDelayMs?: number;
  startNetworkServers?: boolean;
  updaterDriver?: AutoUpdaterDriver | null;
  isUnsignedMac?: () => Promise<boolean>;
  beforeUpdateInstall?: () => Promise<void>;
  onRequirementNotification?: (req: RequirementCardDto) => void;
  onTrayRefresh?: () => void;
}

export interface BootstrappedApp {
  services: AppServices;
  db: SqliteDatabase;
  mcpBridge: LocalHttpMcpBridge;
  guardrailServer: GuardrailHookServer;
  restartInterruptedCount: number;
  shutdown: () => Promise<void>;
}

export async function createBootstrappedApp(
  options: BootstrapOptions,
): Promise<BootstrappedApp> {
  const dbPath = options.dbPath ?? path.join(options.userDataDir, 'beeclaw.sqlite');
  const backupsDir = path.join(options.userDataDir, 'backups');

  const db = openDatabase(dbPath);
  runMigrations(db, { dbPath, backupsDir });

  const settingsRepo = new AppSettingsRepository(db);
  const projectRepo = new ProjectRepository(db);
  const roleRepo = new RoleRepository(db);
  const sessionRepo = new SessionRepository(db);
  const reqRepo = new RequirementRepository(db);
  const stageRepo = new StageRepository(db);
  const memoryRepo = new MemoryRepository(db);
  const guardrailRepo = new GuardrailRepository(db);
  const idemRepo = new McpIdempotencyRepository(db);

  if (!getCachedShellPathInfo().probed && !process.env.VITEST) {
    await initLoginShellPath();
  }

  const initialSettings = settingsRepo.getAll();
  const appLogger = new AppLogger({
    logsDir: options.logsDir,
    level: initialSettings.logLevel,
  });
  const expiredDeleted = appLogger.cleanupExpiredLogs(initialSettings.logRetentionDays);
  const expiredScratchDeleted = cleanupExpiredScratchDirs(options.userDataDir, 7);

  // D30 / P0-5: Startup recovery scan turns leftover running/H1 into interrupted
  const restartInterruptedCount = reqRepo.markRestartInterrupted();
  const shellPathSnapshot = resolveEffectivePath({ extraPath: initialSettings.extraPath });
  appLogger.logApp('app.bootstrap.start', 'BeeClaw backend initialized', {
    dbPath,
    logsDir: options.logsDir,
    logLevel: initialSettings.logLevel,
    restartInterruptedCount,
    expiredLogsDeleted: expiredDeleted,
    expiredScratchDeleted,
    shellPathProbed: shellPathSnapshot.shellProbed,
    shellPathFound: shellPathSnapshot.shellPathFound,
    pathEntriesCount: shellPathSnapshot.entries.length,
  });

  const eventBus = new IpcEventBus();

  const routerTools = new RouterToolsService(
    db,
    settingsRepo,
    projectRepo,
    roleRepo,
    sessionRepo,
    reqRepo,
    stageRepo,
    idemRepo,
  );
  const stageDocStore = new StageDocumentStore(path.join(options.userDataDir, 'artifacts'));
  const workerTools = new WorkerToolsService(db, reqRepo, stageRepo, idemRepo, stageDocStore);
  const mcpBridge = new LocalHttpMcpBridge(routerTools, workerTools);
  const guardrailRegistry = new PendingGuardrailRegistry();
  const guardrailServer = new GuardrailHookServer(
    projectRepo,
    reqRepo,
    stageRepo,
    guardrailRepo,
    guardrailRegistry,
  );

  if (options.startNetworkServers !== false) {
    await mcpBridge.start();
    await guardrailServer.start();
  }

  const gitService = new GitService();
  const worktreeManager = new WorktreeManager(gitService);
  const diffService = new DiffService(gitService);
  const externalTools = new ExternalToolsService(options.dialogPort);
  const headWatcher = new HeadWatcher(gitService, projectRepo, (ev) => {
    eventBus.emitProjectBranchChanged(ev);
  });

  const scheduler = new Scheduler(
    db,
    settingsRepo,
    projectRepo,
    roleRepo,
    sessionRepo,
    reqRepo,
    stageRepo,
    memoryRepo,
    mcpBridge,
    guardrailServer,
    15_000,
    {
      gitService,
      worktreeManager,
      diffService,
      guardrailRepo,
      headWatcher,
      logsDir: options.logsDir,
      userDataDir: options.userDataDir,
      stageDocStore,
    },
  );
  routerTools.setOutboxRepository(scheduler.outboxRepo);

  const activeProcessRegistry = new ActiveProcessRegistry();
  const codexAdapter = new CodexAdapter(
    settingsRepo,
    options.userDataDir,
    mcpBridge,
    guardrailServer,
    activeProcessRegistry,
  );
  scheduler.registerAdapter(codexAdapter);

  const mockAdapter = new MockAdapter(mcpBridge, guardrailServer, {
    stepDelayMs: options.stepDelayMs ?? 15,
  });
  scheduler.registerAdapter(mockAdapter);

  const routerWorkspaceDir = resolveRouterWorkspaceDir(options.userDataDir);
  const routerLoop = new RouterLoop(
    db,
    settingsRepo,
    projectRepo,
    roleRepo,
    sessionRepo,
    reqRepo,
    memoryRepo,
    mcpBridge,
    scheduler,
    options.routerRetryBaseDelayMs ?? 1000,
    routerWorkspaceDir,
  );
  routerLoop.setCodeMapService(scheduler.codeMapService);
  routerLoop.setGuardrailRepository(guardrailRepo);

  const directService = new DirectService(
    db,
    reqRepo,
    stageRepo,
    roleRepo,
    sessionRepo,
    scheduler.outboxRepo,
    scheduler.cardPublisher,
  );
  const backupService = new BackupService(
    db,
    backupsDir,
    settingsRepo,
    roleRepo,
    guardrailRepo,
    projectRepo,
    reqRepo,
    appLogger,
    (overridePath) => codexAdapter.setImportedOverrideFallbackPath(overridePath),
  );
  const updaterService = new UpdaterService({
    reqRepo,
    backupService,
    eventBus,
    logger: appLogger,
    driver: options.updaterDriver,
    isUnsignedMac: options.isUnsignedMac,
    beforeInstall: options.beforeUpdateInstall,
  });

  const lastLoggedReqStatus = new Map<number, string>();

  const emitReqUpdate = (req: RequirementCardDto | null) => {
    if (!req) return;
    const settings = settingsRepo.getAll();
    const capsule = reqRepo.getCapsuleSummary(req.projectId, settings.maxConcurrency);
    eventBus.emitRequirementUpdated({
      projectId: req.projectId,
      sessionId: req.sessionId,
      requirement: req,
      capsule,
    });
    const statusKey = `${req.currentStageId ?? ''}|${req.status}|${req.reviewKind ?? ''}|${req.statusSubInfo ?? ''}|${req.finalCommitSha ?? ''}`;
    if (lastLoggedReqStatus.get(req.id) !== statusKey) {
      lastLoggedReqStatus.set(req.id, statusKey);
      appLogger.logWorker({
        reqId: req.id,
        stageId: req.currentStageId ?? undefined,
        roleSlug: req.currentRoleId,
        event: `worker.status.${req.status}`,
        msg: `${req.roleName}: ${req.statusSubInfo || req.status}`,
        meta: {
          status: req.status,
          reviewKind: req.reviewKind,
          branchName: req.branchName,
          finalCommitSha: req.finalCommitSha,
        },
      });
    }
    options.onRequirementNotification?.(req);
    options.onTrayRefresh?.();
  };

  const emitBannerUpdate = () => {
    const active = projectRepo.getActive();
    eventBus.emitSystemBannerChanged({
      restartInterruptedCount: active ? reqRepo.countInterruptedInProject(active.id) : 0,
      completedWorktreeCount: active ? reqRepo.countCompletedWithWorktree(active.id) : 0,
    });
    options.onTrayRefresh?.();
  };

  routerTools.setHooks({
    onRequirementUpdated: (req) => {
      emitReqUpdate(req);
      routerLoop.attachRequirementChipToActiveTurn(req);
    },
    onScheduleRequested: (projectId) => scheduler.scheduleNext(projectId),
    onCancelActiveExecution: (reqId, reason) => scheduler.cancelActiveExecution(reqId, reason),
    onMessageCreated: (sessionId, msg) => {
      eventBus.emitRouterStream({
        sessionId,
        messageId: msg.id,
        phase: 'completed',
        message: msg,
      });
    },
    onMessageUpdated: (sessionId, msg) => {
      eventBus.emitRouterStream({
        sessionId,
        messageId: msg.id,
        phase: 'completed',
        message: msg,
      });
    },
  });

  workerTools.setHooks({
    onRequirementUpdated: emitReqUpdate,
  });

  directService.setHooks({
    onRequirementUpdated: emitReqUpdate,
    onStageQueued: (req) => {
      if (req.currentStageId) {
        const stage = stageRepo.getById(req.currentStageId);
        if (stage) {
          scheduler.publishStageHandoffCard(req, stage, 'queued');
        }
      }
    },
    onScheduleRequested: (projectId) => scheduler.scheduleNext(projectId),
    onMessageCreated: (sessionId, msg) => {
      eventBus.emitRouterStream({
        sessionId,
        messageId: msg.id,
        phase: 'completed',
        message: msg,
      });
    },
  });

  const routerThoughtLogTracker = new RouterThoughtLogTracker();

  routerLoop.setCallbacks({
    onRouterStream: ({ meta, ...streamPayload }) => {
      eventBus.emitRouterStream(streamPayload);
      if (streamPayload.message.kind === 'user') {
        appLogger.logRouter(
          'chat.user_message',
          'User message received',
          {
            sessionId: streamPayload.sessionId,
            messageId: streamPayload.messageId,
          },
          'INFO',
        );
      } else if (streamPayload.phase === 'thought') {
        const newTools = routerThoughtLogTracker.extractNewTerminalToolLogs(
          streamPayload.messageId,
          streamPayload.message.thought,
        );
        for (const tc of newTools) {
          appLogger.logRouter(
            'router.tool_call',
            `Router tool ${tc.tool} ${tc.status}`,
            {
              sessionId: streamPayload.sessionId,
              messageId: streamPayload.messageId,
              tool: tc.tool,
              summary: tc.summary,
              status: tc.status,
            },
            tc.status === 'failed' ? 'WARN' : 'DEBUG',
          );
        }
      } else if (streamPayload.phase !== 'text') {
        if (
          streamPayload.phase === 'completed' ||
          streamPayload.phase === 'aborted' ||
          streamPayload.phase === 'error'
        ) {
          routerThoughtLogTracker.clear(streamPayload.messageId);
        }
        appLogger.logRouter(
          `router.${streamPayload.phase}`,
          `Router turn ${streamPayload.phase}`,
          {
            sessionId: streamPayload.sessionId,
            messageId: streamPayload.messageId,
            kind: streamPayload.message.kind,
            routerTokens: routerLoop.getSessionRouterTokens(streamPayload.sessionId),
            ...(meta ?? {}),
          },
          streamPayload.phase === 'error' ? 'ERROR' : 'INFO',
        );
      }
    },
    onMessageUpdated: (sessionId, msg) => {
      eventBus.emitRouterStream({
        sessionId,
        messageId: msg.id,
        phase: 'completed',
        message: msg,
      });
    },
    onRequirementUpdated: emitReqUpdate,
  });

  scheduler.setCallbacks({
    onRequirementUpdated: emitReqUpdate,
    onWorkerEvent: (projectId, sessionId, reqId, stageId, ev, roleId) => {
      eventBus.enqueueWorkerEvent(projectId, sessionId, reqId, stageId, ev);
      const logLevel = resolveWorkerEventLogLevel(ev);
      const logMeta: Record<string, unknown> = { ...ev.payload };
      if (typeof logMeta.output === 'string' && logMeta.output.length > 2048) {
        logMeta.output = `${logMeta.output.slice(0, 2048)}\n... [truncated, total=${logMeta.output.length} chars]`;
      }
      if (typeof logMeta.command === 'string' && logMeta.command.length > 500) {
        logMeta.command = `${logMeta.command.slice(0, 500)}...`;
      }
      appLogger.logWorker({
        reqId,
        stageId,
        roleSlug: roleId,
        level: logLevel,
        event: `worker.${ev.eventType}`,
        msg: `Worker ${ev.eventType}`,
        meta: logMeta,
      });
    },
    onGuardrailPending: (req) => {
      if (req.pendingGuardrail) {
        appLogger.logWorker({
          reqId: req.id,
          stageId: req.currentStageId ?? undefined,
          roleSlug: req.currentRoleId,
          level: 'WARN',
          event: 'hook.pre_tool_use',
          msg: `Guardrail triggered: ${req.pendingGuardrail.ruleName}`,
          meta: {
            ruleName: req.pendingGuardrail.ruleName,
            commandOrPath: req.pendingGuardrail.commandOrPath,
          },
        });
        eventBus.emitGuardrailPending({
          projectId: req.projectId,
          sessionId: req.sessionId,
          requirementId: req.id,
          stageId: req.currentStageId ?? '',
          executionId: req.pendingGuardrail.executionId,
          interactionId: req.pendingGuardrail.interactionId,
          ruleName: req.pendingGuardrail.ruleName,
          commandOrPath: req.pendingGuardrail.commandOrPath,
        });
      }
    },
    onMessageCreated: (sessionId, msg) => {
      eventBus.emitRouterStream({
        sessionId,
        messageId: msg.id,
        phase: 'completed',
        message: msg,
      });
    },
    onMessageUpserted: (ev) => {
      eventBus.emitMessageUpserted(ev);
    },
    onSystemBannerChanged: emitBannerUpdate,
  });

  scheduler.start();
  await headWatcher.watchProject(projectRepo.getActive());

  let activeDrawerReqId: number | null = null;

  const services: AppServices = {
    db,
    userDataDir: options.userDataDir,
    logsDir: options.logsDir,
    settingsRepo,
    projectRepo,
    roleRepo,
    sessionRepo,
    reqRepo,
    stageRepo,
    memoryRepo,
    guardrailRepo,
    scheduler,
    routerLoop,
    directService,
    stageDocStore,
    backupService,
    gitService,
    worktreeManager,
    headWatcher,
    diffService,
    externalTools,
    codexAdapter,
    mockAdapter,
    activeProcessRegistry,
    appLogger,
    updaterService,
    eventBus,
    dialogPort: options.dialogPort,
    getActiveDrawerReqId: () => activeDrawerReqId,
    setActiveDrawerReqId: (reqId) => {
      activeDrawerReqId = reqId;
    },
  };

  return {
    services,
    db,
    mcpBridge,
    guardrailServer,
    restartInterruptedCount,
    shutdown: async () => {
      appLogger.logApp('app.shutdown.start', 'Shutting down BeeClaw backend services');
      headWatcher.stop();
      eventBus.flushWorkerBatches();
      await routerLoop.shutdownAll();
      await scheduler.shutdownAll();
      await activeProcessRegistry.killAll('app_quit');
      await mcpBridge.stop();
      await guardrailServer.stop();
      appLogger.logApp('app.shutdown.complete', 'BeeClaw backend shutdown complete');
      await appLogger.flush();
      appLogger.flushSync();
      db.close();
    },
  };
}
