import { describe, expect, it } from 'vitest';
import { openDatabase } from '../../../src/main/db/database';
import { runMigrations } from '../../../src/main/db/migration-runner';
import { AppSettingsRepository } from '../../../src/main/db/repositories/app-settings-repository';
import { GuardrailRepository } from '../../../src/main/db/repositories/guardrail-repository';
import { McpIdempotencyRepository } from '../../../src/main/db/repositories/mcp-idempotency-repository';
import { MemoryRepository } from '../../../src/main/db/repositories/memory-repository';
import { ProjectRepository } from '../../../src/main/db/repositories/project-repository';
import { RequirementRepository } from '../../../src/main/db/repositories/requirement-repository';
import { RoleRepository } from '../../../src/main/db/repositories/role-repository';
import { SessionRepository } from '../../../src/main/db/repositories/session-repository';
import { StageRepository } from '../../../src/main/db/repositories/stage-repository';
import type { AgentAdapter, AgentEvent, AgentTurnHandle } from '../../../src/main/engine/agent-adapter';
import { GuardrailHookServer } from '../../../src/main/guardrail/guardrail-hook-server';
import { PendingGuardrailRegistry } from '../../../src/main/guardrail/mock-guardrail-handle';
import { LocalHttpMcpBridge } from '../../../src/main/mcp/local-http-mcp-bridge';
import { RouterToolsService } from '../../../src/main/mcp/router-tools';
import { WorkerToolsService } from '../../../src/main/mcp/worker-tools';
import { RouterLoop } from '../../../src/main/orchestrator/router-loop';
import { Scheduler } from '../../../src/main/orchestrator/scheduler';
import { TurnIntentBuffer } from '../../../src/main/orchestrator/turn-intent-buffer';
import type { RoleSnapshot, TokenUsageSnapshot } from '../../../src/shared/domain';

describe('TurnIntentBuffer cancellation', () => {
  it('clears terminal intents and callbacks when a turn is cancelled', () => {
    const buffer = new TurnIntentBuffer();
    let callbackCount = 0;
    buffer.beginTurn('exec-1', () => {
      callbackCount += 1;
    });
    buffer.clearTurn('exec-1');
    buffer.recordIntent('exec-1', {
      kind: 'checkpoint_diagnosis',
      diagnosis: { rootCause: 'root', targetFiles: [], fixPlan: 'fix' },
      recordedAt: Date.now(),
    });
    expect(buffer.hasTerminalIntent('exec-1')).toBe(false);
    expect(callbackCount).toBe(0);
    expect(buffer.consumeIntent('exec-1')).toBeUndefined();
  });
});

class ControllableMockAdapter implements AgentAdapter {
  readonly id = 'mock' as const;
  readonly startedReqIds: number[] = [];
  readonly promptsByMode: Array<{
    mode: 'router' | 'worker';
    reqId: number;
    text: string;
    workingDirectory: string;
    ephemeral?: boolean;
  }> = [];
  readonly resolvers = new Map<number, (aborted?: boolean) => void>();
  routerResponseOverride: {
    finalResponse: string;
    errorMessage?: string;
    usage?: TokenUsageSnapshot | null;
    hangUntilAbort?: boolean;
  } | null = null;
  readonly eventCallbacks = new Map<number, (ev: AgentEvent) => void>();

  async detectAvailability() {
    return {
      available: true,
      loggedIn: true,
      version: '1.0.0',
      executablePath: 'mock',
      errorCode: null,
      message: 'ok',
    };
  }

  async listModels() {
    return {
      engine: 'mock' as const,
      available: true,
      models: [],
      fetchedAt: new Date().toISOString(),
      errorMessage: null,
    };
  }

  runTurn(
    config: Parameters<AgentAdapter['runTurn']>[0],
    input: Parameters<AgentAdapter['runTurn']>[1],
    onEvent: Parameters<AgentAdapter['runTurn']>[2],
  ): AgentTurnHandle {
    const reqId = config.meta?.requirementId ?? 0;
    this.startedReqIds.push(reqId);
    this.promptsByMode.push({
      mode: config.mode,
      reqId,
      text: input.text,
      workingDirectory: config.workingDirectory,
      ephemeral: config.ephemeral,
    });
    this.eventCallbacks.set(reqId, onEvent);

    if (config.mode === 'router' && this.routerResponseOverride && !this.routerResponseOverride.hangUntilAbort) {
      const override = this.routerResponseOverride;
      if (override.usage) {
        onEvent({ type: 'usage.reported', usage: override.usage });
      }
      return {
        abort: async () => undefined,
        completion: Promise.resolve({
          threadId: `router-th-${reqId}`,
          finalResponse: override.finalResponse,
          errorMessage: override.errorMessage,
          usage: override.usage ?? null,
        }),
      };
    }

    let settled = false;
    const completion = new Promise<{
      threadId: string | null;
      finalResponse: string;
      usage: null;
      aborted?: boolean;
    }>((resolve) => {
      this.resolvers.set(reqId, (aborted = false) => {
        if (settled) return;
        settled = true;
        resolve({
          threadId: `th-${reqId}`,
          finalResponse: aborted ? '' : 'done',
          usage: null,
          aborted,
        });
      });
    });

    return {
      abort: async () => {
        this.resolvers.get(reqId)?.(true);
      },
      completion,
    };
  }
}

function makeHarness() {
  const db = openDatabase(':memory:');
  runMigrations(db, { dbPath: ':memory:' });
  const settingsRepo = new AppSettingsRepository(db);
  const projectRepo = new ProjectRepository(db);
  const roleRepo = new RoleRepository(db);
  const sessionRepo = new SessionRepository(db);
  const reqRepo = new RequirementRepository(db);
  const stageRepo = new StageRepository(db);
  const memoryRepo = new MemoryRepository(db);
  const guardrailRepo = new GuardrailRepository(db);
  const idemRepo = new McpIdempotencyRepository(db);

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
  const workerTools = new WorkerToolsService(db, reqRepo, stageRepo, idemRepo);
  const mcpBridge = new LocalHttpMcpBridge(routerTools, workerTools);
  const guardrailServer = new GuardrailHookServer(
    projectRepo,
    reqRepo,
    stageRepo,
    guardrailRepo,
    new PendingGuardrailRegistry(),
  );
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
  );
  const adapter = new ControllableMockAdapter();
  scheduler.registerAdapter(adapter);

  return {
    db,
    settingsRepo,
    projectRepo,
    roleRepo,
    sessionRepo,
    reqRepo,
    stageRepo,
    memoryRepo,
    mcpBridge,
    routerTools,
    workerTools,
    scheduler,
    adapter,
    guardrailServer,
  };
}

function snap(roleId: string, roleName: string, concurrencyLimit: number): RoleSnapshot {
  return {
    roleId,
    roleName,
    assignee: '',
    engine: 'mock',
    model: 'mock',
    reasoningEffort: 'medium',
    accessMode: 'write',
    guideMarkdown: '',
    flowMode: 'auto',
    concurrencyLimit,
  };
}

describe('orchestrator/scheduler concurrency, bypass, pin, switch & manual pause', () => {
  it('enforces global limit + per-role limit with head-of-line bypass and pin ordering (TASK-05)', async () => {
    const h = makeHarness();
    try {
      h.settingsRepo.updatePartial({ maxConcurrency: 3 });
      const proj = h.projectRepo.create({
        name: 'p1',
        rootPath: '/tmp/sch-1',
        baseBranch: 'main',
        worktreeDir: '../sch-1.sa-worktrees',
        activate: true,
      });
      const sess = h.sessionRepo.create(proj.id, 's1');

      // Queue: #1 Test (limit 1), #2 Test (limit 1), #3 Dev (limit 2)
      const r1 = h.reqRepo.createWithFirstStage({
        projectId: proj.id,
        sessionId: sess.id,
        title: 'test-1',
        roleSnapshot: snap('role-test', '测试', 1),
        promptSummary: 't1',
        workspaceMode: 'worktree',
      });
      const r2 = h.reqRepo.createWithFirstStage({
        projectId: proj.id,
        sessionId: sess.id,
        title: 'test-2',
        roleSnapshot: snap('role-test', '测试', 1),
        promptSummary: 't2',
        workspaceMode: 'worktree',
      });
      const r3 = h.reqRepo.createWithFirstStage({
        projectId: proj.id,
        sessionId: sess.id,
        title: 'dev-1',
        roleSnapshot: snap('role-dev', '开发', 2),
        promptSummary: 'd1',
        workspaceMode: 'worktree',
      });

      h.scheduler.scheduleNext(proj.id);

      // #1 Test starts, #2 Test waits (role limit 1), #3 Dev skips #2 and starts!
      expect(h.reqRepo.getByIdUnsafe(r1.id)!.status).toBe('running');
      expect(h.reqRepo.getByIdUnsafe(r2.id)!.status).toBe('queued');
      expect(h.reqRepo.getByIdUnsafe(r3.id)!.status).toBe('running');

      await h.scheduler.shutdownAll();
    } finally {
      h.db.close();
    }
  });

  it('distinguishes manual_global pause vs project_switch pause upon switching projects (D13/D67)', async () => {
    const h = makeHarness();
    try {
      const projA = h.projectRepo.create({
        name: 'projA',
        rootPath: '/tmp/sch-a',
        baseBranch: 'main',
        worktreeDir: '../sch-a.sa-worktrees',
        activate: true,
      });
      const projB = h.projectRepo.create({
        name: 'projB',
        rootPath: '/tmp/sch-b',
        baseBranch: 'main',
        worktreeDir: '../sch-b.sa-worktrees',
        activate: false,
      });
      const sessA = h.sessionRepo.create(projA.id, 'sA');

      const rRunning = h.reqRepo.createWithFirstStage({
        projectId: projA.id,
        sessionId: sessA.id,
        title: 'running-task',
        roleSnapshot: snap('role-dev', '开发', 2),
        promptSummary: 'run',
        workspaceMode: 'worktree',
      });
      const rManualPaused = h.reqRepo.createWithFirstStage({
        projectId: projA.id,
        sessionId: sessA.id,
        title: 'manual-paused-task',
        roleSnapshot: snap('role-dev', '开发', 2),
        promptSummary: 'mp',
        workspaceMode: 'worktree',
      });
      h.reqRepo.updateFields(rManualPaused.id, {
        status: 'paused',
        pauseReason: 'manual_global',
        pausedFromStatus: 'queued',
      });

      h.scheduler.scheduleNext(projA.id);
      expect(h.reqRepo.getByIdUnsafe(rRunning.id)!.status).toBe('running');

      // Switch without confirm -> requiresConfirm listing only running/queued/H1
      const probeSwitch = await h.scheduler.switchProject(projB.id, false);
      expect(probeSwitch.switched).toBe(false);
      expect(probeSwitch.requiresConfirm).toBe(true);
      expect(probeSwitch.affectedRequirements).toHaveLength(1);
      expect(probeSwitch.affectedRequirements![0].id).toBe(rRunning.id);

      // Confirm switch -> rRunning paused as project_switch, rManualPaused stays manual_global
      const doSwitch = await h.scheduler.switchProject(projB.id, true);
      expect(doSwitch.switched).toBe(true);
      expect(h.reqRepo.getByIdUnsafe(rRunning.id)!.status).toBe('paused');
      expect(h.reqRepo.getByIdUnsafe(rRunning.id)!.pauseReason).toBe('project_switch');
      expect(h.reqRepo.getByIdUnsafe(rRunning.id)!.pausedFromStatus).toBe('running');
      expect(h.reqRepo.getByIdUnsafe(rManualPaused.id)!.pauseReason).toBe('manual_global');

      // Switch back to projA -> only project_switch auto-resumes (and gets priorityTier=0), manual_global stays paused!
      await h.scheduler.switchProject(projA.id, true);
      const backRunning = h.reqRepo.getByIdUnsafe(rRunning.id)!;
      expect(['queued', 'running']).toContain(backRunning.status);
      expect(backRunning.priorityTier).toBe(0);
      expect(h.reqRepo.getByIdUnsafe(rManualPaused.id)!.status).toBe('paused');

      // Manual resumeAll resumes manual_global too
      h.scheduler.resumeAll(projA.id);
      expect(['queued', 'running']).toContain(h.reqRepo.getByIdUnsafe(rManualPaused.id)!.status);

      await h.scheduler.shutdownAll();
    } finally {
      h.db.close();
    }
  });


  it('blocks looping or blocked stages and emits aborted events on router shutdown', async () => {
    const h = makeHarness();
    try {
      const dev = h.roleRepo.upsert({
        id: 'role-dev',
        name: '开发工程师',
        enabled: true,
        nicknames: ['阿码'],
        description: 'dev',
        engine: 'mock',
        model: 'mock',
        reasoningEffort: 'medium',
        accessMode: 'write',
        flowMode: 'auto',
        concurrencyLimit: 2,
        guideMarkdown: '开发',
        sortOrder: 1,
      });

      h.settingsRepo.updatePartial({ dispatchConfirmMode: 'auto' });
      const proj = h.projectRepo.create({
        name: 'p-guardrails',
        rootPath: '/tmp/sch-guardrails',
        baseBranch: 'main',
        worktreeDir: '../sch-guardrails.sa-worktrees',
        enabledRoleIds: [dev.id],
        activate: true,
      });
      const sess = h.sessionRepo.create(proj.id, 's-guardrails');

      const streamEvents: Array<{ phase: string; messageId: string }> = [];
      const routerLoop = new RouterLoop(
        h.db,
        h.settingsRepo,
        h.projectRepo,
        h.roleRepo,
        h.sessionRepo,
        h.reqRepo,
        h.memoryRepo,
        h.mcpBridge,
        h.scheduler,
      );
      routerLoop.setCallbacks({
        onRouterStream: (ev) => streamEvents.push({ phase: ev.phase, messageId: ev.messageId }),
      });

      // 1. Worker report_stage({ blocked: true }) directly marks the requirement blocked.
      const created1 = h.routerTools.createRequirement(sess.id, {
        requestId: 'blk-1',
        title: '缺失外部数据源',
        targetRoleId: dev.id,
        prompt: '读取外部数据并生成代码',
      });
      h.scheduler.scheduleNext(proj.id);
      const running1 = h.reqRepo.getByIdUnsafe(created1.requirementId)!;
      h.workerTools.reportStage(running1.currentStageId!, {
        turnId: running1.activeExecutionId!,
        summary: '缺少外部令牌无法读取数据表',
        blocked: true,
      });
      h.adapter.resolvers.get(created1.requirementId)?.(false);
      await new Promise((r) => setTimeout(r, 20));
      expect(h.reqRepo.getByIdUnsafe(created1.requirementId)?.status).toBe('blocked');

      // 2. Consecutive same-role automatic handoff triggers loop block guard
      const created2 = h.routerTools.createRequirement(sess.id, {
        requestId: 'loop-1',
        title: '防同角色空转',
        targetRoleId: dev.id,
        prompt: '首轮任务',
      });
      const req2 = h.reqRepo.getByIdUnsafe(created2.requirementId)!;
      h.stageRepo.updateStage(req2.currentStageId!, { status: 'done', outputSummary: 's1' });
      h.reqRepo.updateFields(req2.id, { status: 'running', activeExecutionId: null });
      const firstHandoff = h.routerTools.sendToRequirement(sess.id, {
        requestId: 'loop-ho-1',
        requirementId: req2.id,
        action: 'handoff',
        targetRoleId: dev.id,
        message: '继续修',
      });
      expect(firstHandoff.status).toBe('queued');

      const stage2 = h.reqRepo.getByIdUnsafe(req2.id)!.currentStageId!;
      h.stageRepo.updateStage(stage2, { status: 'done', outputSummary: 's2' });
      h.reqRepo.updateFields(req2.id, { status: 'running', activeExecutionId: null });
      const secondHandoff = h.routerTools.sendToRequirement(sess.id, {
        requestId: 'loop-ho-2',
        requirementId: req2.id,
        action: 'handoff',
        targetRoleId: dev.id,
        message: '再继续修',
      });
      expect(secondHandoff.status).toBe('blocked');
      expect(h.reqRepo.getByIdUnsafe(req2.id)?.status).toBe('blocked');

      // 3. send_to_requirement({ action: 'block' }) moves requirement cleanly to blocked
      const created3 = h.routerTools.createRequirement(sess.id, {
        requestId: 'act-block-1',
        title: 'Router主动判停',
        targetRoleId: dev.id,
        prompt: '测试 block 动作',
      });
      h.stageRepo.updateStage(h.reqRepo.getByIdUnsafe(created3.requirementId)!.currentStageId!, {
        status: 'done',
      });
      h.reqRepo.updateFields(created3.requirementId, { status: 'running', activeExecutionId: null });
      const explicitBlock = h.routerTools.sendToRequirement(sess.id, {
        requestId: 'act-block-call',
        requirementId: created3.requirementId,
        action: 'block',
        message: '前置数据缺失，请人工补充后再继续',
      });
      expect(explicitBlock.status).toBe('blocked');

      // 4. shutdownAll() emits phase='aborted' for active Router turn instead of hanging silently
      h.settingsRepo.updatePartial({ routerEngine: 'mock' });
      h.adapter.routerResponseOverride = { finalResponse: '', hangUntilAbort: true };
      await routerLoop.sendMessage({
        projectId: proj.id,
        sessionId: sess.id,
        requestId: 'shutdown-turn-1',
        text: '测试退出终止事件',
      });
      await new Promise((r) => setTimeout(r, 20));
      await routerLoop.shutdownAll();
      await new Promise((r) => setTimeout(r, 20));
      expect(streamEvents.some((e) => e.phase === 'aborted')).toBe(true);

      await h.scheduler.shutdownAll();
    } finally {
      h.db.close();
    }
  });


});
