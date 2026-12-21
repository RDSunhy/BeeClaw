import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ERROR_CODES } from '@shared/constants';
import { computeStageRound, resolveEffectiveDeliveryMode } from '@shared/delivery-policy';
import { MCP_TOOL_NAMES } from '@shared/mcp';
import type {
  AccessMode,
  CommitContextDto,
  EngineType,
  MessageDto,
  PauseReason,
  PipelineNodeSpec,
  RequirementCardDto,
  RequirementPipelineSpec,
  RequirementStageDto,
  RoleDto,
  RoleSnapshot,
  StageInputSource,
  WorkerEventDto,
  WorkerEventType,
} from '@shared/domain';
import type { MessageUpsertedEvent } from '@shared/ipc';
import { BeeclawError } from '@shared/result';
import { withTransaction, type SqliteDatabase } from '@main/db/database';
import type { AppSettingsRepository } from '@main/db/repositories/app-settings-repository';
import type { GuardrailRepository } from '@main/db/repositories/guardrail-repository';
import type { MemoryRepository } from '@main/db/repositories/memory-repository';
import type { ProjectRepository } from '@main/db/repositories/project-repository';
import type { RequirementRepository } from '@main/db/repositories/requirement-repository';
import type { RoleRepository } from '@main/db/repositories/role-repository';
import type { SessionRepository } from '@main/db/repositories/session-repository';
import { StageOutboxRepository } from '@main/db/repositories/stage-outbox-repository';
import type { StageRepository } from '@main/db/repositories/stage-repository';
import { WorklogRepository } from '@main/db/repositories/worklog-repository';
import type { AgentAdapter, AgentEvent, AgentTurnHandle } from '@main/engine/agent-adapter';
import type { DiffService } from '@main/git/diff-service';
import type { GitService } from '@main/git/git-service';
import type { HeadWatcher } from '@main/git/head-watcher';
import {
  resolveRequirementWorkspaceDir,
  type WorktreeManager,
} from '@main/git/worktree-manager';
import type { GuardrailHookServer } from '@main/guardrail/guardrail-hook-server';
import type { GuardrailDecisionResult } from '@main/guardrail/mock-guardrail-handle';
import {
  cleanupRequirementScratchDir,
  prepareStageScratchDir,
  resolveApprovedWritableRoots,
} from '@main/guardrail/sandbox-roots';
import type { LocalHttpMcpBridge } from '@main/mcp/local-http-mcp-bridge';
import { ProjectCodeMapService } from './codemap-service';
import { type StageReportSnapshot } from './handoff-context';
import { pickRoleAssignee } from './nickname-picker';
import { buildPipelineSpec } from './pipeline-engine';
import { ShiftService } from './shift-service';
import { SessionCardPublisher } from './session-card-publisher';
import { inferDefaultDocumentTitle, type StageDocumentStore } from './stage-document-store';
import { StageOutboxService } from './stage-outbox-service';
import { assertTransitionAllowed } from './state-machine';
import { StuckDetector, type StuckEvent } from './stuck-detector';
import { TurnIntentBuffer } from './turn-intent-buffer';

export interface SchedulerCallbacks {
  onRequirementUpdated?: (req: RequirementCardDto) => void;
  onWorkerEvent?: (
    projectId: string,
    sessionId: string,
    reqId: number,
    stageId: string,
    ev: WorkerEventDto,
    roleId?: string,
  ) => void;
  onGuardrailPending?: (req: RequirementCardDto) => void;
  onMessageCreated?: (sessionId: string, msg: MessageDto) => void;
  onMessageUpserted?: (ev: MessageUpsertedEvent) => void;
  onSystemBannerChanged?: () => void;
  onRequirementStopped?: (reqId: number) => Promise<void> | void;
}

const MAX_STORED_COMMAND_OUTPUT_CHARS = 16_384;
const QUICK_LANE_SCOPE_MAX_FILES = 8;
const QUICK_LANE_SCOPE_MAX_LINES = 400;
const LAST_ACTIVITY_DB_THROTTLE_MS = 3000;
const THINKING_BUFFER_FLUSH_MS = 80;

interface ActiveExecution {
  executionId: string;
  projectId: string;
  sessionId: string;
  requirementId: number;
  stageId: string;
  roleId: string;
  handle: AgentTurnHandle;
  aborting: boolean;
  postIntentTimer: NodeJS.Timeout | null;
  launchPromise?: Promise<void>;
  readonlyTargetPath?: string | null;
  preTurnRepoFingerprint?: Map<string, string> | null;
  pendingOutboxIds?: string[];
  lastActivityPersistedAtMs: number;
  thinkingBufferText: string;
  thinkingFlushTimer: NodeJS.Timeout | null;
}

export interface SchedulerPhase2Options {
  gitService?: GitService;
  worktreeManager?: WorktreeManager;
  diffService?: DiffService;
  guardrailRepo?: GuardrailRepository;
  headWatcher?: HeadWatcher;
  logsDir?: string;
  userDataDir?: string;
  stageDocStore?: StageDocumentStore;
  outboxRepo?: StageOutboxRepository;
  worklogRepo?: WorklogRepository;
  codeMapService?: ProjectCodeMapService;
}

export class Scheduler {
  private readonly adapters = new Map<EngineType, AgentAdapter>();
  private readonly activeExecutions = new Map<number, ActiveExecution>();
  private switchingLock = false;
  private callbacks: SchedulerCallbacks = {};
  readonly stuckDetector: StuckDetector;
  readonly turnIntentBuffer = new TurnIntentBuffer();
  readonly outboxRepo: StageOutboxRepository;
  readonly worklogRepo: WorklogRepository;
  readonly codeMapService: ProjectCodeMapService;
  readonly cardPublisher: SessionCardPublisher;
  private readonly outboxService: StageOutboxService;
  private readonly shiftService: ShiftService;
  private readonly resolvedUserDataDir: string;

  constructor(
    private readonly db: SqliteDatabase,
    private readonly settingsRepo: AppSettingsRepository,
    private readonly projectRepo: ProjectRepository,
    private readonly roleRepo: RoleRepository,
    private readonly sessionRepo: SessionRepository,
    private readonly reqRepo: RequirementRepository,
    private readonly stageRepo: StageRepository,
    private readonly memoryRepo: MemoryRepository,
    private readonly mcpBridge: LocalHttpMcpBridge,
    private readonly guardrailServer: GuardrailHookServer,
    stuckCheckIntervalMs = 15_000,
    private readonly phase2?: SchedulerPhase2Options,
  ) {
    this.resolvedUserDataDir =
      phase2?.userDataDir ?? path.join(os.tmpdir(), 'beeclaw-runtime-data');
    this.outboxRepo = phase2?.outboxRepo ?? new StageOutboxRepository(db);
    this.worklogRepo = phase2?.worklogRepo ?? new WorklogRepository(db);
    this.codeMapService = phase2?.codeMapService ?? new ProjectCodeMapService(this.resolvedUserDataDir);
    this.outboxService = new StageOutboxService(
      this.outboxRepo,
      this.sessionRepo,
      this.worklogRepo,
      this.codeMapService,
    );
    this.shiftService = new ShiftService(this.stageRepo, this.phase2?.gitService);
    this.cardPublisher = new SessionCardPublisher(this.sessionRepo, phase2?.stageDocStore);

    this.stuckDetector = new StuckDetector((event) => {
      void this.handleStuckDetected(event);
    }, stuckCheckIntervalMs);

    this.mcpBridge.workerTools.setTurnIntentBuffer(this.turnIntentBuffer);
    this.mcpBridge.workerTools.setProjectRepository(this.projectRepo);
    this.mcpBridge.workerTools.setUserDataDir(this.resolvedUserDataDir);
    this.guardrailServer.setTurnIntentBuffer(this.turnIntentBuffer);
    this.guardrailServer.setUserDataDir(this.resolvedUserDataDir);
    this.guardrailServer.setScratchRootResolver((reqId, stgId) =>
      prepareStageScratchDir(this.resolvedUserDataDir, reqId, stgId).rootDir,
    );

    this.guardrailServer.setCallbacks({
      onSuspendForGuardrail: (ev) => {
        this.handleGuardrailSuspended(ev);
      },
      onResumeFromGuardrail: (ev) => {
        this.handleGuardrailResumed(ev);
      },
      onTimeoutOrDisconnect: (ev) => {
        void this.handleGuardrailTimeoutOrDisconnect(ev);
      },
    });
  }

  registerAdapter(adapter: AgentAdapter): void {
    this.adapters.set(adapter.id, adapter);
  }

  getAdapter(id: EngineType): AgentAdapter | undefined {
    return this.adapters.get(id);
  }

  setCallbacks(callbacks: SchedulerCallbacks): void {
    this.callbacks = callbacks;
    this.cardPublisher.setOnMessageUpserted((ev) => {
      callbacks.onMessageUpserted?.(ev);
    });
  }

  publishStageHandoffCard(
    req: RequirementCardDto,
    stage: RequirementStageDto,
    status: 'queued' | 'running',
  ): void {
    const project = this.projectRepo.getById(req.projectId);
    const allStages = this.stageRepo.listByRequirement(req.id);
    const reportsByStageId = this.stageRepo.listStageReportsByRequirement(req.id);
    const memories = this.memoryRepo.listEnabledByProject(req.projectId);
    const effectiveGuardrails = this.phase2?.guardrailRepo && project
      ? this.phase2.guardrailRepo.listEffectiveForProject(project.id, project.guardrailOverride)
      : [];
    const priorDoneStages = allStages
      .filter(
        (s) =>
          s.id !== stage.id &&
          s.stageIndex < stage.stageIndex &&
          (s.status === 'done' || s.status === 'returned'),
      )
      .sort((a, b) => a.stageIndex - b.stageIndex);
    const fromStage = priorDoneStages[priorDoneStages.length - 1] ?? null;
    const handoffKind =
      stage.inputSource === 'review_rework'
        ? 'review_rework'
        : stage.inputSource === 'direct_rework' || stage.inputSource === 'direct_retry_hint'
          ? 'rework'
          : stage.stageIndex === 0
            ? 'initial'
            : 'advance';

    this.cardPublisher.publishStageHandoff({
      req,
      stage,
      allStages,
      reportsByStageId,
      memories,
      guardrailRuleNames: effectiveGuardrails.map((g) => g.ruleName),
      handoffKind,
      fromRoleName: fromStage?.roleSnapshot.roleName ?? null,
      fromAssignee: fromStage?.roleSnapshot.assignee ?? null,
      status,
    });
  }

  start(): void {
    this.stuckDetector.start();
  }

  private isExecutionStillActive(reqId: number, execEntry: ActiveExecution): boolean {
    const current = this.activeExecutions.get(reqId);
    return Boolean(current && current.executionId === execEntry.executionId && !current.aborting);
  }

  private flushThinkingBuffer(execEntry: ActiveExecution): void {
    if (execEntry.thinkingFlushTimer) {
      clearTimeout(execEntry.thinkingFlushTimer);
      execEntry.thinkingFlushTimer = null;
    }
    const text = execEntry.thinkingBufferText;
    if (!text) return;
    execEntry.thinkingBufferText = '';
    const savedEv = this.stageRepo.insertWorkerEvent({
      requirementId: execEntry.requirementId,
      stageId: execEntry.stageId,
      eventType: 'thinking',
      payload: { text },
    });
    this.callbacks.onWorkerEvent?.(
      execEntry.projectId,
      execEntry.sessionId,
      execEntry.requirementId,
      execEntry.stageId,
      savedEv,
      execEntry.roleId,
    );
  }

  private clearExecutionIntent(execEntry: ActiveExecution): void {
    if (execEntry.postIntentTimer) {
      clearTimeout(execEntry.postIntentTimer);
      execEntry.postIntentTimer = null;
    }
    if (execEntry.thinkingFlushTimer) {
      clearTimeout(execEntry.thinkingFlushTimer);
      execEntry.thinkingFlushTimer = null;
    }
    this.turnIntentBuffer.clearTurn(execEntry.executionId);
  }

  async cancelActiveExecution(reqId: number, reason: string): Promise<void> {
    this.guardrailServer.registry.cancelByRequirement(reqId, reason);
    const active = this.activeExecutions.get(reqId);
    if (!active) return;

    active.aborting = true;
    this.clearExecutionIntent(active);
    this.stuckDetector.unregister(active.executionId);
    try {
      await active.launchPromise?.catch(() => undefined);
      await active.handle.abort('stop');
    } finally {
      if (this.activeExecutions.get(reqId)?.executionId === active.executionId) {
        this.activeExecutions.delete(reqId);
      }
      const latestReq = this.reqRepo.getByIdUnsafe(reqId);
      if (latestReq) {
        this.scheduleNext(latestReq.projectId);
      }
    }
  }

  async shutdownAll(): Promise<void> {
    this.stuckDetector.stop();
    this.guardrailServer.registry.cancelAll('应用退出');
    const activeList = Array.from(this.activeExecutions.values());
    this.activeExecutions.clear();
    for (const entry of activeList) {
      entry.aborting = true;
      this.clearExecutionIntent(entry);
    }
    await Promise.allSettled(activeList.map((entry) => entry.launchPromise));
    await Promise.allSettled(activeList.map((entry) => entry.handle.abort('stop')));
  }

  scheduleNext(projectId: string): void {
    const project = this.projectRepo.getById(projectId);
    if (!project || !project.isActive) {
      return;
    }

    const settings = this.settingsRepo.getAll();
    while (this.reqRepo.countActiveSlotsGlobal(projectId) < settings.maxConcurrency) {
      const queued = this.reqRepo.listQueuedInProject(projectId);
      let picked: RequirementCardDto | null = null;

      for (const req of queued) {
        if (this.activeExecutions.has(req.id)) continue;
        if (!req.currentStageId) continue;
        const stage = this.stageRepo.getById(req.currentStageId);
        if (!stage) continue;
        const roleLimit = stage.roleSnapshot.concurrencyLimit;
        const usedForRole = this.reqRepo.countActiveSlotsForRole(projectId, req.currentRoleId);
        if (usedForRole >= roleLimit) continue;

        // D76: Single active writable direct-mode requirement per project.
        const isDirectWritable =
          req.workspaceMode === 'direct' &&
          (stage.roleSnapshot.accessMode === 'write' || req.pipeline?.requiresCommit !== false);
        if (isDirectWritable) {
          const holder = this.reqRepo.findActiveDirectWriteOccupant(projectId, {
            excludeReqId: req.id,
            includeQueued: false,
          });
          if (holder) {
            const waitMsg = `等待主工作区释放（由 #${holder.id} 占用）`;
            if (req.statusSubInfo !== waitMsg) {
              const updatedWait = this.reqRepo.updateFields(req.id, { statusSubInfo: waitMsg });
              if (updatedWait) this.callbacks.onRequirementUpdated?.(updatedWait);
            }
            continue;
          }
        }

        picked = req;
        break;
      }

      if (!picked) break;
      this.dispatchRequirement(picked);
    }
  }

  private dispatchRequirement(req: RequirementCardDto): void {
    const stageId = req.currentStageId;
    if (!stageId) return;
    let stage = this.stageRepo.getById(stageId);
    if (!stage) return;

    const project = this.projectRepo.getById(req.projectId);
    if (!project) return;

    const adapter = this.adapters.get(stage.roleSnapshot.engine);
    if (!adapter) {
      const updated = this.reqRepo.updateFields(req.id, {
        status: 'blocked',
        activeExecutionId: null,
        statusSubInfo: `执行引擎 ${stage.roleSnapshot.engine} 未注册`,
      });
      if (updated) this.callbacks.onRequirementUpdated?.(updated);
      return;
    }

    assertTransitionAllowed(req.status, 'running');
    const executionId = `exec-${randomUUID().slice(0, 8)}`;
    const now = new Date().toISOString();

    const shiftEval = this.shiftService.evaluateBeforeResume(stage);
    if (shiftEval.shouldShift) {
      stage =
        this.stageRepo.updateStage(stage.id, {
          codexThreadId: null,
          inputSource: 'shift_resume',
        }) ?? stage;
      const shiftEv = this.stageRepo.insertWorkerEvent({
        requirementId: req.id,
        stageId: stage.id,
        eventType: 'message',
        payload: { text: `🔄 ${shiftEval.reason}` },
      });
      this.callbacks.onWorkerEvent?.(project.id, req.sessionId, req.id, stage.id, shiftEv);
    }

    const updatedReq = withTransaction(this.db, () => {
      this.stageRepo.updateStage(stage!.id, {
        status: 'running',
        startedAt: stage!.startedAt ?? now,
      });

      return this.reqRepo.updateFields(req.id, {
        status: 'running',
        reviewKind: null,
        pauseReason: null,
        pausedFromStatus: null,
        activeExecutionId: executionId,
        pendingInteractionId: null,
        pendingInteractionType: null,
        lastActivityAt: now,
        baseBranch: req.baseBranch ?? project.baseBranch,
        statusSubInfo: shiftEval.shouldShift
          ? `${stage!.roleSnapshot.roleName} 换班执行中`
          : `${stage!.roleSnapshot.roleName} 执行中`,
      });
    });

    if (!updatedReq) return;
    this.callbacks.onRequirementUpdated?.(updatedReq);

    const settings = this.settingsRepo.getAll();
    this.stuckDetector.register(executionId, req.id, settings.stuckMinutes);

    const execEntry: ActiveExecution = {
      executionId,
      projectId: project.id,
      sessionId: updatedReq.sessionId,
      requirementId: req.id,
      stageId: stage.id,
      roleId: stage.roleId,
      handle: {
        abort: async () => undefined,
        completion: Promise.resolve({
          threadId: stage.codexThreadId ?? null,
          finalResponse: '',
          usage: null,
          aborted: true,
        }),
      },
      aborting: false,
      postIntentTimer: null,
      lastActivityPersistedAtMs: Date.now(),
      thinkingBufferText: '',
      thinkingFlushTimer: null,
    };
    this.activeExecutions.set(req.id, execEntry);

    this.turnIntentBuffer.beginTurn(executionId, () => {
      // Worker 调完终结工具后若 5 秒内未自行退出，温和收敛进程避免长期空转。
      if (execEntry.postIntentTimer) {
        clearTimeout(execEntry.postIntentTimer);
      }
      execEntry.postIntentTimer = setTimeout(() => {
        const current = this.activeExecutions.get(req.id);
        if (current && current.executionId === executionId && !current.aborting) {
          void current.handle.abort('stop');
        }
      }, 5000);
    });

    execEntry.launchPromise = this.launchRequirementExecution({
      execEntry,
      req: updatedReq,
      stage,
      shiftTriggered: shiftEval.shouldShift,
      projectId: project.id,
      stageId: stage.id,
      roleId: stage.roleId,
      roleName: stage.roleSnapshot.roleName,
      model: stage.roleSnapshot.model,
      reasoningEffort: stage.roleSnapshot.reasoningEffort,
      accessMode: stage.roleSnapshot.accessMode,
      flowMode: stage.roleSnapshot.flowMode,
      resumeThreadId: shiftEval.shouldShift ? undefined : stage.codexThreadId ?? undefined,
      adapter,
    });
  }

  private async launchRequirementExecution(params: {
    execEntry: ActiveExecution;
    req: RequirementCardDto;
    stage: ReturnType<StageRepository['getById']> & object;
    shiftTriggered: boolean;
    projectId: string;
    stageId: string;
    roleId: string;
    roleName: string;
    model: string;
    reasoningEffort: string;
    accessMode: AccessMode;
    flowMode: 'auto' | 'review';
    resumeThreadId?: string;
    adapter: AgentAdapter;
  }): Promise<void> {
    const { execEntry } = params;
    let currentReq = params.req;
    const project = this.projectRepo.getById(params.projectId);
    if (!project) return;

    // Worktree 按需懒创建：仅在 worktree 模式且首个可写角色（write）进入执行时创建 Worktree 并运行 init_script。
    if (
      currentReq.workspaceMode === 'worktree' &&
      params.accessMode === 'write' &&
      this.phase2?.worktreeManager &&
      this.phase2?.gitService &&
      (await this.phase2.gitService.isGitRepo(project.rootPath))
    ) {
      try {
        const ensured = await this.phase2.worktreeManager.ensureWorktree(project, currentReq, {
          logsDir: this.phase2.logsDir,
          onInitOutput: (command, exitCode, output) => {
            if (!this.isExecutionStillActive(currentReq.id, execEntry)) return;
            const ev = this.stageRepo.insertWorkerEvent({
              requirementId: currentReq.id,
              stageId: params.stageId,
              eventType: 'command',
              payload: {
                itemId: `init-${execEntry.executionId}`,
                command,
                status: exitCode === 0 ? 'completed' : 'failed',
                exitCode,
                output,
              },
            });
            this.callbacks.onWorkerEvent?.(
              currentReq.projectId,
              currentReq.sessionId,
              currentReq.id,
              params.stageId,
              ev,
            );
          },
        });

        if (!this.isExecutionStillActive(currentReq.id, execEntry)) {
          return;
        }

        const updatedWithWt = this.reqRepo.updateFields(currentReq.id, {
          worktreePath: ensured.worktreePath,
          branchName: ensured.branchName,
          baseBranch: ensured.baseBranch,
          baseCommitSha: ensured.baseCommitSha,
        });
        if (updatedWithWt) {
          currentReq = updatedWithWt;
          this.callbacks.onRequirementUpdated?.(updatedWithWt);
        }
        if (ensured.created) {
          this.callbacks.onSystemBannerChanged?.();
        }
      } catch (error) {
        if (!this.isExecutionStillActive(currentReq.id, execEntry)) {
          return;
        }
        this.activeExecutions.delete(currentReq.id);
        this.turnIntentBuffer.clearTurn(execEntry.executionId);
        this.stuckDetector.unregister(execEntry.executionId);
        const msg = error instanceof Error ? error.message : String(error);

        const errEv = this.stageRepo.insertWorkerEvent({
          requirementId: currentReq.id,
          stageId: params.stageId,
          eventType: 'error',
          payload: { message: msg },
        });
        this.callbacks.onWorkerEvent?.(
          currentReq.projectId,
          currentReq.sessionId,
          currentReq.id,
          params.stageId,
          errEv,
        );

        assertTransitionAllowed(currentReq.status, 'blocked');
        this.stageRepo.updateStage(params.stageId, {
          status: 'failed',
          endedAt: new Date().toISOString(),
        });
        const blocked = this.reqRepo.updateFields(currentReq.id, {
          status: 'blocked',
          activeExecutionId: null,
          statusSubInfo: `Worktree/初始化失败：${msg.split('\n')[0]}`,
          lastReportSummary: msg,
        });
        if (blocked) {
          this.callbacks.onRequirementUpdated?.(blocked);
        }
        this.scheduleNext(project.id);
        return;
      }
    } else if (
      currentReq.workspaceMode === 'direct' &&
      params.accessMode === 'write' &&
      !currentReq.baseCommitSha &&
      this.phase2?.gitService &&
      (await this.phase2.gitService.isGitRepo(project.rootPath))
    ) {
      const baseCommitSha = await this.phase2.gitService.getHeadSha(project.rootPath);
      if (baseCommitSha) {
        const updatedDirect = this.reqRepo.updateFields(currentReq.id, {
          baseBranch: project.baseBranch,
          baseCommitSha,
        });
        if (updatedDirect) {
          currentReq = updatedDirect;
          this.callbacks.onRequirementUpdated?.(updatedDirect);
        }
      }
    }

    if (!this.isExecutionStillActive(currentReq.id, execEntry)) {
      return;
    }

    const scratch = prepareStageScratchDir(this.resolvedUserDataDir, currentReq.id, params.stageId);
    const hasLiveWorktree =
      currentReq.workspaceMode === 'worktree' &&
      Boolean(currentReq.worktreePath && fs.existsSync(currentReq.worktreePath));
    const repoTargetPath = hasLiveWorktree ? currentReq.worktreePath! : project.rootPath;

    // 可写角色在 worktree 或直改主仓库中执行并挂载 .beeclaw-inputs；只读角色在 stageScratchDir 执行以保留联网与 /tmp，同时 OS 锁死仓库只读。
    let inputsDir = scratch.inputsDir;
    let worktreeGitDirs: string[] = [];
    const writeWorkspaceDir = hasLiveWorktree
      ? currentReq.worktreePath!
      : currentReq.workspaceMode === 'direct'
        ? project.rootPath
        : null;
    if (params.accessMode === 'write' && writeWorkspaceDir && this.phase2?.gitService) {
      inputsDir = path.join(writeWorkspaceDir, '.beeclaw-inputs');
      try {
        await this.phase2.gitService.ensureLocalExclude(writeWorkspaceDir, [
          '.beeclaw-inputs/',
          '.beeclaw-inputs/**',
        ]);
        worktreeGitDirs = await this.phase2.gitService.resolveWorktreeGitDirs(writeWorkspaceDir);
      } catch {
        // Non-fatal in non-git temp dir
      }
    }

    const shiftHandoverFacts = params.shiftTriggered
      ? await this.shiftService.buildHandoverFacts(currentReq, params.stage, repoTargetPath)
      : null;

    if (!this.isExecutionStillActive(currentReq.id, execEntry)) {
      return;
    }

    const memories = this.memoryRepo.listEnabledByProject(project.id);
    const effectiveGuardrails = this.phase2?.guardrailRepo
      ? this.phase2.guardrailRepo.listEffectiveForProject(project.id, project.guardrailOverride)
      : [];
    const preparedPayload = this.outboxService.prepareTurnInput({
      project,
      req: currentReq,
      stage: params.stage,
      allStages: this.stageRepo.listByRequirement(currentReq.id),
      reportsByStageId: this.stageRepo.listStageReportsByRequirement(currentReq.id),
      memories,
      guardrailRuleNames: effectiveGuardrails.map((g) => g.ruleName),
      turnId: execEntry.executionId,
      inputsDir,
      repoReadOnlyTarget: params.accessMode === 'read-only' ? repoTargetPath : null,
      shiftHandoverFacts,
      freshThread: params.shiftTriggered || !params.resumeThreadId,
      deferConsume: true,
    });
    execEntry.pendingOutboxIds = preparedPayload.consumedOutboxIds;
    this.publishStageHandoffCard(currentReq, params.stage, 'running');

    if (params.shiftTriggered && params.stage.diagnosis) {
      this.stageRepo.updateStage(params.stage.id, { diagnosis: null });
    }

    const launchWorkingDir =
      params.accessMode === 'write' ? (writeWorkspaceDir ?? project.rootPath) : scratch.rootDir;

    const writableRoots = resolveApprovedWritableRoots({
      accessMode: params.accessMode,
      projectRoots: project.writableRoots,
      stageGrantedRoots: params.stage.grantedWritableRoots,
      scratchRootDir: scratch.rootDir,
      worktreePath: params.accessMode === 'write' ? writeWorkspaceDir : null,
      worktreeGitDirs,
      repoRootPath: project.rootPath,
      userDataDir: this.resolvedUserDataDir,
    });

    if (params.accessMode === 'read-only' && this.phase2?.diffService) {
      execEntry.readonlyTargetPath = repoTargetPath;
      execEntry.preTurnRepoFingerprint = await this.phase2.diffService
        .captureWorkingTreeFingerprint(repoTargetPath)
        .catch(() => null);
    }

    if (!this.isExecutionStillActive(currentReq.id, execEntry)) {
      return;
    }

    const handle = params.adapter.runTurn(
      {
        mode: 'worker',
        workingDirectory: launchWorkingDir,
        model: params.model || undefined,
        reasoningEffort: params.reasoningEffort || undefined,
        accessMode: params.accessMode,
        networkAccessEnabled: project.allowWorkerNetwork,
        writableRoots,
        scratchTempDir: scratch.tmpDir,
        repoReadOnlyTarget: params.accessMode === 'read-only' ? repoTargetPath : undefined,
        mcpServerUrl: this.mcpBridge.getWorkerEndpoint(params.stageId),
        guardrailSocketUrl: this.guardrailServer.getUrl() ?? undefined,
        envTags: {
          BEECLAW_REQ_ID: String(currentReq.id),
          BEECLAW_STAGE_ID: params.stageId,
          BEECLAW_EXECUTION_ID: execEntry.executionId,
        },
        meta: {
          projectId: project.id,
          sessionId: currentReq.sessionId,
          requirementId: currentReq.id,
          stageId: params.stageId,
          executionId: execEntry.executionId,
          roleId: params.roleId,
          roleName: params.roleName,
          flowMode: params.flowMode,
          allowWorkerNetwork: project.allowWorkerNetwork,
        },
      },
      {
        text: preparedPayload.promptText,
        images: preparedPayload.images,
        resumeThreadId: params.resumeThreadId,
      },
      (ev) => {
        this.handleAgentEvent(
          currentReq.projectId,
          currentReq.sessionId,
          currentReq.id,
          params.stageId,
          execEntry.executionId,
          ev,
        );
      },
    );

    execEntry.handle = handle;

    void handle.completion.then((result) => {
      void this.handleExecutionCompletion(execEntry, result);
    });
  }

  private handleAgentEvent(
    projectId: string,
    sessionId: string,
    reqId: number,
    stageId: string,
    executionId: string,
    ev: AgentEvent,
  ): void {
    const active = this.activeExecutions.get(reqId);
    if (!active || active.executionId !== executionId) return;

    const nowMs = Date.now();
    const now = new Date(nowMs).toISOString();
    this.stuckDetector.recordActivity(executionId);
    if (nowMs - active.lastActivityPersistedAtMs >= LAST_ACTIVITY_DB_THROTTLE_MS) {
      active.lastActivityPersistedAtMs = nowMs;
      this.reqRepo.touchLastActivity(reqId, now);
    }

    if (ev.type === 'thinking.delta') {
      active.thinkingBufferText += ev.text;
      if (!active.thinkingFlushTimer) {
        active.thinkingFlushTimer = setTimeout(() => {
          active.thinkingFlushTimer = null;
          if (this.isExecutionStillActive(reqId, active)) {
            this.flushThinkingBuffer(active);
          }
        }, THINKING_BUFFER_FLUSH_MS);
        active.thinkingFlushTimer.unref?.();
      }
      return;
    }

    // Preserve strict event ordering before persisting any non-thinking event
    this.flushThinkingBuffer(active);

    let eventType: WorkerEventType | null = null;
    let payload: Record<string, unknown> = {};

    switch (ev.type) {
      case 'thread.started':
        this.stageRepo.updateStage(stageId, { codexThreadId: ev.threadId });
        return;
      case 'message.completed':
        eventType = 'message';
        payload = { text: ev.text };
        break;
      case 'command.started':
        this.reqRepo.updateFields(reqId, { statusSubInfo: `$ ${ev.command}` });
        eventType = 'command';
        payload = {
          itemId: ev.itemId,
          command: ev.command,
          status: 'started',
          ...(ev.command.includes('pre-commit pending')
            ? { simulateCommitHookFail: true }
            : {}),
        };
        break;
      case 'command.completed':
        this.stuckDetector.recordCommandCompleted(executionId, ev.command, ev.exitCode);
        eventType = 'command';
        payload = {
          itemId: ev.itemId,
          command: ev.command,
          exitCode: ev.exitCode,
          output:
            ev.output.length > MAX_STORED_COMMAND_OUTPUT_CHARS
              ? `${ev.output.slice(0, MAX_STORED_COMMAND_OUTPUT_CHARS)}\n... [truncated, total=${ev.output.length} chars]`
              : ev.output,
          status: 'completed',
        };
        break;
      case 'file.changed':
        eventType = 'file_change';
        payload = {
          changes: ev.changes,
          additions: ev.changes.length * 16,
          deletions: ev.changes.length * 4,
        };
        break;
      case 'mcp.called':
        {
          const subInfo =
            ev.tool === 'report_stage'
              ? ev.status === 'in_progress'
                ? '正在提交阶段汇报...'
                : ev.status === 'completed'
                  ? '阶段汇报已提交'
                  : '阶段汇报失败'
              : `MCP: ${ev.tool} (${ev.status})`;
          this.reqRepo.updateFields(reqId, { statusSubInfo: subInfo });
        }
        eventType = 'mcp_call';
        payload = {
          server: ev.server,
          tool: ev.tool,
          status: ev.status,
          error: ev.error,
        };
        break;
      case 'usage.reported':
        this.stageRepo.updateStage(stageId, { usage: ev.usage });
        {
          const refreshed = this.reqRepo.getByIdUnsafe(reqId);
          if (refreshed) this.callbacks.onRequirementUpdated?.(refreshed);
        }
        return;
      case 'turn.failed':
        this.stuckDetector.recordErrorSignature(executionId, ev.message);
        eventType = 'error';
        payload = { message: ev.message };
        break;
    }

    if (eventType) {
      const savedEv = this.stageRepo.insertWorkerEvent({
        requirementId: reqId,
        stageId,
        eventType,
        payload,
      });
      this.callbacks.onWorkerEvent?.(
        projectId,
        sessionId,
        reqId,
        stageId,
        savedEv,
        active.roleId,
      );
    }
  }

  private async handleExecutionCompletion(
    execEntry: ActiveExecution,
    result: {
      threadId: string | null;
      finalResponse: string;
      aborted?: boolean;
      errorMessage?: string;
      suspendedForDecision?: boolean;
    },
  ): Promise<void> {
    if (execEntry.postIntentTimer) {
      clearTimeout(execEntry.postIntentTimer);
      execEntry.postIntentTimer = null;
    }
    this.flushThinkingBuffer(execEntry);
    this.stuckDetector.unregister(execEntry.executionId);
    const currentActive = this.activeExecutions.get(execEntry.requirementId);
    if (currentActive?.executionId === execEntry.executionId) {
      this.activeExecutions.delete(execEntry.requirementId);
    }

    if (execEntry.aborting) {
      // Do NOT mark pendingOutboxIds consumed when aborted (pause/switch/quit/stop) so resume redelivers them.
      this.turnIntentBuffer.clearTurn(execEntry.executionId);
      const abortedReq = this.reqRepo.getByIdUnsafe(execEntry.requirementId);
      if (abortedReq) this.scheduleNext(abortedReq.projectId);
      return;
    }

    const bufferedIntent = this.turnIntentBuffer.consumeIntent(execEntry.executionId);
    const req = this.reqRepo.getByIdUnsafe(execEntry.requirementId);
    const stage = this.stageRepo.getById(execEntry.stageId);
    if (!req || !stage) return;

    // Ignore stale execution completions after stage/execution has moved on (e.g. superseded stage)
    if (
      req.currentStageId !== execEntry.stageId ||
      (req.activeExecutionId !== null && req.activeExecutionId !== execEntry.executionId)
    ) {
      this.scheduleNext(req.projectId);
      return;
    }

    if (result.threadId && !stage.codexThreadId) {
      this.stageRepo.updateStage(stage.id, { codexThreadId: result.threadId });
    }

    const commitPendingOutbox = () => {
      if (execEntry.pendingOutboxIds && execEntry.pendingOutboxIds.length > 0) {
        this.outboxRepo.markConsumedByIds(execEntry.pendingOutboxIds);
        execEntry.pendingOutboxIds = [];
      }
    };

    // 1. 若进程退出前已提交 ask_decision / request_write_access / checkpoint_diagnosis 意图，在此原子结算并释放槽位。
    if (bufferedIntent?.kind === 'ask_decision') {
      commitPendingOutbox();
      assertTransitionAllowed(req.status, 'decision', { toInteractionType: 'decision' });
      const updatedReq = withTransaction(this.db, () => {
        this.stageRepo.insertWorkerEvent({
          requirementId: req.id,
          stageId: stage.id,
          eventType: 'decision',
          payload: {
            interactionId: bufferedIntent.interactionId,
            question: bufferedIntent.question,
            context: bufferedIntent.context,
            options: bufferedIntent.options,
          },
        });
        this.stageRepo.updateStage(stage.id, { status: 'queued' });
        return this.reqRepo.updateFields(req.id, {
          status: 'decision',
          pendingInteractionId: bufferedIntent.interactionId,
          pendingInteractionType: 'decision',
          activeExecutionId: null,
          statusSubInfo: bufferedIntent.question,
        });
      });
      if (updatedReq) {
        this.callbacks.onRequirementUpdated?.(updatedReq);
        this.cardPublisher.publishWorkerDecision({
          req: updatedReq,
          stage,
          interactionId: bufferedIntent.interactionId,
          question: bufferedIntent.question,
          context: bufferedIntent.context,
          options: bufferedIntent.options,
        });
      }
      this.scheduleNext(req.projectId);
      return;
    }

    if (bufferedIntent?.kind === 'request_write_access') {
      commitPendingOutbox();
      assertTransitionAllowed(req.status, 'decision', { toInteractionType: 'guardrail' });
      const accessLabel = `目录权限申请: ${bufferedIntent.paths.join(', ')}`;
      const updatedReq = withTransaction(this.db, () => {
        this.stageRepo.insertWorkerEvent({
          requirementId: req.id,
          stageId: stage.id,
          eventType: 'guardrail',
          payload: {
            interactionId: bufferedIntent.interactionId,
            executionId: execEntry.executionId,
            ruleId: 'write-access-request',
            ruleName: '申请外部目录可写权限',
            toolName: MCP_TOOL_NAMES.REQUEST_WRITE_ACCESS,
            commandOrPath: bufferedIntent.paths.join(', '),
            accessRequest: {
              paths: bufferedIntent.paths,
              reason: bufferedIntent.reason,
              scope: bufferedIntent.scope,
            },
          },
        });
        this.stageRepo.updateStage(stage.id, { status: 'queued' });
        return this.reqRepo.updateFields(req.id, {
          status: 'decision',
          pendingInteractionId: bufferedIntent.interactionId,
          pendingInteractionType: 'guardrail',
          activeExecutionId: null,
          statusSubInfo: accessLabel,
        });
      });
      if (updatedReq) {
        this.callbacks.onRequirementUpdated?.(updatedReq);
        this.callbacks.onGuardrailPending?.(updatedReq);
        this.cardPublisher.publishGuardrailBlock({
          req: updatedReq,
          stage,
          executionId: execEntry.executionId,
          interactionId: bufferedIntent.interactionId,
          ruleId: 'write-access-request',
          ruleName: '申请外部目录可写权限',
          toolName: MCP_TOOL_NAMES.REQUEST_WRITE_ACCESS,
          commandOrPath: bufferedIntent.paths.join(', '),
          accessRequest: {
            paths: bufferedIntent.paths,
            reason: bufferedIntent.reason,
            scope: bufferedIntent.scope,
          },
        });
      }
      this.scheduleNext(req.projectId);
      return;
    }

    if (bufferedIntent?.kind === 'checkpoint_diagnosis') {
      commitPendingOutbox();
      const minOrder = this.reqRepo.getMinQueueOrder(req.projectId);
      const updatedReq = withTransaction(this.db, () => {
        this.stageRepo.updateStage(stage.id, {
          status: 'queued',
          codexThreadId: null,
          inputSource: 'shift_resume',
          diagnosis: bufferedIntent.diagnosis,
        });
        this.stageRepo.insertWorkerEvent({
          requirementId: req.id,
          stageId: stage.id,
          eventType: 'mcp_call',
          payload: {
            server: 'beeclaw',
            tool: MCP_TOOL_NAMES.CHECKPOINT_DIAGNOSIS,
            status: 'completed',
            ...bufferedIntent.diagnosis,
          },
        });
        return this.reqRepo.updateFields(req.id, {
          status: 'queued',
          priorityTier: 0,
          queueOrder: minOrder - 1,
          activeExecutionId: null,
          lastReportSummary: `已完成根因排查：${bufferedIntent.diagnosis.rootCause.slice(0, 80)}`,
          statusSubInfo: '诊断结论已存档，换开干净会话执行修改',
        });
      });
      if (updatedReq) {
        this.callbacks.onRequirementUpdated?.(updatedReq);
      }
      this.scheduleNext(req.projectId);
      return;
    }

    // If stopped/paused/interrupted/decision(ask_decision) externally and no buffered report_stage exists, release slot.
    if (
      bufferedIntent?.kind !== 'report_stage' &&
      (execEntry.aborting ||
        result.aborted ||
        result.suspendedForDecision ||
        req.status === 'stopped' ||
        req.status === 'paused' ||
        req.status === 'interrupted' ||
        req.status === 'blocked' ||
        (req.status === 'decision' && req.pendingInteractionType === 'decision'))
    ) {
      if (req.activeExecutionId === execEntry.executionId && req.status !== 'decision') {
        this.reqRepo.updateFields(req.id, { activeExecutionId: null });
      }
      this.scheduleNext(req.projectId);
      return;
    }

    if (result.errorMessage && bufferedIntent?.kind !== 'report_stage') {
      if (req.autoRetryCount < 1 && stage.codexThreadId) {
        const minOrder = this.reqRepo.getMinQueueOrder(req.projectId);
        this.stageRepo.insertWorkerEvent({
          requirementId: req.id,
          stageId: stage.id,
          eventType: 'error',
          payload: {
            message: `${result.errorMessage}（将自动 resume 重试 1 次）`,
          },
        });
        this.stageRepo.updateStage(stage.id, {
          status: 'queued',
          inputSource: 'recovery_resume',
        });
        const requeued = this.reqRepo.updateFields(req.id, {
          status: 'queued',
          priorityTier: 0,
          queueOrder: minOrder - 1,
          autoRetryCount: req.autoRetryCount + 1,
          activeExecutionId: null,
          statusSubInfo: '进程异常退出，正在自动 resume 重试',
        });
        if (requeued) this.callbacks.onRequirementUpdated?.(requeued);
        this.scheduleNext(req.projectId);
        return;
      }

      commitPendingOutbox();
      assertTransitionAllowed(req.status, 'failed');
      this.stageRepo.updateStage(stage.id, {
        status: 'failed',
        endedAt: new Date().toISOString(),
      });
      this.stageRepo.insertWorkerEvent({
        requirementId: req.id,
        stageId: stage.id,
        eventType: 'error',
        payload: { message: result.errorMessage },
      });
      const failedReq = this.reqRepo.updateFields(req.id, {
        status: 'failed',
        activeExecutionId: null,
        statusSubInfo: result.errorMessage,
        lastReportSummary: `执行失败：${result.errorMessage}`,
      });
      if (failedReq) {
        this.callbacks.onRequirementUpdated?.(failedReq);
        this.cardPublisher.publishBlockedAlert({
          req: failedReq,
          stage,
          severity: 'failed',
          reasonSummary: result.errorMessage,
        });
      }
      this.scheduleNext(req.projectId);
      return;
    }

    // 2. 若进程退出后仍未收到 report_stage，按情况检查工作区实测改动并触发单次 Nudge 纠偏。
    const completionProject = this.projectRepo.getById(req.projectId);
    const activeWorkspaceDir = completionProject
      ? resolveRequirementWorkspaceDir(completionProject, req)
      : req.worktreePath;
    let workingTreeStats: { filesChanged: string[]; additions: number; deletions: number } | null = null;
    if (
      stage.roleSnapshot.accessMode === 'write' &&
      activeWorkspaceDir &&
      this.phase2?.gitService &&
      (await this.phase2.gitService.isGitRepo(activeWorkspaceDir))
    ) {
      try {
        workingTreeStats = await this.phase2.gitService.collectWorkingTreeChanges(
          activeWorkspaceDir,
          req.baseCommitSha,
        );
        const patchPath = path.join(
          this.resolvedUserDataDir,
          'artifacts',
          `req-${req.id}`,
          `${stage.id}.patch`,
        );
        await this.phase2.gitService.exportPatchSnapshot(
          activeWorkspaceDir,
          req.baseCommitSha,
          patchPath,
        );
      } catch {
        workingTreeStats = null;
      }
    }

    // Mark delivered outbox items consumed now that the turn ran cleanly to completion.
    commitPendingOutbox();

    if (!bufferedIntent) {
      const existingReport = this.stageRepo.listStageReportsByRequirement(req.id).get(stage.id);
      const currentPipelineNode = req.pipeline?.nodes.find((n) => n.nodeId === req.currentNodeId);
      const isVerdictGateNode =
        currentPipelineNode?.gateMode === 'verdict_gate' || stage.roleId === 'role-review';
      if (!existingReport && stage.roleSnapshot.engine === 'codex' && stage.nudgeCount < 1) {
        const finalText = (result.finalResponse ?? '').trim();
        const looksLikeQuestion = /[？?]\s*$/.test(finalText);
        const isZeroChangeWrite =
          stage.roleSnapshot.accessMode === 'write' &&
          (!workingTreeStats || workingTreeStats.filesChanged.length === 0);

        if (isVerdictGateNode || looksLikeQuestion || isZeroChangeWrite || !finalText) {
          const minOrder = this.reqRepo.getMinQueueOrder(req.projectId);
          const reminderText = isVerdictGateNode
            ? '你作为代码审查节点尚未调用 `report_stage` 提交结构化 `verdict`（`pass` / `changes_requested` / `design_revision_needed`），请立即调用 `report_stage` 提交明确审查结论与 `findings`。'
            : looksLikeQuestion
              ? '检测到你上轮输出包含待确认问题但未调用 `ask_decision`。若需要开发者选择，请立即调用 `ask_decision`；若已可继续完成，请完成工作后调用 `report_stage`。'
              : isZeroChangeWrite
                ? '检测到你未修改任何仓库文件且未调用 `report_stage`。如果确认确实无需修改，请调用 `report_stage` 并设 `outcome: "no_changes_needed"`；如果遇到阻塞请调用 `report_stage` 并设 `outcome: "blocked"`。'
                : '你已结束输出但未调用 `report_stage` 提交阶段结构化汇报，请立即调用 `report_stage` 提交结论与交付文档。';

          this.stageRepo.updateStage(stage.id, {
            status: 'queued',
            inputSource: 'nudge_reminder',
            nudgeCount: stage.nudgeCount + 1,
          });
          this.outboxRepo.enqueue({
            projectId: req.projectId,
            sessionId: req.sessionId,
            requirementId: req.id,
            stageId: stage.id,
            kind: 'nudge_reminder',
            contentText: reminderText,
          });
          const nudgedReq = this.reqRepo.updateFields(req.id, {
            status: 'queued',
            priorityTier: 0,
            queueOrder: minOrder - 1,
            activeExecutionId: null,
            statusSubInfo: '未收到阶段汇报，正在自动提醒收敛',
          });
          if (nudgedReq) this.callbacks.onRequirementUpdated?.(nudgedReq);
          this.scheduleNext(req.projectId);
          return;
        }
      }

      // After single nudge, a write worker with zero changes and no explicit report_stage must block (never advance empty code).
      if (
        !existingReport &&
        stage.roleSnapshot.engine === 'codex' &&
        stage.roleSnapshot.accessMode === 'write' &&
        stage.nudgeCount >= 1 &&
        (!workingTreeStats || workingTreeStats.filesChanged.length === 0)
      ) {
        assertTransitionAllowed(req.status, 'blocked');
        this.stageRepo.updateStage(stage.id, {
          status: 'done',
          outputSummary: result.finalResponse?.trim() || '未检测到文件改动且未提交 report_stage',
          endedAt: new Date().toISOString(),
        });
        const blockedReq = this.reqRepo.updateFields(req.id, {
          status: 'blocked',
          reviewKind: null,
          activeExecutionId: null,
          lastReportSummary: result.finalResponse?.trim() || '未检测到任何代码改动且未提交阶段汇报',
          statusSubInfo: '可写阶段零改动且未提交 report_stage，已暂停待人工核查',
        });
        if (blockedReq) {
          this.callbacks.onRequirementUpdated?.(blockedReq);
          this.cardPublisher.publishBlockedAlert({
            req: blockedReq,
            stage,
            severity: 'blocked',
            reasonSummary: blockedReq.lastReportSummary || blockedReq.statusSubInfo || '可写阶段零改动且未提交 report_stage',
          });
        }
        this.scheduleNext(req.projectId);
        return;
      }
    }

    // 3. 若有 bufferedIntent === 'report_stage'，原子落盘（含真实 Git 改动文件清单校正）。
    if (bufferedIntent?.kind === 'report_stage') {
      const mergedFilesTouched =
        workingTreeStats && workingTreeStats.filesChanged.length > 0
          ? Array.from(new Set([...bufferedIntent.filesTouched, ...workingTreeStats.filesChanged]))
          : bufferedIntent.filesTouched;

      withTransaction(this.db, () => {
        this.stageRepo.updateStage(stage.id, {
          status: 'done',
          outputSummary: bufferedIntent.summary,
          endedAt: new Date().toISOString(),
        });
        this.stageRepo.insertWorkerEvent({
          requirementId: req.id,
          stageId: stage.id,
          eventType: 'mcp_call',
          payload: {
            server: 'beeclaw',
            tool: MCP_TOOL_NAMES.REPORT_STAGE,
            status: bufferedIntent.blocked ? 'failed' : 'completed',
            summary: bufferedIntent.summary,
            outcome: bufferedIntent.outcome,
            verdict: bufferedIntent.verdict,
            findings: bufferedIntent.findings,
            filesTouched: mergedFilesTouched,
            testsPassed: bufferedIntent.testsPassed,
            testCommand: bufferedIntent.testCommand,
            testSuggestion: bufferedIntent.testSuggestion,
            blocked: bufferedIntent.blocked,
            notes: bufferedIntent.notes,
            documentTitle: bufferedIntent.documentTitle,
            documentPath: bufferedIntent.documentPath,
            ...(bufferedIntent.deliveryMode !== undefined
              ? { deliveryMode: bufferedIntent.deliveryMode }
              : {}),
            ...(bufferedIntent.hasDocument !== undefined
              ? { hasDocument: bufferedIntent.hasDocument }
              : {}),
          },
        });
      });
    }

    // PostTurnDiffScanner (D33): scan executed commands and changed paths for guardrail violations
    const currentProject = completionProject ?? this.projectRepo.getById(req.projectId);
    const scanTargetPath =
      stage.roleSnapshot.accessMode === 'write'
        ? activeWorkspaceDir
        : execEntry.readonlyTargetPath ?? activeWorkspaceDir ?? null;
    if (
      currentProject &&
      this.phase2?.diffService &&
      this.phase2?.guardrailRepo &&
      scanTargetPath
    ) {
      try {
        let readonlyMutatedFiles: string[] = [];
        if (
          stage.roleSnapshot.accessMode === 'read-only' &&
          execEntry.preTurnRepoFingerprint
        ) {
          const postFingerprint = await this.phase2.diffService.captureWorkingTreeFingerprint(
            scanTargetPath,
          );
          if (postFingerprint) {
            const changed = new Set<string>();
            for (const [relPath, digest] of postFingerprint.entries()) {
              if (execEntry.preTurnRepoFingerprint.get(relPath) !== digest) {
                changed.add(relPath);
              }
            }
            for (const [relPath] of execEntry.preTurnRepoFingerprint.entries()) {
              if (!postFingerprint.has(relPath)) {
                changed.add(relPath);
              }
            }
            readonlyMutatedFiles = Array.from(changed);
          }
        }

        const rules = this.phase2.guardrailRepo.listGlobal(currentProject.id);
        const stageEvents = this.stageRepo.listWorkerEventsByStage(stage.id);
        const scannedViolations = await this.phase2.diffService.scanPostTurnViolations({
          rules,
          roleAccessMode: stage.roleSnapshot.accessMode,
          allowWorkerNetwork: currentProject.allowWorkerNetwork,
          worktreePath: scanTargetPath,
          baseCommitSha: req.baseCommitSha,
          stageEvents,
          readonlyMutatedFiles,
        });
        if (scannedViolations.length > 0) {
          const mergedViolations =
            stage.roleSnapshot.accessMode === 'read-only'
              ? Array.from(
                  new Map(
                    [...req.diffViolations, ...scannedViolations].map((v) => [
                      `${v.kind}:${v.ruleName}:${v.target}`,
                      v,
                    ]),
                  ).values(),
                )
              : scannedViolations;
          this.reqRepo.updateFields(req.id, { diffViolations: mergedViolations });
        }
      } catch {
        // Guardrail diff scan must never block stage completion
      }
    }

    // Check pending user_followup messages queued while worker was running
    const pendingFollowups = [
      ...this.outboxRepo.consumePendingFollowupsForRequirement(req.id).map((i) => i.contentText),
      ...this.stageRepo.consumePendingFollowups(req.id),
    ];
    if (pendingFollowups.length > 0) {
      const minOrder = this.reqRepo.getMinQueueOrder(req.projectId);
      const mergedPrompt = pendingFollowups.join('\n');
      this.stageRepo.updateStage(stage.id, {
        status: 'queued',
        inputSource: 'router_handoff',
      });
      this.outboxRepo.enqueue({
        projectId: req.projectId,
        sessionId: req.sessionId,
        requirementId: req.id,
        stageId: stage.id,
        kind: 'user_followup',
        contentText: mergedPrompt,
      });
      const requeued = this.reqRepo.updateFields(req.id, {
        status: 'queued',
        priorityTier: 0,
        queueOrder: minOrder - 1,
        activeExecutionId: null,
        lastReportSummary: `来自补充指令：${mergedPrompt}`,
        statusSubInfo: '收到补充追问，准备增量续跑',
      });
      if (requeued) this.callbacks.onRequirementUpdated?.(requeued);
      this.scheduleNext(req.projectId);
      return;
    }

    const latestStage = this.stageRepo.getById(stage.id) ?? stage;
    const summary = latestStage.outputSummary || result.finalResponse || '阶段任务已完成';
    if (latestStage.status !== 'done') {
      this.stageRepo.updateStage(stage.id, {
        status: 'done',
        outputSummary: summary,
        endedAt: new Date().toISOString(),
      });
    }

    // 4. 兜底合成阶段交付物：覆盖所有角色（包括 flowMode==='auto' 的开发工程师），彻底消除下游空白交接！
    //    在交付模式为 'none'（纯问答/只读快查）时不落盘交付文档、不生成文档附件。
    let stageReport = this.stageRepo.listStageReportsByRequirement(req.id).get(stage.id);
    const allReqStages = this.stageRepo.listByRequirement(req.id);
    const hasEarlierSameRole = allReqStages.some(
      (s) => s.stageIndex < stage.stageIndex && s.roleId === stage.roleId,
    );
    const stageRound = computeStageRound(allReqStages, stage);
    const effectiveDeliveryMode = resolveEffectiveDeliveryMode({
      deliveryLevel: req.pipeline?.deliveryLevel ?? 'auto',
      templateId: req.pipeline?.templateId ?? req.pipelineTemplateId ?? null,
      requiresCommit: req.pipeline?.requiresCommit ?? true,
      roleRound: stageRound,
      reworkRound: req.reworkRound,
    });
    const fallbackDocTitle = inferDefaultDocumentTitle({
      roleId: stage.roleId,
      roleName: stage.roleSnapshot.roleName,
      isRevision: hasEarlierSameRole,
    });

    if (!stageReport) {
      const fallbackBody = result.finalResponse?.trim() || latestStage.outputSummary?.trim() || '';
      const fallbackFiles = workingTreeStats?.filesChanged ?? [];
      if (fallbackBody || fallbackFiles.length > 0) {
        const fallbackSummary =
          (fallbackBody || `已修改 ${fallbackFiles.length} 个文件`).slice(0, 500);
        const shouldWriteDoc = effectiveDeliveryMode !== 'none';
        let fallbackDocPath: string | null = null;
        if (shouldWriteDoc && this.phase2?.stageDocStore) {
          try {
            fallbackDocPath = this.phase2.stageDocStore.writeStageDocument({
              requirementId: req.id,
              requirementTitle: req.title,
              stageId: stage.id,
              stageIndex: stage.stageIndex,
              roleName: stage.roleSnapshot.roleName,
              assignee: stage.roleSnapshot.assignee,
              documentTitle: fallbackDocTitle,
              summary: fallbackSummary,
              content: fallbackBody || fallbackFiles.map((f) => `- ${f}`).join('\n'),
              filesTouched: fallbackFiles,
              testsPassed: null,
              format: stage.roleSnapshot.deliverableFormat ?? 'structured_markdown',
            });
          } catch {
            fallbackDocPath = null;
          }
        }
        this.stageRepo.insertWorkerEvent({
          requirementId: req.id,
          stageId: stage.id,
          eventType: 'mcp_call',
          payload: {
            server: 'beeclaw',
            tool: MCP_TOOL_NAMES.REPORT_STAGE,
            status: 'completed',
            summary: fallbackSummary,
            outcome: 'completed',
            verdict: null,
            findings: [],
            filesTouched: fallbackFiles,
            testsPassed: null,
            blocked: false,
            notes: fallbackBody || fallbackSummary,
            documentTitle: shouldWriteDoc ? fallbackDocTitle : null,
            documentPath: fallbackDocPath,
            deliveryMode: effectiveDeliveryMode,
            hasDocument: shouldWriteDoc,
            synthesized: true,
          },
        });
        stageReport = this.stageRepo.listStageReportsByRequirement(req.id).get(stage.id);
      }
    }

    if (stageReport?.blocked) {
      assertTransitionAllowed(req.status, 'blocked');
      const blockedReq = this.reqRepo.updateFields(req.id, {
        status: 'blocked',
        reviewKind: null,
        activeExecutionId: null,
        lastReportSummary: summary,
        statusSubInfo: '关键前置条件缺失，阶段已主动上报受阻',
      });
      const blockedDocTitle = stageReport?.documentTitle?.trim() || (stageReport ? fallbackDocTitle : null);
      const blockedDocFormat: 'md' | 'html' = stageReport?.documentPath
        ?.toLowerCase()
        .endsWith('.html')
        ? 'html'
        : 'md';
      if (blockedReq) {
        this.callbacks.onRequirementUpdated?.(blockedReq);
        this.cardPublisher.publishBlockedAlert({
          req: blockedReq,
          stage,
          severity: 'blocked',
          reasonSummary: summary,
          documentTitle: blockedDocTitle,
          documentFormat: blockedDocFormat,
        });
      }
      this.scheduleNext(req.projectId);
      return;
    }

    // 5. 确定性流水线引擎裁决：阶段完成后直接按持久化节点推进。
    this.settleCompletedStageWithPipeline({
      req: this.reqRepo.getByIdUnsafe(req.id) ?? req,
      stage: latestStage,
      stageReport,
      fallbackDocTitle,
      summary,
      workingTreeStats,
    });
  }

  private settleCompletedStageWithPipeline(params: {
    req: RequirementCardDto;
    stage: ReturnType<StageRepository['getById']> & object;
    stageReport: StageReportSnapshot | undefined;
    fallbackDocTitle: string;
    summary: string;
    workingTreeStats: { filesChanged: string[]; additions: number; deletions: number } | null;
  }): void {
    const { req, stage, stageReport, fallbackDocTitle, summary, workingTreeStats } = params;
    const project = this.projectRepo.getById(req.projectId);
    if (!project) return;

    const pipeline = this.ensureRequirementPipeline(req, project.enabledRoleIds);
    const currentNodeIdx = this.resolveCurrentPipelineNodeIndex(pipeline, req, stage);
    const currentNode = pipeline.nodes[currentNodeIdx];
    const gateMode =
      currentNode?.gateMode ??
      (stage.roleId === 'role-review'
        ? 'verdict_gate'
        : stage.roleSnapshot.flowMode === 'review'
          ? 'user_approve'
          : 'auto');

    // A. verdict_gate (代码审查员)：依据 verdict 自动进入终审、自动打回开发或询问是否回退架构
    if (gateMode === 'verdict_gate') {
      const explicitVerdict = stageReport?.verdict ?? null;
      const inferredChangesRequested =
        stageReport?.testsPassed === false || (stageReport?.findings?.length ?? 0) > 0;
      if (!explicitVerdict && !inferredChangesRequested && stage.roleSnapshot.engine === 'codex') {
        assertTransitionAllowed(req.status, 'blocked');
        const blockedNoVerdict = this.reqRepo.updateFields(req.id, {
          status: 'blocked',
          reviewKind: null,
          activeExecutionId: null,
          lastReportSummary: summary,
          statusSubInfo: '代码审查未提交结构化裁决结论，请核对输出后重试或指示',
        });
        if (blockedNoVerdict) {
          this.callbacks.onRequirementUpdated?.(blockedNoVerdict);
          this.cardPublisher.publishBlockedAlert({
            req: blockedNoVerdict,
            stage,
            severity: 'blocked',
            reasonSummary: '代码审查未提交结构化裁决结论，请核对输出后重试或指示',
          });
        }
        this.scheduleNext(req.projectId);
        return;
      }

      const verdict = explicitVerdict ?? (inferredChangesRequested ? 'changes_requested' : 'pass');

      if (verdict === 'pass') {
        this.transitionToFinalReview(req, stage, summary, '✅ 代码审查通过，已进入最终待验收，请核对 Diff 后本地提交。');
        return;
      }

      if (verdict === 'design_revision_needed') {
        const archNode = pipeline.nodes.find(
          (n) => n.enabled && (n.roleId === 'role-architect' || n.roleName.includes('架构')),
        );
        const interactionId = `dec-${randomUUID().slice(0, 8)}`;
        const findingsSummary = (stageReport?.findings ?? [])
          .slice(0, 5)
          .map((f) => `[${f.severity}] ${f.file ? `${f.file}: ` : ''}${f.message}`)
          .join('\n');
        const decisionQuestion = '代码审查发现底层方案/架构层面的问题，请问如何返工处理？';
        const decisionContext = findingsSummary || summary;
        const decisionOptions = [
          ...(archNode
            ? [
                {
                  label: '回退技术架构师重出修改方案',
                  description: '由架构师产出《修改方案文档》确认后再交开发修复',
                  recommended: true,
                },
              ]
            : []),
          {
            label: '按局部修复直接退回开发工程师',
            description: '不修改架构文档，直接把审查发现清单交由开发工程师修复',
            recommended: !archNode,
          },
        ];
        assertTransitionAllowed(req.status, 'decision', { toInteractionType: 'decision' });
        const decReq = withTransaction(this.db, () => {
          this.stageRepo.insertWorkerEvent({
            requirementId: req.id,
            stageId: stage.id,
            eventType: 'decision',
            payload: {
              interactionId,
              kind: 'design_revision_needed',
              archRoleId: archNode?.roleId ?? 'role-architect',
              question: decisionQuestion,
              context: decisionContext,
              options: decisionOptions,
            },
          });
          return this.reqRepo.updateFields(req.id, {
            status: 'decision',
            reviewKind: null,
            pendingInteractionId: interactionId,
            pendingInteractionType: 'decision',
            activeExecutionId: null,
            lastReportSummary: summary,
            statusSubInfo: '审查建议修订方案，请开发者拍板返工方向',
          });
        });
        if (decReq) {
          this.callbacks.onRequirementUpdated?.(decReq);
          this.cardPublisher.markStageHandoffStatus(decReq.sessionId, decReq.id, stage.id, 'completed');
          this.cardPublisher.publishWorkerDecision({
            req: decReq,
            stage,
            interactionId,
            question: decisionQuestion,
            context: decisionContext,
            options: decisionOptions,
          });
        }
        this.scheduleNext(req.projectId);
        return;
      }

      // verdict === 'changes_requested'
      const maxRounds = currentNode?.onChangesRequested?.maxRounds ?? 3;
      const targetNode =
        (currentNode?.onChangesRequested?.targetNodeId
          ? pipeline.nodes.find((n) => n.nodeId === currentNode.onChangesRequested!.targetNodeId)
          : undefined) ??
        pipeline.nodes.find((n) => n.enabled && n.accessMode === 'write');

      if (targetNode && req.reworkRound < maxRounds) {
        const maxAutoHops = this.settingsRepo.getAll().maxAutoRelayHops;
        if (req.autoRelayHops >= maxAutoHops) {
          assertTransitionAllowed(req.status, 'blocked');
          const hopBlocked = this.reqRepo.updateFields(req.id, {
            status: 'blocked',
            reviewKind: null,
            activeExecutionId: null,
            lastReportSummary: summary,
            statusSubInfo: `已连续自动流转达上限 (${maxAutoHops} 次)，请人工确认后续操作`,
          });
          if (hopBlocked) {
            this.callbacks.onRequirementUpdated?.(hopBlocked);
            this.cardPublisher.publishBlockedAlert({
              req: hopBlocked,
              stage,
              severity: 'blocked',
              reasonSummary: hopBlocked.statusSubInfo || '已连续自动流转达上限',
            });
          }
          this.scheduleNext(req.projectId);
          return;
        }
        const nextRound = req.reworkRound + 1;
        const findingsLines = (stageReport?.findings ?? []).map(
          (f, idx) =>
            `${idx + 1}. [${f.severity}] ${f.file ?? '未指定文件'}${f.line ? `:${f.line}` : ''} — ${f.message}${
              f.suggestion ? `（建议：${f.suggestion}）` : ''
            }`,
        );
        const reworkPrompt = [
          `[自动审查打回 · 第 ${nextRound}/${maxRounds} 轮修复]`,
          `代码审核员已核验本轮改动并提出需要修复的问题：`,
          `审查结论：${summary}`,
          ...(findingsLines.length > 0 ? [`问题明细：\n${findingsLines.join('\n')}`] : []),
          `请逐条对照问题清单及《代码审查报告》完成修复并自测验证，完成后调用 \`report_stage\` 重新提交审查。`,
        ].join('\n\n');

        const nextReq = this.enqueuePipelineNodeStage({
          req,
          pipeline,
          targetNode,
          inputSource: 'review_rework',
          promptSummary: reworkPrompt,
          reworkRound: nextRound,
          statusSubInfo: `审查未通过，已自动打回「${targetNode.roleName}」（第 ${nextRound}/${maxRounds} 轮）`,
        });
        if (nextReq) {
          this.callbacks.onRequirementUpdated?.(nextReq);
          this.cardPublisher.publishStageDelivery({
            req,
            stage,
            stageReport,
            fallbackDocTitle,
            gateMode,
            reviewKind: null,
            nextRole: {
              roleId: targetNode.roleId,
              roleName: targetNode.roleName,
              assignee: nextReq.assignee,
            },
            diffStats: workingTreeStats
              ? {
                  additions: workingTreeStats.additions,
                  deletions: workingTreeStats.deletions,
                  filesCount: workingTreeStats.filesChanged.length,
                }
              : req.diffStats,
            status: 'verdict_changes_requested',
          });
          const nextStage = nextReq.currentStageId
            ? this.stageRepo.getById(nextReq.currentStageId)
            : null;
          if (nextStage) {
            this.publishStageHandoffCard(nextReq, nextStage, 'queued');
          }
        }
        this.scheduleNext(req.projectId);
        return;
      }

      const docTitle = stageReport?.documentTitle?.trim() || fallbackDocTitle;
      const docFormat: 'md' | 'html' = stageReport?.documentPath
        ?.toLowerCase()
        .endsWith('.html')
        ? 'html'
        : 'md';
      const findingsBlock =
        stageReport?.findings && stageReport.findings.length > 0
          ? `\n\n${stageReport.findings
              .slice(0, 6)
              .map(
                (f) =>
                  `- **${f.severity}** ${f.file ? `\`${f.file}${f.line ? `:${f.line}` : ''}\` — ` : ''}${f.message}${f.suggestion ? `（建议：${f.suggestion}）` : ''}`,
              )
              .join('\n')}`
          : '';
      const hasAutoReworkRounds = Boolean(targetNode) && maxRounds > 0 && req.reworkRound > 0;
      const blockedStatusSubInfo = hasAutoReworkRounds
        ? `已自动返工 ${req.reworkRound} 轮仍未通过审查，请人工介入指导`
        : '代码审查未通过（当前流程无可自动返工的开发阶段），请人工介入处理';
      const blockedReasonSummary = hasAutoReworkRounds
        ? `已连续自动返工 ${req.reworkRound} 轮仍未通过代码审查：\n\n${summary}${findingsBlock}`
        : `代码审查未通过（当前流程无可自动返工的开发阶段，需人工介入）：\n\n${summary}${findingsBlock}`;

      assertTransitionAllowed(req.status, 'blocked');
      const blocked = this.reqRepo.updateFields(req.id, {
        status: 'blocked',
        reviewKind: null,
        activeExecutionId: null,
        lastReportSummary: summary,
        statusSubInfo: blockedStatusSubInfo,
      });
      if (blocked) {
        this.callbacks.onRequirementUpdated?.(blocked);
        this.cardPublisher.publishBlockedAlert({
          req: blocked,
          stage,
          severity: 'blocked',
          reasonSummary: blockedReasonSummary,
          documentTitle: docTitle,
          documentFormat: docFormat,
        });
      }
      this.scheduleNext(req.projectId);
      return;
    }

    // B. user_approve (需求分析 / UI分析 / 技术架构)：若无后续节点（analysis_only 或单节点收尾）则直达 final 验收，否则置为 stage 人工审批
    if (gateMode === 'user_approve') {
      const nextNode = this.findNextEnabledNode(pipeline, currentNodeIdx);
      if (!nextNode) {
        const message = !pipeline.requiresCommit
          ? `✅ #${req.id} ${req.title}（${stage.roleSnapshot.roleName}）分析报告已就绪，请审阅后确认归档。`
          : `✅ #${req.id} ${req.title}（${stage.roleSnapshot.roleName}）已完成并进入最终待验收。`;
        this.transitionToFinalReview(req, stage, summary, message);
        return;
      }

      assertTransitionAllowed(req.status, 'review');
      const reviewReq = this.reqRepo.updateFields(req.id, {
        status: 'review',
        reviewKind: 'stage',
        activeExecutionId: null,
        lastReportSummary: summary,
        statusSubInfo: `${stage.roleSnapshot.roleName} 阶段待验收`,
      });
      if (reviewReq) {
        this.callbacks.onRequirementUpdated?.(reviewReq);
        this.cardPublisher.publishStageDelivery({
          req: reviewReq,
          stage,
          stageReport,
          fallbackDocTitle,
          gateMode,
          reviewKind: 'stage',
          nextRole: nextNode
            ? { roleId: nextNode.roleId, roleName: nextNode.roleName, assignee: '' }
            : null,
          diffStats: workingTreeStats
            ? {
                additions: workingTreeStats.additions,
                deletions: workingTreeStats.deletions,
                filesCount: workingTreeStats.filesChanged.length,
              }
            : reviewReq.diffStats,
          status: 'pending_stage_review',
        });
      }
      this.scheduleNext(req.projectId);
      return;
    }

    // C. auto (开发工程师等可写角色)：检查快车道改动范围并确定性推进到下一节点（通常为代码审核员）
    const nextNode = this.findNextEnabledNode(pipeline, currentNodeIdx);
    const scopeExceeded =
      stageReport?.outcome === 'scope_exceeded' ||
      (pipeline.templateId === 'quick_dev' &&
        workingTreeStats !== null &&
        (workingTreeStats.filesChanged.length > QUICK_LANE_SCOPE_MAX_FILES ||
          workingTreeStats.additions + workingTreeStats.deletions > QUICK_LANE_SCOPE_MAX_LINES));

    if (nextNode) {
      const maxAutoHops = this.settingsRepo.getAll().maxAutoRelayHops;
      if (req.autoRelayHops >= maxAutoHops) {
        assertTransitionAllowed(req.status, 'blocked');
        const hopBlocked = this.reqRepo.updateFields(req.id, {
          status: 'blocked',
          reviewKind: null,
          activeExecutionId: null,
          lastReportSummary: summary,
          statusSubInfo: `已连续自动流转达上限 (${maxAutoHops} 次)，请人工确认后续操作`,
        });
        if (hopBlocked) {
          this.callbacks.onRequirementUpdated?.(hopBlocked);
          this.cardPublisher.publishBlockedAlert({
            req: hopBlocked,
            stage,
            severity: 'blocked',
            reasonSummary: hopBlocked.statusSubInfo || '已连续自动流转达上限',
          });
        }
        this.scheduleNext(req.projectId);
        return;
      }
      const handoffNote = [
        `请承接上一阶段「${stage.roleSnapshot.roleName}」交付成果并执行「${nextNode.roleName}」职责。`,
        `上一阶段总结：${summary}`,
        ...(scopeExceeded
          ? ['⚠️ 注意：本次快车道开发改动规模超过小改动参考阈值，请重点核查影响面与回归风险。']
          : []),
      ].join('\n\n');

      const nextReq = this.enqueuePipelineNodeStage({
        req,
        pipeline,
        targetNode: nextNode,
        inputSource: 'pipeline_advance',
        promptSummary: handoffNote,
        reworkRound: req.reworkRound,
        statusSubInfo: `已自动交接给「${nextNode.roleName}」，等待调度`,
      });
      if (nextReq) {
        this.callbacks.onRequirementUpdated?.(nextReq);
        this.cardPublisher.publishStageDelivery({
          req,
          stage,
          stageReport,
          fallbackDocTitle,
          gateMode,
          reviewKind: null,
          nextRole: {
            roleId: nextNode.roleId,
            roleName: nextNode.roleName,
            assignee: nextReq.assignee,
          },
          diffStats: workingTreeStats
            ? {
                additions: workingTreeStats.additions,
                deletions: workingTreeStats.deletions,
                filesCount: workingTreeStats.filesChanged.length,
              }
            : req.diffStats,
          status: 'completed',
        });
        const nextStage = nextReq.currentStageId
          ? this.stageRepo.getById(nextReq.currentStageId)
          : null;
        if (nextStage) {
          this.publishStageHandoffCard(nextReq, nextStage, 'queued');
        }
        if (scopeExceeded) {
          const warnMsg = this.sessionRepo.insertMessage({
            sessionId: req.sessionId,
            kind: 'system_notice',
            contentText: `⚠️ #${req.id} 快车道改动规模较大（涉及 ${workingTreeStats?.filesChanged.length ?? 0} 个文件），已自动移交「${nextNode.roleName}」重点审查。`,
          });
          this.callbacks.onMessageCreated?.(req.sessionId, warnMsg);
        }
      }
      this.scheduleNext(req.projectId);
      return;
    }

    this.transitionToFinalReview(
      req,
      stage,
      summary,
      `✅ #${req.id} ${req.title}（${stage.roleSnapshot.roleName}）已完成并进入最终待验收。`,
    );
  }

  private ensureRequirementPipeline(
    req: RequirementCardDto,
    enabledRoleIds: string[],
  ): RequirementPipelineSpec {
    if (req.pipeline && req.pipeline.nodes.length > 0) {
      return req.pipeline;
    }
    const enabledRoles = this.roleRepo
      .listByIds(enabledRoleIds)
      .filter((r) => r.enabled);
    const generated = buildPipelineSpec({
      templateId: req.pipelineTemplateId ?? 'quick_dev',
      enabledRoles,
      primaryRoleId: req.currentRoleId,
    });
    this.reqRepo.updateFields(req.id, {
      pipelineTemplateId: generated.templateId,
      pipeline: generated,
      currentNodeId: generated.nodes[0]?.nodeId ?? null,
    });
    return generated;
  }

  private resolveCurrentPipelineNodeIndex(
    pipeline: RequirementPipelineSpec,
    req: RequirementCardDto,
    stage: ReturnType<StageRepository['getById']> & object,
  ): number {
    if (req.currentNodeId) {
      const idx = pipeline.nodes.findIndex((n) => n.nodeId === req.currentNodeId);
      if (idx >= 0) return idx;
    }
    return pipeline.nodes.findIndex((n) => n.enabled && n.roleId === stage.roleId);
  }

  private findNextEnabledNode(
    pipeline: RequirementPipelineSpec,
    currentIdx: number,
  ): PipelineNodeSpec | null {
    const start = currentIdx >= 0 ? currentIdx + 1 : 0;
    for (let i = start; i < pipeline.nodes.length; i += 1) {
      if (pipeline.nodes[i].enabled) {
        return pipeline.nodes[i];
      }
    }
    return null;
  }

  private enqueuePipelineNodeStage(params: {
    req: RequirementCardDto;
    pipeline: RequirementPipelineSpec;
    targetNode: PipelineNodeSpec;
    inputSource: StageInputSource;
    promptSummary: string;
    reworkRound: number;
    statusSubInfo: string;
    resetAutoRelayHops?: boolean;
  }): RequirementCardDto | null {
    const role = this.roleRepo.getById(params.targetNode.roleId);
    if (!role) return null;
    const stages = this.stageRepo.listByRequirement(params.req.id);
    const snapshot = this.buildRoleSnapshot(params.req.projectId, role);

    return withTransaction(this.db, () => {
      const newStage = this.stageRepo.createStage({
        requirementId: params.req.id,
        stageIndex: stages.length,
        roleId: role.id,
        roleSnapshot: snapshot,
        status: 'queued',
        inputSource: params.inputSource,
        promptSummary: params.promptSummary,
      });

      const priority =
        params.inputSource === 'review_rework' || params.inputSource === 'pipeline_advance'
          ? { priorityTier: 0 as const, queueOrder: this.reqRepo.getMinQueueOrder(params.req.projectId) - 1 }
          : { priorityTier: 1 as const, queueOrder: this.reqRepo.getMaxQueueOrder(params.req.projectId) + 1 };

      const nextAutoRelayHops = params.resetAutoRelayHops ? 0 : params.req.autoRelayHops + 1;

      return this.reqRepo.updateFields(params.req.id, {
        status: 'queued',
        reviewKind: null,
        currentStageId: newStage.id,
        currentRoleId: role.id,
        currentNodeId: params.targetNode.nodeId,
        pipeline: params.pipeline,
        pipelineTemplateId: params.pipeline.templateId,
        reworkRound: params.reworkRound,
        autoRelayHops: nextAutoRelayHops,
        priorityTier: priority.priorityTier,
        queueOrder: priority.queueOrder,
        activeExecutionId: null,
        pendingInteractionId: null,
        pendingInteractionType: null,
        lastReportSummary: params.promptSummary.slice(0, 300),
        statusSubInfo: params.statusSubInfo,
      });
    });
  }

  private transitionToFinalReview(
    req: RequirementCardDto,
    stage: ReturnType<StageRepository['getById']> & object,
    summary: string,
    _chatText: string,
  ): void {
    assertTransitionAllowed(req.status, 'review');
    const finalReq = this.reqRepo.updateFields(req.id, {
      status: 'review',
      reviewKind: 'final',
      activeExecutionId: null,
      lastReportSummary: summary,
      statusSubInfo: req.pipeline?.requiresCommit === false ? '分析完成待确认归档' : '最终待验收',
    });
    if (finalReq) {
      this.callbacks.onRequirementUpdated?.(finalReq);
      const stageReport = this.stageRepo.listStageReportsByRequirement(req.id).get(stage.id);
      const stages = this.stageRepo.listByRequirement(req.id);
      const isRevision = stages.some(
        (prev) => prev.stageIndex < stage.stageIndex && prev.roleId === stage.roleId,
      );
      const fallbackDocTitle = inferDefaultDocumentTitle({
        roleId: stage.roleId,
        roleName: stage.roleSnapshot.roleName,
        isRevision,
      });
      const gateMode =
        stage.roleId === 'role-review'
          ? 'verdict_gate'
          : stage.roleSnapshot.flowMode === 'review'
            ? 'user_approve'
            : 'auto';
      this.cardPublisher.publishStageDelivery({
        req: finalReq,
        stage,
        stageReport,
        fallbackDocTitle,
        gateMode,
        reviewKind: 'final',
        nextRole: null,
        diffStats: finalReq.diffStats,
        status: 'pending_final_review',
      });
    }
    this.scheduleNext(req.projectId);
  }

  private handleGuardrailSuspended(ev: {
    requirementId: number;
    stageId: string;
    executionId: string;
    interactionId: string;
    ruleId: string;
    ruleName: string;
    toolName: string;
    commandOrPath: string;
  }): void {
    const req = this.reqRepo.getByIdUnsafe(ev.requirementId);
    if (!req || req.activeExecutionId !== ev.executionId) return;

    assertTransitionAllowed(req.status, 'decision', { toInteractionType: 'guardrail' });
    this.stuckDetector.setSuspendedH1(ev.executionId, true);

    this.stageRepo.insertWorkerEvent({
      requirementId: req.id,
      stageId: ev.stageId,
      eventType: 'guardrail',
      payload: {
        interactionId: ev.interactionId,
        executionId: ev.executionId,
        ruleId: ev.ruleId,
        ruleName: ev.ruleName,
        toolName: ev.toolName,
        commandOrPath: ev.commandOrPath,
      },
    });

    const updated = this.reqRepo.updateFields(req.id, {
      status: 'decision',
      pendingInteractionId: ev.interactionId,
      pendingInteractionType: 'guardrail',
      statusSubInfo: `高危拦截：${ev.ruleName}`,
    });

    if (updated) {
      this.callbacks.onRequirementUpdated?.(updated);
      this.callbacks.onGuardrailPending?.(updated);
      const stage = this.stageRepo.getById(ev.stageId);
      if (stage) {
        this.cardPublisher.publishGuardrailBlock({
          req: updated,
          stage,
          executionId: ev.executionId,
          interactionId: ev.interactionId,
          ruleId: ev.ruleId,
          ruleName: ev.ruleName,
          toolName: ev.toolName,
          commandOrPath: ev.commandOrPath,
        });
      }
    }
  }

  private handleGuardrailResumed(ev: {
    requirementId: number;
    stageId: string;
    executionId: string;
    interactionId: string;
    result: GuardrailDecisionResult;
  }): void {
    const req = this.reqRepo.getByIdUnsafe(ev.requirementId);
    if (!req || req.activeExecutionId !== ev.executionId || req.status !== 'decision') {
      return;
    }

    assertTransitionAllowed(req.status, 'running', { fromInteractionType: 'guardrail' });
    this.stuckDetector.setSuspendedH1(ev.executionId, false);

    this.stageRepo.insertWorkerEvent({
      requirementId: req.id,
      stageId: ev.stageId,
      eventType: 'guardrail',
      payload: {
        interactionId: ev.interactionId,
        executionId: ev.executionId,
        resolvedDecision: ev.result.decision,
        reason: ev.result.reason ?? null,
      },
    });

    const updated = this.reqRepo.updateFields(req.id, {
      status: 'running',
      pendingInteractionId: null,
      pendingInteractionType: null,
      lastActivityAt: new Date().toISOString(),
      statusSubInfo:
        ev.result.decision === 'allow'
          ? '高危操作已放行，继续执行'
          : `已拒绝高危操作并反馈给 Worker：${ev.result.reason ?? ''}`,
    });
    if (updated) {
      this.callbacks.onRequirementUpdated?.(updated);
      this.cardPublisher.resolveGuardrailBlock({
        sessionId: updated.sessionId,
        requirementId: updated.id,
        interactionId: ev.interactionId,
        status: ev.result.decision === 'allow' ? 'allowed' : 'denied',
        resolvedReason: ev.result.reason,
      });
    }
  }

  private async handleGuardrailTimeoutOrDisconnect(ev: {
    requirementId: number;
    stageId: string;
    executionId: string;
    interactionId: string;
    reason: string;
  }): Promise<void> {
    const req = this.reqRepo.getByIdUnsafe(ev.requirementId);
    if (!req || req.activeExecutionId !== ev.executionId) return;

    this.stuckDetector.unregister(ev.executionId);
    const active = this.activeExecutions.get(req.id);
    if (active && active.executionId === ev.executionId) {
      active.aborting = true;
      this.clearExecutionIntent(active);
      this.activeExecutions.delete(req.id);
      await active.handle.abort('timeout');
    }

    assertTransitionAllowed(req.status, 'blocked', { fromInteractionType: 'guardrail' });
    this.stageRepo.insertWorkerEvent({
      requirementId: req.id,
      stageId: ev.stageId,
      eventType: 'error',
      payload: { message: ev.reason },
    });

    const blocked = this.reqRepo.updateFields(req.id, {
      status: 'blocked',
      activeExecutionId: null,
      pendingInteractionId: null,
      pendingInteractionType: null,
      statusSubInfo: ev.reason,
      lastReportSummary: ev.reason,
    });
    if (blocked) {
      this.callbacks.onRequirementUpdated?.(blocked);
      this.cardPublisher.resolveGuardrailBlock({
        sessionId: blocked.sessionId,
        requirementId: blocked.id,
        interactionId: ev.interactionId,
        status: 'expired',
        resolvedReason: ev.reason,
      });
      this.cardPublisher.publishBlockedAlert({
        req: blocked,
        stage: this.stageRepo.getById(ev.stageId),
        severity: 'blocked',
        reasonSummary: ev.reason,
      });
    }
    this.scheduleNext(req.projectId);
  }

  private async handleStuckDetected(event: StuckEvent): Promise<void> {
    const req = this.reqRepo.getByIdUnsafe(event.requirementId);
    if (!req || req.activeExecutionId !== event.executionId || req.status !== 'running') {
      return;
    }

    const active = this.activeExecutions.get(req.id);
    if (active && active.executionId === event.executionId) {
      active.aborting = true;
      this.clearExecutionIntent(active);
      this.activeExecutions.delete(req.id);
      await active.handle.abort('timeout');
    }

    assertTransitionAllowed(req.status, 'blocked');
    if (req.currentStageId) {
      this.stageRepo.insertWorkerEvent({
        requirementId: req.id,
        stageId: req.currentStageId,
        eventType: 'error',
        payload: { message: event.reasonMessage, reasonType: event.reasonType },
      });
    }

    const blocked = this.reqRepo.updateFields(req.id, {
      status: 'blocked',
      activeExecutionId: null,
      statusSubInfo: event.reasonMessage,
      lastReportSummary: `卡死检测触发：${event.reasonMessage}`,
    });
    if (blocked) {
      this.callbacks.onRequirementUpdated?.(blocked);
      this.cardPublisher.publishBlockedAlert({
        req: blocked,
        stage: blocked.currentStageId ? this.stageRepo.getById(blocked.currentStageId) : null,
        severity: 'blocked',
        reasonSummary: event.reasonMessage,
      });
    }
    this.scheduleNext(req.projectId);
  }

  submitDecisionAnswer(input: {
    projectId: string;
    sessionId: string;
    reqId: number;
    stageId: string;
    interactionId: string;
    answer: string;
    remember: boolean;
  }): RequirementCardDto {
    const updatedReq = withTransaction<RequirementCardDto | null>(this.db, () => {
      const req = this.reqRepo.getByIdUnsafe(input.reqId);
      if (!req) {
        throw new BeeclawError(
          ERROR_CODES.ERR_REQUIREMENT_NOT_FOUND,
          `Requirement #${input.reqId} not found`,
        );
      }
      if (req.projectId !== input.projectId || req.sessionId !== input.sessionId) {
        throw new BeeclawError(
          ERROR_CODES.ERR_CROSS_SESSION_FORBIDDEN,
          'Requirement does not belong to current project/session',
        );
      }
      if (
        req.status !== 'decision' ||
        req.pendingInteractionType !== 'decision' ||
        req.pendingInteractionId !== input.interactionId ||
        req.currentStageId !== input.stageId
      ) {
        throw new BeeclawError(
          ERROR_CODES.ERR_INTERACTION_ALREADY_RESOLVED,
          'Decision card has already been resolved or expired',
        );
      }

      assertTransitionAllowed('decision', 'queued', { fromInteractionType: 'decision' });
      const stage = this.stageRepo.getById(input.stageId)!;
      const minOrder = this.reqRepo.getMinQueueOrder(req.projectId);

      // 判断是否为“代码审查发现方案级问题”的人工分叉决策（回退技术架构师 vs 退回开发局部修复）
      const decEvent = this.stageRepo
        .listWorkerEventsByStage(stage.id)
        .filter((e) => e.eventType === 'decision' && e.payload.interactionId === input.interactionId)
        .pop();
      const isDesignDecision = decEvent?.payload.kind === 'design_revision_needed';

      if (isDesignDecision) {
        const project = this.projectRepo.getById(req.projectId);
        const pipeline = this.ensureRequirementPipeline(req, project?.enabledRoleIds ?? []);
        const wantArchitect = input.answer.includes('架构');
        const targetNode =
          (wantArchitect
            ? pipeline.nodes.find((n) => n.enabled && (n.roleId === 'role-architect' || n.roleName.includes('架构')))
            : pipeline.nodes.find((n) => n.enabled && n.accessMode === 'write')) ??
          pipeline.nodes.find((n) => n.enabled && n.accessMode === 'write');

        if (targetNode) {
          const targetRole = this.roleRepo.getById(targetNode.roleId);
          if (targetRole) {
            const stages = this.stageRepo.listByRequirement(req.id);
            const nextStage = this.stageRepo.createStage({
              requirementId: req.id,
              stageIndex: stages.length,
              roleId: targetRole.id,
              roleSnapshot: this.buildRoleSnapshot(req.projectId, targetRole),
              status: 'queued',
              inputSource: 'review_rework',
              promptSummary: `[来自开发者架构分叉决策] 开发者选择了「${input.answer}」。请结合上一轮《代码审查报告》执行本阶段修复或方案修订。`,
            });
            return this.reqRepo.updateFields(req.id, {
              status: 'queued',
              reviewKind: null,
              currentStageId: nextStage.id,
              currentRoleId: targetRole.id,
              currentNodeId: targetNode.nodeId,
              reworkRound: req.reworkRound + 1,
              pendingInteractionId: null,
              pendingInteractionType: null,
              priorityTier: 0,
              queueOrder: minOrder - 1,
              lastReportSummary: `已决定：${input.answer}`,
              statusSubInfo: `已转交「${targetRole.name}」，插队首等待执行`,
            });
          }
        }
      }

      // 常规阶段内决策答复：保持 stage.promptSummary 不可变，增量写入 stage_outbox！
      this.stageRepo.updateStage(stage.id, {
        status: 'queued',
        inputSource: 'decision_reply',
      });

      this.outboxRepo.enqueue({
        projectId: req.projectId,
        sessionId: req.sessionId,
        requirementId: req.id,
        stageId: stage.id,
        kind: 'decision_reply',
        contentText: `针对问题「${req.pendingDecision?.question ?? ''}」，开发者选择：${input.answer}`,
      });

      this.stageRepo.insertWorkerEvent({
        requirementId: req.id,
        stageId: stage.id,
        eventType: 'direct_input',
        payload: {
          source: 'decision_reply',
          label: `你选择了 ${input.answer}`,
          message: input.answer,
          interactionId: input.interactionId,
        },
      });

      if (input.remember) {
        const questionText = req.pendingDecision?.question ?? '决策偏好';
        this.memoryRepo.upsert({
          projectId: req.projectId,
          memoryType: 'must_do',
          content: `${questionText} -> ${input.answer}`,
          source: `决策卡片 #${req.id}`,
          enabled: true,
        });
      }

      return this.reqRepo.updateFields(req.id, {
        status: 'queued',
        pendingInteractionId: null,
        pendingInteractionType: null,
        priorityTier: 0,
        queueOrder: minOrder - 1,
        lastReportSummary: `已回答决策：${input.answer}`,
        statusSubInfo: `已选择「${input.answer}」，插队首等待续跑`,
      });
    });

    if (updatedReq) {
      this.callbacks.onRequirementUpdated?.(updatedReq);
      this.cardPublisher.resolveWorkerDecision({
        sessionId: updatedReq.sessionId,
        requirementId: updatedReq.id,
        interactionId: input.interactionId,
        status: 'resolved',
        resolvedAnswer: input.answer,
        remembered: input.remember,
      });
      if (updatedReq.currentStageId && updatedReq.currentStageId !== input.stageId) {
        const nextStage = this.stageRepo.getById(updatedReq.currentStageId);
        if (nextStage) {
          this.publishStageHandoffCard(updatedReq, nextStage, 'queued');
        }
      }
      this.scheduleNext(input.projectId);
    }
    return updatedReq!;
  }

  resolveGuardrailInteraction(input: {
    projectId: string;
    sessionId: string;
    reqId: number;
    stageId: string;
    executionId: string;
    interactionId: string;
    decision: 'allow' | 'deny';
    reason?: string;
    grantScope?: 'stage' | 'project';
  }): void {
    const req = this.reqRepo.getByIdUnsafe(input.reqId);
    if (!req) {
      throw new BeeclawError(
        ERROR_CODES.ERR_REQUIREMENT_NOT_FOUND,
        `Requirement #${input.reqId} not found`,
      );
    }
    if (req.projectId !== input.projectId || req.sessionId !== input.sessionId) {
      throw new BeeclawError(
        ERROR_CODES.ERR_CROSS_SESSION_FORBIDDEN,
        'Guardrail belongs to another project or session',
      );
    }
    if (
      req.status !== 'decision' ||
      req.pendingInteractionType !== 'guardrail' ||
      req.pendingInteractionId !== input.interactionId ||
      req.currentStageId !== input.stageId
    ) {
      throw new BeeclawError(
        ERROR_CODES.ERR_INTERACTION_ALREADY_RESOLVED,
        'Guardrail interaction is no longer pending',
      );
    }

    // 离线式目录权限审批（request_write_access，进程已提前安全退出，通过 stage_outbox + queued 续跑）
    if (req.pendingGuardrail?.accessRequest) {
      const accessReq = req.pendingGuardrail.accessRequest;
      const scope = input.grantScope ?? accessReq.scope;
      const minOrder = this.reqRepo.getMinQueueOrder(req.projectId);
      const updatedReq = withTransaction<RequirementCardDto | null>(this.db, () => {
        assertTransitionAllowed(req.status, 'queued', { fromInteractionType: 'guardrail' });
        const stage = this.stageRepo.getById(input.stageId);
        if (input.decision === 'allow' && stage) {
          if (scope === 'project') {
            const project = this.projectRepo.getById(req.projectId);
            if (project) {
              const merged = Array.from(new Set([...project.writableRoots, ...accessReq.paths]));
              this.projectRepo.update(project.id, { writableRoots: merged });
            }
          } else {
            const merged = Array.from(new Set([...stage.grantedWritableRoots, ...accessReq.paths]));
            this.stageRepo.updateStage(stage.id, { grantedWritableRoots: merged });
          }
        }
        this.stageRepo.updateStage(input.stageId, {
          status: 'queued',
          inputSource: 'write_access_reply',
        });
        this.outboxRepo.enqueue({
          projectId: req.projectId,
          sessionId: req.sessionId,
          requirementId: req.id,
          stageId: input.stageId,
          kind: 'write_access_reply',
          contentText:
            input.decision === 'allow'
              ? `开发者已批准目录可写权限（范围：${scope === 'project' ? '当前项目' : '本阶段'}）：${accessReq.paths.join(', ')}，请继续完成任务。`
              : `开发者拒绝了目录权限申请（${accessReq.paths.join(', ')}）：${input.reason || '请改用其他安全方式或写入工作目录。'}`,
        });
        return this.reqRepo.updateFields(req.id, {
          status: 'queued',
          pendingInteractionId: null,
          pendingInteractionType: null,
          priorityTier: 0,
          queueOrder: minOrder - 1,
          statusSubInfo:
            input.decision === 'allow' ? '已授权外部目录权限，等待续跑' : '已拒绝目录权限，反馈续跑',
        });
      });
      if (updatedReq) {
        this.callbacks.onRequirementUpdated?.(updatedReq);
        this.cardPublisher.resolveGuardrailBlock({
          sessionId: updatedReq.sessionId,
          requirementId: updatedReq.id,
          interactionId: input.interactionId,
          status: input.decision === 'allow' ? 'allowed' : 'denied',
          resolvedReason: input.reason,
        });
        this.scheduleNext(req.projectId);
      }
      return;
    }

    this.guardrailServer.registry.resolve(
      input.interactionId,
      input.executionId,
      input.decision,
      input.reason,
    );
  }

  async stopRequirement(
    projectId: string,
    sessionId: string,
    reqId: number,
  ): Promise<RequirementCardDto> {
    const req = this.reqRepo.getByIdScoped(projectId, sessionId, reqId);
    if (!req) {
      const exists = this.reqRepo.getByIdUnsafe(reqId);
      if (exists) {
        throw new BeeclawError(
          ERROR_CODES.ERR_CROSS_SESSION_FORBIDDEN,
          'Requirement belongs to another project or session',
        );
      }
      throw new BeeclawError(ERROR_CODES.ERR_REQUIREMENT_NOT_FOUND, `Requirement #${reqId} not found`);
    }

    if (req.status === 'completed' || req.status === 'stopped') {
      return req;
    }

    assertTransitionAllowed(req.status, 'stopped', {
      fromInteractionType: req.pendingInteractionType,
    });

    if (req.pendingInteractionType === 'guardrail') {
      this.guardrailServer.registry.cancelByRequirement(req.id, '用户主动停止任务');
    }

    const active = this.activeExecutions.get(req.id);
    if (active) {
      active.aborting = true;
      this.clearExecutionIntent(active);
      this.activeExecutions.delete(req.id);
      this.stuckDetector.unregister(active.executionId);
      await active.handle.abort('stop');
    }

    const now = new Date().toISOString();
    const stopped = withTransaction(this.db, () => {
      if (req.currentStageId) {
        const stage = this.stageRepo.getById(req.currentStageId);
        if (stage && (stage.status === 'queued' || stage.status === 'running')) {
          this.stageRepo.updateStage(stage.id, { status: 'stopped', endedAt: now });
        }
      }
      return this.reqRepo.updateFields(req.id, {
        status: 'stopped',
        reviewKind: null,
        pauseReason: null,
        pausedFromStatus: null,
        activeExecutionId: null,
        pendingInteractionId: null,
        pendingInteractionType: null,
        statusSubInfo: '已停止',
      });
    });

    if (stopped) {
      cleanupRequirementScratchDir(this.resolvedUserDataDir, req.id);
      this.callbacks.onRequirementUpdated?.(stopped);
      this.cardPublisher.resolveAllPendingForStop(stopped.sessionId, stopped.id);
    }
    await this.callbacks.onRequirementStopped?.(req.id);
    this.callbacks.onSystemBannerChanged?.();
    this.scheduleNext(projectId);
    return stopped!;
  }

  pinRequirement(projectId: string, sessionId: string, reqId: number): RequirementCardDto {
    const req = this.reqRepo.getByIdScoped(projectId, sessionId, reqId);
    if (!req) {
      const exists = this.reqRepo.getByIdUnsafe(reqId);
      if (exists) {
        throw new BeeclawError(
          ERROR_CODES.ERR_CROSS_SESSION_FORBIDDEN,
          'Requirement belongs to another project or session',
        );
      }
      throw new BeeclawError(ERROR_CODES.ERR_REQUIREMENT_NOT_FOUND, `Requirement #${reqId} not found`);
    }
    if (req.status !== 'queued') {
      throw new BeeclawError(
        ERROR_CODES.ERR_INVALID_STATE_TRANSITION,
        `Only queued requirements can be pinned (current: ${req.status})`,
      );
    }
    const minOrder = this.reqRepo.getMinQueueOrder(projectId);
    const updated = this.reqRepo.updateFields(req.id, {
      priorityTier: 0,
      queueOrder: minOrder - 1,
    });
    if (updated) {
      this.callbacks.onRequirementUpdated?.(updated);
    }
    this.scheduleNext(projectId);
    return updated!;
  }

  retryRequirement(projectId: string, sessionId: string, reqId: number): RequirementCardDto {
    const req = this.reqRepo.getByIdScoped(projectId, sessionId, reqId);
    if (!req) {
      const exists = this.reqRepo.getByIdUnsafe(reqId);
      if (exists) {
        throw new BeeclawError(
          ERROR_CODES.ERR_CROSS_SESSION_FORBIDDEN,
          'Requirement belongs to another project or session',
        );
      }
      throw new BeeclawError(ERROR_CODES.ERR_REQUIREMENT_NOT_FOUND, `Requirement #${reqId} not found`);
    }
    if (req.activeExecutionId !== null) {
      throw new BeeclawError(
        ERROR_CODES.ERR_EXECUTION_LOCKED,
        'Execution is locked by active process',
      );
    }
    if (req.status !== 'blocked' && req.status !== 'failed' && req.status !== 'interrupted') {
      throw new BeeclawError(
        ERROR_CODES.ERR_INVALID_STATE_TRANSITION,
        `Cannot retry requirement in status ${req.status}`,
      );
    }

    assertTransitionAllowed(req.status, 'queued');
    const minOrder = this.reqRepo.getMinQueueOrder(projectId);
    const inputSource: StageInputSource =
      req.status === 'interrupted' ? 'recovery_resume' : 'direct_retry_hint';

    const updated = withTransaction(this.db, () => {
      if (req.currentStageId) {
        this.stageRepo.updateStage(req.currentStageId, {
          status: 'queued',
          inputSource,
        });
      }
      return this.reqRepo.updateFields(req.id, {
        status: 'queued',
        priorityTier: 0,
        queueOrder: minOrder - 1,
        autoRetryCount: 0,
        manualRetryCount: req.manualRetryCount + 1,
        autoRelayHops: 0,
        statusSubInfo: '重试已入队（队首）',
      });
    });

    if (updated) {
      this.callbacks.onRequirementUpdated?.(updated);
      this.cardPublisher.resolveBlockedAlert({
        sessionId: updated.sessionId,
        requirementId: updated.id,
        status: 'retried',
      });
      if (updated.currentStageId) {
        const retriedStage = this.stageRepo.getById(updated.currentStageId);
        if (retriedStage) {
          this.publishStageHandoffCard(updated, retriedStage, 'queued');
        }
      }
    }
    this.callbacks.onSystemBannerChanged?.();
    this.scheduleNext(projectId);
    return updated!;
  }

  async approveStage(
    projectId: string,
    sessionId: string,
    reqId: number,
  ): Promise<RequirementCardDto> {
    const req = this.reqRepo.getByIdScoped(projectId, sessionId, reqId);
    if (!req) {
      const exists = this.reqRepo.getByIdUnsafe(reqId);
      if (exists) {
        throw new BeeclawError(ERROR_CODES.ERR_CROSS_SESSION_FORBIDDEN, 'Cross session forbidden');
      }
      throw new BeeclawError(ERROR_CODES.ERR_REQUIREMENT_NOT_FOUND, `Requirement #${reqId} not found`);
    }
    if (req.status !== 'review' || req.reviewKind !== 'stage') {
      throw new BeeclawError(
        ERROR_CODES.ERR_INVALID_STATE_TRANSITION,
        'Only stage review can be approved via approveStage',
      );
    }

    const project = this.projectRepo.getById(projectId);
    const stage = req.currentStageId ? this.stageRepo.getById(req.currentStageId) : null;
    if (!project || !stage) {
      throw new BeeclawError(ERROR_CODES.ERR_STAGE_NOT_RUNNING, 'Current stage not found');
    }

    const pipeline = this.ensureRequirementPipeline(req, project.enabledRoleIds);
    const currentIdx = this.resolveCurrentPipelineNodeIndex(pipeline, req, stage);
    const nextNode = this.findNextEnabledNode(pipeline, currentIdx);

    if (nextNode) {
      const summary = req.lastReportSummary || `${stage.roleSnapshot.roleName} 阶段已通过用户确认`;
      const handoffBrief = [
        `上一阶段「${stage.roleSnapshot.roleName}」已通过开发者确认。`,
        `阶段结论：${summary}`,
        `请严格承接前置已确认文档并完成「${nextNode.roleName}」职责。`,
      ].join('\n\n');

      const advanced = this.enqueuePipelineNodeStage({
        req,
        pipeline,
        targetNode: nextNode,
        inputSource: 'pipeline_advance',
        promptSummary: handoffBrief,
        reworkRound: req.reworkRound,
        statusSubInfo: `阶段验收通过，已确定性推进至「${nextNode.roleName}」`,
        resetAutoRelayHops: true,
      });
      if (advanced) {
        this.callbacks.onRequirementUpdated?.(advanced);
        this.cardPublisher.resolveStageDelivery({
          sessionId: req.sessionId,
          requirementId: req.id,
          stageId: stage.id,
          status: 'approved_handoff',
        });
        const nextStage = advanced.currentStageId
          ? this.stageRepo.getById(advanced.currentStageId)
          : null;
        if (nextStage) {
          this.publishStageHandoffCard(advanced, nextStage, 'queued');
        }
        const msg = this.sessionRepo.insertMessage({
          sessionId: req.sessionId,
          kind: 'system_notice',
          contentText: `✅ #${req.id}「${stage.roleSnapshot.roleName}」已通过验收，自动推进至「${nextNode.roleName}」。`,
        });
        this.callbacks.onMessageCreated?.(req.sessionId, msg);
      }
      this.scheduleNext(projectId);
      return advanced ?? this.reqRepo.getByIdUnsafe(req.id)!;
    }

    // 若流水线已无后续启用节点（例如用户在确认卡片取消勾选了后续节点），确定性转入 final 待验收，不再经 LLM 盲猜
    const finalReq = this.reqRepo.updateFields(req.id, {
      status: 'review',
      reviewKind: 'final',
      autoRelayHops: 0,
      statusSubInfo: req.pipeline?.requiresCommit === false ? '分析完成待确认归档' : '最终待验收',
    });
    if (finalReq) {
      this.callbacks.onRequirementUpdated?.(finalReq);
      this.cardPublisher.resolveStageDelivery({
        sessionId: req.sessionId,
        requirementId: req.id,
        stageId: stage.id,
        status: 'approved_handoff',
      });
      const stageReport = this.stageRepo.listStageReportsByRequirement(req.id).get(stage.id);
      const stages = this.stageRepo.listByRequirement(req.id);
      const isRevision = stages.some(
        (prev) => prev.stageIndex < stage.stageIndex && prev.roleId === stage.roleId,
      );
      this.cardPublisher.publishStageDelivery({
        req: finalReq,
        stage,
        stageReport,
        fallbackDocTitle: inferDefaultDocumentTitle({
          roleId: stage.roleId,
          roleName: stage.roleSnapshot.roleName,
          isRevision,
        }),
        gateMode: 'user_approve',
        reviewKind: 'final',
        nextRole: null,
        diffStats: finalReq.diffStats,
        status: 'pending_final_review',
      });
    }
    this.scheduleNext(projectId);
    return finalReq ?? this.reqRepo.getByIdUnsafe(req.id)!;
  }

  async interruptAndDeliver(
    projectId: string,
    sessionId: string,
    reqId: number,
  ): Promise<RequirementCardDto> {
    const req = this.reqRepo.getByIdScoped(projectId, sessionId, reqId);
    if (!req) {
      throw new BeeclawError(ERROR_CODES.ERR_CROSS_SESSION_FORBIDDEN, 'Cross session forbidden');
    }
    if (
      req.status !== 'running' &&
      !(
        req.status === 'decision' &&
        req.pendingInteractionType === 'guardrail' &&
        req.activeExecutionId !== null
      )
    ) {
      throw new BeeclawError(
        ERROR_CODES.ERR_INVALID_STATE_TRANSITION,
        'Requirement is not running',
      );
    }

    const pendingOutbox = this.outboxRepo.consumePendingFollowupsForRequirement(req.id);
    const legacyPending = this.stageRepo.consumePendingFollowups(req.id);
    const pending = [
      ...pendingOutbox.map((i) => i.contentText),
      ...legacyPending,
    ];
    if (pending.length === 0) {
      return req;
    }

    if (req.pendingInteractionType === 'guardrail') {
      this.guardrailServer.registry.cancelByRequirement(req.id, '用户打断并投递新追问');
    }
    const active = this.activeExecutions.get(req.id);
    if (active) {
      active.aborting = true;
      this.clearExecutionIntent(active);
      this.activeExecutions.delete(req.id);
      this.stuckDetector.unregister(active.executionId);
      await active.handle.abort('user_interrupt');
    }

    const minOrder = this.reqRepo.getMinQueueOrder(projectId);
    const mergedText = pending.join('\n');
    const updated = withTransaction(this.db, () => {
      if (req.currentStageId) {
        this.stageRepo.updateStage(req.currentStageId, {
          status: 'queued',
          inputSource: 'router_handoff',
        });
        this.outboxRepo.enqueue({
          projectId: req.projectId,
          sessionId: req.sessionId,
          requirementId: req.id,
          stageId: req.currentStageId,
          kind: 'user_followup',
          contentText: mergedText,
        });
      }
      return this.reqRepo.updateFields(req.id, {
        status: 'queued',
        activeExecutionId: null,
        pendingInteractionId: null,
        pendingInteractionType: null,
        priorityTier: 0,
        queueOrder: minOrder - 1,
        lastReportSummary: `来自补充指令：${mergedText}`,
        statusSubInfo: '已打断当前轮并投递追问，等待重新调度',
      });
    });

    if (updated) this.callbacks.onRequirementUpdated?.(updated);
    this.scheduleNext(projectId);
    return updated!;
  }

  async getCommitContext(
    projectId: string,
    sessionId: string,
    reqId: number,
  ): Promise<CommitContextDto> {
    const req = this.reqRepo.getByIdScoped(projectId, sessionId, reqId);
    if (!req) {
      const exists = this.reqRepo.getByIdUnsafe(reqId);
      if (exists) {
        throw new BeeclawError(ERROR_CODES.ERR_CROSS_SESSION_FORBIDDEN, 'Cross session forbidden');
      }
      throw new BeeclawError(ERROR_CODES.ERR_REQUIREMENT_NOT_FOUND, `Requirement #${reqId} not found`);
    }
    const project = this.projectRepo.getById(projectId);
    if (!project) {
      throw new BeeclawError(ERROR_CODES.ERR_PROJECT_NOT_FOUND, 'Project not found');
    }
    const workspaceDir = resolveRequirementWorkspaceDir(project, req);
    if (this.phase2?.gitService && (await this.phase2.gitService.isGitRepo(workspaceDir))) {
      return this.phase2.gitService.getCommitContext(workspaceDir, req);
    }
    return {
      canAmend: false,
      lastCommitMessage: null,
      workspaceMode: req.workspaceMode,
      hasChanges: Boolean(req.diffStats && req.diffStats.filesCount > 0),
      branchName: req.branchName,
    };
  }

  async commitFinal(input: {
    projectId: string;
    sessionId: string;
    reqId: number;
    commitMessage: string;
    noVerify?: boolean;
    amend?: boolean;
    allowDirtyDirect?: boolean;
  }): Promise<{ requirement: RequirementCardDto; commitSha: string | null }> {
    const req = this.reqRepo.getByIdScoped(input.projectId, input.sessionId, input.reqId);
    if (!req) {
      const exists = this.reqRepo.getByIdUnsafe(input.reqId);
      if (exists) {
        throw new BeeclawError(ERROR_CODES.ERR_CROSS_SESSION_FORBIDDEN, 'Cross session forbidden');
      }
      throw new BeeclawError(ERROR_CODES.ERR_REQUIREMENT_NOT_FOUND, `Requirement #${input.reqId} not found`);
    }
    if (req.status !== 'review' || req.reviewKind !== 'final') {
      throw new BeeclawError(
        ERROR_CODES.ERR_INVALID_STATE_TRANSITION,
        'Only final review requirements can be committed',
      );
    }

    const project = this.projectRepo.getById(req.projectId);
    const workspaceDir = project ? resolveRequirementWorkspaceDir(project, req) : req.worktreePath;
    const shouldSkipCommit =
      req.pipeline?.requiresCommit === false ||
      (req.workspaceMode === 'direct' && Boolean(input.allowDirtyDirect));

    // Phase 0 mock pre-commit failure simulation: if worker emitted a simulated hook failure and no rework happened after it
    if (!shouldSkipCommit && !input.noVerify) {
      const events = this.stageRepo.listWorkerEventsByRequirement(req.id);
      let hookBroken = false;
      for (const ev of events) {
        if (ev.eventType === 'command' && ev.payload.simulateCommitHookFail === true) {
          hookBroken = true;
        }
        if (ev.eventType === 'direct_input' && ev.payload.source === 'direct_rework') {
          hookBroken = false;
        }
      }
      if (hookBroken) {
        throw new BeeclawError(
          ERROR_CODES.ERR_COMMIT_HOOK_FAILED,
          'pre-commit hook 检查未通过',
          {
            stderr:
              '✖ eslint src/export-csv.ts\n  12:5  error  Unexpected console statement (no-console)\nhusky - pre-commit script failed (code 1)',
          },
        );
      }
    }

    let commitSha: string | null = null;
    if (!shouldSkipCommit) {
      if (
        this.phase2?.gitService &&
        workspaceDir &&
        (await this.phase2.gitService.isGitRepo(workspaceDir))
      ) {
        if (input.amend) {
          const ctx = await this.phase2.gitService.getCommitContext(workspaceDir, req);
          if (!ctx.canAmend) {
            throw new BeeclawError(
              ERROR_CODES.ERR_VALIDATION_FAILED,
              '当前分支 HEAD 不属于本需求的未推送本地提交，无法执行 --amend 合并提交',
            );
          }
        }
        const committed = await this.phase2.gitService.stageAllAndCommit(
          workspaceDir,
          input.commitMessage,
          { noVerify: input.noVerify, amend: input.amend },
        );
        commitSha = committed.commitSha;
      } else {
        commitSha = req.worktreePath ? `mock-${req.id}` : null;
      }
    }

    assertTransitionAllowed(req.status, 'completed');
    const completed = this.reqRepo.updateFields(req.id, {
      status: 'completed',
      reviewKind: null,
      finalCommitSha: commitSha,
      statusSubInfo: commitSha
        ? input.amend
          ? `已合并提交 ${commitSha}`
          : `已提交 ${commitSha}`
        : input.allowDirtyDirect
          ? '已标记完成（保留工作区改动）'
          : '已确认归档完成',
    });

    if (completed) {
      cleanupRequirementScratchDir(this.resolvedUserDataDir, req.id);
      const reports = Array.from(this.stageRepo.listStageReportsByRequirement(req.id).values());
      const touched = Array.from(new Set(reports.flatMap((r) => r.filesTouched)));
      this.worklogRepo.record({
        projectId: req.projectId,
        requirementId: req.id,
        title: req.title,
        summary: req.lastReportSummary || input.commitMessage || '仅标记完成',
        touchedFiles: touched,
        finalCommitSha: commitSha,
      });
      const proj = this.projectRepo.getById(req.projectId);
      if (proj) {
        this.codeMapService.refresh(proj);
      }
      this.callbacks.onRequirementUpdated?.(completed);
      this.cardPublisher.resolveStageDelivery({
        sessionId: completed.sessionId,
        requirementId: completed.id,
        status: shouldSkipCommit ? 'archived' : 'committed',
        resolvedSummary: commitSha
          ? `已提交 ${commitSha}`
          : completed.statusSubInfo || '已归档完成',
      });
    }
    this.callbacks.onSystemBannerChanged?.();
    this.scheduleNext(req.projectId);
    return { requirement: completed!, commitSha };
  }

  async archiveFinal(input: {
    projectId: string;
    sessionId: string;
    reqId: number;
    allowDirtyDirect?: boolean;
  }): Promise<{ requirement: RequirementCardDto; commitSha: string | null }> {
    const req = this.reqRepo.getByIdScoped(input.projectId, input.sessionId, input.reqId);
    if (!req) {
      const exists = this.reqRepo.getByIdUnsafe(input.reqId);
      if (exists) {
        throw new BeeclawError(ERROR_CODES.ERR_CROSS_SESSION_FORBIDDEN, 'Cross session forbidden');
      }
      throw new BeeclawError(ERROR_CODES.ERR_REQUIREMENT_NOT_FOUND, `Requirement #${input.reqId} not found`);
    }

    const project = this.projectRepo.getById(req.projectId);
    const workspaceDir = project ? resolveRequirementWorkspaceDir(project, req) : req.worktreePath;
    let hasChanges = false;
    if (this.phase2?.gitService && workspaceDir && (await this.phase2.gitService.isGitRepo(workspaceDir))) {
      const ctx = await this.phase2.gitService.getCommitContext(workspaceDir, req);
      hasChanges = ctx.hasChanges;
    } else if (req.diffStats && req.diffStats.filesCount > 0) {
      hasChanges = true;
    }

    if (req.pipeline?.requiresCommit !== false) {
      if (req.workspaceMode === 'worktree' && hasChanges) {
        throw new BeeclawError(
          ERROR_CODES.ERR_INVALID_STATE_TRANSITION,
          'Worktree 模式存在代码改动时必须执行「完成并提交」，禁止跳过提交直接归档',
        );
      }
      if (req.workspaceMode === 'direct' && hasChanges && !input.allowDirtyDirect) {
        throw new BeeclawError(
          ERROR_CODES.ERR_INVALID_STATE_TRANSITION,
          '主工作区直改模式下，需选择「仅标记完成（暂不提交）」或「完成并提交」',
        );
      }
    }

    return this.commitFinal({
      projectId: input.projectId,
      sessionId: input.sessionId,
      reqId: input.reqId,
      commitMessage: '',
      allowDirtyDirect: req.workspaceMode === 'direct' && (input.allowDirtyDirect || !hasChanges),
    });
  }

  async pauseAll(projectId: string, pauseReason: PauseReason = 'manual_global'): Promise<number> {
    const allInProject = this.reqRepo.listByProject(projectId);
    const toPause = allInProject.filter(
      (r) =>
        r.status === 'running' ||
        r.status === 'queued' ||
        (r.status === 'decision' &&
          r.pendingInteractionType === 'guardrail' &&
          r.activeExecutionId !== null),
    );

    if (toPause.length === 0) return 0;

    for (const req of toPause) {
      if (req.pendingInteractionType === 'guardrail') {
        this.guardrailServer.registry.cancelByRequirement(req.id, `暂停(${pauseReason})`);
      }
      const active = this.activeExecutions.get(req.id);
      if (active) {
        active.aborting = true;
        this.clearExecutionIntent(active);
        this.activeExecutions.delete(req.id);
        this.stuckDetector.unregister(active.executionId);
        await active.launchPromise?.catch(() => undefined);
        await active.handle.abort('pause');
      }
    }

    const updatedReqs: RequirementCardDto[] = [];
    withTransaction(this.db, () => {
      for (const req of toPause) {
        const pausedFrom: 'running' | 'queued' =
          req.status === 'queued' ? 'queued' : 'running';
        assertTransitionAllowed(req.status, 'paused', {
          fromInteractionType: req.pendingInteractionType,
        });
        if (req.currentStageId && pausedFrom === 'running') {
          this.stageRepo.updateStage(req.currentStageId, { status: 'queued' });
        }
        const updated = this.reqRepo.updateFields(req.id, {
          status: 'paused',
          pauseReason,
          pausedFromStatus: pausedFrom,
          activeExecutionId: null,
          pendingInteractionId: null,
          pendingInteractionType: null,
          statusSubInfo:
            pauseReason === 'project_switch' ? '因切换项目已暂停' : '已全局暂停',
        });
        if (updated) updatedReqs.push(updated);
      }
    });

    for (const req of updatedReqs) {
      this.callbacks.onRequirementUpdated?.(req);
    }
    this.callbacks.onSystemBannerChanged?.();
    return updatedReqs.length;
  }

  async pauseAllProjects(): Promise<number> {
    const projects = this.projectRepo.list();
    let total = 0;
    for (const proj of projects) {
      total += await this.pauseAll(proj.id, 'manual_global');
    }
    return total;
  }

  resumeAll(projectId: string, onlyReason?: PauseReason): number {
    const paused = this.reqRepo
      .listByProject(projectId)
      .filter(
        (r) =>
          r.status === 'paused' && (!onlyReason || r.pauseReason === onlyReason),
      );

    if (paused.length === 0) return 0;

    const updatedReqs: RequirementCardDto[] = [];
    withTransaction(this.db, () => {
      let minOrder = this.reqRepo.getMinQueueOrder(projectId);
      // Restore previously running ones first at priorityTier=0
      const sorted = [...paused].sort((a, b) => {
        if (a.pausedFromStatus === b.pausedFromStatus) return a.id - b.id;
        return a.pausedFromStatus === 'running' ? -1 : 1;
      });

      for (const req of sorted) {
        assertTransitionAllowed('paused', 'queued');
        const wasRunning = req.pausedFromStatus === 'running';
        if (req.currentStageId && wasRunning) {
          this.stageRepo.updateStage(req.currentStageId, {
            status: 'queued',
            inputSource: 'recovery_resume',
          });
        }
        minOrder -= 1;
        const updated = this.reqRepo.updateFields(req.id, {
          status: 'queued',
          pauseReason: null,
          pausedFromStatus: null,
          priorityTier: wasRunning ? 0 : 1,
          queueOrder: wasRunning ? minOrder : req.queueOrder,
          statusSubInfo: wasRunning ? '恢复运行（优先队列）' : '恢复排队',
        });
        if (updated) updatedReqs.push(updated);
      }
    });

    for (const req of updatedReqs) {
      this.callbacks.onRequirementUpdated?.(req);
    }
    this.callbacks.onSystemBannerChanged?.();
    this.scheduleNext(projectId);
    return updatedReqs.length;
  }

  recoverInterrupted(projectId: string): number {
    const interrupted = this.reqRepo
      .listByProject(projectId)
      .filter((r) => r.status === 'interrupted')
      .sort((a, b) => a.id - b.id);

    if (interrupted.length === 0) return 0;

    const updatedReqs: RequirementCardDto[] = [];
    withTransaction(this.db, () => {
      let minOrder = this.reqRepo.getMinQueueOrder(projectId);
      for (const req of interrupted) {
        assertTransitionAllowed('interrupted', 'queued');
        minOrder -= 1;
        if (req.currentStageId) {
          this.stageRepo.updateStage(req.currentStageId, {
            status: 'queued',
            inputSource: 'recovery_resume',
          });
        }
        const updated = this.reqRepo.updateFields(req.id, {
          status: 'queued',
          priorityTier: 0,
          queueOrder: minOrder,
          activeExecutionId: null,
          pendingInteractionId: null,
          pendingInteractionType: null,
          statusSubInfo: '重启恢复入队（优先续接）',
        });
        if (updated) updatedReqs.push(updated);
      }
    });

    for (const req of updatedReqs) {
      this.callbacks.onRequirementUpdated?.(req);
    }
    this.callbacks.onSystemBannerChanged?.();
    this.scheduleNext(projectId);
    return updatedReqs.length;
  }

  async switchProject(
    targetProjectId: string,
    confirmPause: boolean,
  ): Promise<{
    switched: boolean;
    requiresConfirm?: boolean;
    affectedRequirements?: RequirementCardDto[];
    activeProject?: ReturnType<ProjectRepository['getById']>;
  }> {
    if (this.switchingLock) {
      throw new BeeclawError(ERROR_CODES.ERR_ROUTER_BUSY, '项目切换正在进行中，请稍候');
    }
    this.switchingLock = true;
    try {
      const target = this.projectRepo.getById(targetProjectId);
      if (!target) {
        throw new BeeclawError(
          ERROR_CODES.ERR_PROJECT_NOT_FOUND,
          `Project not found: ${targetProjectId}`,
        );
      }

      const currentActive = this.projectRepo.getActive();
      if (currentActive && currentActive.id === targetProjectId) {
        return { switched: true, activeProject: currentActive };
      }

      if (currentActive) {
        const affected = this.reqRepo.listActiveForSwitchModal(currentActive.id);
        if (affected.length > 0 && !confirmPause) {
          return {
            switched: false,
            requiresConfirm: true,
            affectedRequirements: affected,
          };
        }
        if (affected.length > 0) {
          await this.pauseAll(currentActive.id, 'project_switch');
        }
      }

      let activated = this.projectRepo.setActive(targetProjectId);
      if (
        activated &&
        this.phase2?.gitService &&
        (await this.phase2.gitService.isGitRepo(activated.rootPath))
      ) {
        const freshBranch = await this.phase2.gitService.getCurrentBranch(activated.rootPath);
        activated =
          this.projectRepo.update(activated.id, {
            baseBranch: freshBranch,
            pathMissing: false,
          }) ?? activated;
      }
      await this.phase2?.headWatcher?.watchProject(activated);
      // Only auto-resume tasks paused by project_switch; manual_global remains paused!
      this.resumeAll(targetProjectId, 'project_switch');
      this.callbacks.onSystemBannerChanged?.();
      return { switched: true, activeProject: this.projectRepo.getById(targetProjectId) ?? activated };
    } finally {
      this.switchingLock = false;
    }
  }

  /** Helper for RouterLoop to inspect available roles in a project. */
  getEnabledRolesForProject(projectId: string): RoleDto[] {
    const project = this.projectRepo.getById(projectId);
    if (!project) return [];
    return this.roleRepo
      .listByIds(project.enabledRoleIds)
      .filter((r) => r.enabled);
  }

  /** Helper for creating RoleSnapshot cleanly. */
  buildRoleSnapshot(projectId: string, role: RoleDto): RoleSnapshot {
    const assignee = pickRoleAssignee(this.reqRepo, projectId, role);
    return {
      roleId: role.id,
      roleName: role.name,
      assignee,
      engine: role.engine,
      model: role.model,
      reasoningEffort: role.reasoningEffort,
      accessMode: role.accessMode as AccessMode,
      guideMarkdown: role.guideMarkdown,
      flowMode: role.flowMode,
      concurrencyLimit: role.concurrencyLimit,
      deliverableFormat: role.deliverableFormat,
    };
  }
}
