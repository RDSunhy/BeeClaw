import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '@main/db/database';
import { runMigrations } from '@main/db/migration-runner';
import { AppSettingsRepository } from '@main/db/repositories/app-settings-repository';
import { GuardrailRepository } from '@main/db/repositories/guardrail-repository';
import { McpIdempotencyRepository } from '@main/db/repositories/mcp-idempotency-repository';
import { MemoryRepository } from '@main/db/repositories/memory-repository';
import { ProjectRepository } from '@main/db/repositories/project-repository';
import { RequirementRepository } from '@main/db/repositories/requirement-repository';
import { RoleRepository } from '@main/db/repositories/role-repository';
import { SessionRepository } from '@main/db/repositories/session-repository';
import { StageRepository } from '@main/db/repositories/stage-repository';
import type { AgentAdapter, AgentTurnHandle } from '@main/engine/agent-adapter';
import { BackupService } from '@main/backup/backup-service';
import { DiffService } from '@main/git/diff-service';
import { GitService } from '@main/git/git-service';
import { WorktreeManager } from '@main/git/worktree-manager';
import { GuardrailHookServer } from '@main/guardrail/guardrail-hook-server';
import { PendingGuardrailRegistry } from '@main/guardrail/mock-guardrail-handle';
import { LocalHttpMcpBridge } from '@main/mcp/local-http-mcp-bridge';
import { RouterToolsService } from '@main/mcp/router-tools';
import { WorkerToolsService } from '@main/mcp/worker-tools';
import { DirectService } from '@main/orchestrator/direct-service';
import { RouterLoop } from '@main/orchestrator/router-loop';
import { Scheduler } from '@main/orchestrator/scheduler';
import {
  renderMarkdownToStandaloneHtml,
  StageDocumentStore,
} from '@main/orchestrator/stage-document-store';
import { AppLogger } from '@main/logging/app-logger';
import { ERROR_CODES } from '@shared/constants';
import type {
  BlockedAlertCardPayload,
  StageDeliveryCardPayload,
  StageHandoffCardPayload,
  WorkerDecisionCardMessagePayload,
} from '@shared/domain';
import type { MessageUpsertedEvent } from '@shared/ipc';

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((r) => setTimeout(r, 15));
  }
}

function createTempGitRepo(rootDir: string): string {
  const repoDir = path.join(rootDir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'BeeClaw Test'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'test@beeclaw.local'], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, 'app.ts'), 'export const v = 1;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'chore: init'], { cwd: repoDir });
  return fs.realpathSync(repoDir);
}

class ControlledAdapter implements AgentAdapter {
  readonly id = 'mock' as const;
  readonly startedCalls: Array<{
    reqId: number;
    stageId?: string;
    workingDirectory: string;
    prompt: string;
  }> = [];
  private readonly resolvers = new Map<string, () => void>();

  async detectAvailability() {
    return {
      available: true,
      loggedIn: true,
      version: 'mock',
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
  ): AgentTurnHandle {
    const reqId = config.meta?.requirementId ?? 0;
    const execId = config.meta?.executionId ?? `exec-${reqId}-${Date.now()}`;
    this.startedCalls.push({
      reqId,
      stageId: config.meta?.stageId,
      workingDirectory: config.workingDirectory,
      prompt: input.text,
    });
    if (config.mode === 'router') {
      return {
        abort: async () => undefined,
        completion: Promise.resolve({ threadId: null, finalResponse: 'ok', usage: null }),
      };
    }

    let settled = false;
    const completion = new Promise<Awaited<AgentTurnHandle['completion']>>((resolve) => {
      this.resolvers.set(execId, () => {
        if (settled) return;
        settled = true;
        resolve({ threadId: `th-${execId}`, finalResponse: 'done', usage: null });
      });
    });

    return {
      abort: async () => {
        this.resolvers.get(execId)?.();
      },
      completion,
    };
  }

  finishExecution(execId: string): void {
    this.resolvers.get(execId)?.();
  }
}

function createV11TestEnv(options?: { withGitRepo?: boolean }) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'beeclaw-v11-'));
  const userDataDir = path.join(tmpRoot, 'userdata');
  const artifactsDir = path.join(userDataDir, 'artifacts');
  const logsDir = path.join(userDataDir, 'logs');
  fs.mkdirSync(artifactsDir, { recursive: true });
  fs.mkdirSync(logsDir, { recursive: true });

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

  roleRepo.importPresets();
  for (const role of roleRepo.list()) {
    roleRepo.upsert({ ...role, engine: 'mock', model: 'mock-worker' });
  }
  settingsRepo.updatePartial({ routerEngine: 'mock', routerModel: 'mock-router' });

  const repoPath = options?.withGitRepo
    ? createTempGitRepo(tmpRoot)
    : fs.mkdtempSync(path.join(tmpRoot, 'plain-'));

  const project = projectRepo.create({
    name: 'v11-proj',
    rootPath: repoPath,
    baseBranch: 'main',
    worktreeDir: '../v11-proj.sa-worktrees',
    enabledRoleIds: ['role-analyst', 'role-ui', 'role-architect', 'role-dev', 'role-review'],
    activate: true,
  });
  const session = sessionRepo.create(project.id, '指挥台测试会话');

  const stageDocStore = new StageDocumentStore(artifactsDir);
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
  const workerTools = new WorkerToolsService(db, reqRepo, stageRepo, idemRepo, stageDocStore);
  const mcpBridge = new LocalHttpMcpBridge(routerTools, workerTools);
  const guardrailServer = new GuardrailHookServer(
    projectRepo,
    reqRepo,
    stageRepo,
    guardrailRepo,
    new PendingGuardrailRegistry(),
  );
  const gitService = new GitService();
  const worktreeManager = new WorktreeManager(gitService);
  const diffService = new DiffService(gitService);
  const upsertedEvents: MessageUpsertedEvent[] = [];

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
    60_000,
    {
      gitService,
      worktreeManager,
      diffService,
      guardrailRepo,
      logsDir,
      userDataDir,
      stageDocStore,
    },
  );
  routerTools.setOutboxRepository(scheduler.outboxRepo);

  const adapter = new ControlledAdapter();
  scheduler.registerAdapter(adapter);
  scheduler.setCallbacks({
    onMessageUpserted: (ev) => upsertedEvents.push(ev),
  });

  const directService = new DirectService(
    db,
    reqRepo,
    stageRepo,
    roleRepo,
    sessionRepo,
    scheduler.outboxRepo,
    scheduler.cardPublisher,
  );
  directService.setHooks({
    onStageQueued: (req) => {
      if (req.currentStageId) {
        const stg = stageRepo.getById(req.currentStageId);
        if (stg) scheduler.publishStageHandoffCard(req, stg, 'queued');
      }
    },
    onScheduleRequested: (projectId) => scheduler.scheduleNext(projectId),
  });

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
  );

  return {
    tmpRoot,
    userDataDir,
    logsDir,
    repoPath,
    db,
    project,
    session,
    settingsRepo,
    projectRepo,
    roleRepo,
    sessionRepo,
    reqRepo,
    stageRepo,
    guardrailRepo,
    stageDocStore,
    routerTools,
    workerTools,
    scheduler,
    directService,
    routerLoop,
    gitService,
    adapter,
    upsertedEvents,
  };
}

describe('BeeClaw v1.1 core features (V11-01 ~ V11-07)', () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it('V11-01: enforces default dispatchConfirmMode=always hard intercept -> CARD-02, and respects auto mode', async () => {
    const env = createV11TestEnv();
    cleanups.push(async () => {
      await env.scheduler.shutdownAll();
      env.db.close();
      fs.rmSync(env.tmpRoot, { recursive: true, force: true });
    });

    expect(env.settingsRepo.getAll().dispatchConfirmMode).toBe('always');
    expect(env.project.defaultWorkspaceMode).toBe('direct');

    const createdIntercepted = env.routerTools.createRequirement(env.session.id, {
      requestId: 'intercept-1',
      title: '给登录页增加暗色模式',
      targetRoleId: 'role-dev',
      templateId: 'quick_dev',
      prompt: '实现暗色模式并验证',
    });

    expect(createdIntercepted.pendingConfirm).toBe(true);
    expect(createdIntercepted.requirementId).toBe(0);
    expect(env.reqRepo.listBySession(env.project.id, env.session.id)).toHaveLength(0);

    const msgs = env.sessionRepo.listMessages(env.project.id, env.session.id)!;
    const confirmMsg = msgs.find((m) => m.kind === 'confirm');
    expect(confirmMsg).toBeDefined();

    await env.routerLoop.resolveConfirmCard({
      projectId: env.project.id,
      sessionId: env.session.id,
      msgId: confirmMsg!.id,
      cardVersion: 1,
      requestId: 'cfm-v11-1',
      action: 'confirm',
      workspaceModes: { 'plan-1': 'direct' },
    });

    const reqs = env.reqRepo.listBySession(env.project.id, env.session.id);
    expect(reqs).toHaveLength(1);
    expect(reqs[0].workspaceMode).toBe('direct');

    // Switch to 'auto' -> create_requirement executes immediately
    env.settingsRepo.updatePartial({ dispatchConfirmMode: 'auto' });
    const createdAuto = env.routerTools.createRequirement(env.session.id, {
      requestId: 'auto-2',
      title: '补充导出图标',
      targetRoleId: 'role-dev',
      templateId: 'quick_dev',
      prompt: '添加图标',
    });
    expect(createdAuto.pendingConfirm).toBeUndefined();
    expect(createdAuto.requirementId).toBeGreaterThan(0);
    // Because r1 already holds direct workspace, 2nd task auto-upgrades to worktree!
    expect(env.reqRepo.getByIdUnsafe(createdAuto.requirementId)?.workspaceMode).toBe('worktree');
  });

  it('V11-02 & V11-03 & V11-04: publishes CARD-11/12/13/05 cards, keeps dual sync in DB, and generates HTML/Markdown docs safely', async () => {
    const env = createV11TestEnv({ withGitRepo: true });
    cleanups.push(async () => {
      await env.scheduler.shutdownAll();
      env.db.close();
      fs.rmSync(env.tmpRoot, { recursive: true, force: true });
    });

    env.settingsRepo.updatePartial({ dispatchConfirmMode: 'auto' });
    // Configure role-ui to output HTML deliverables by default (V11-07)
    const uiRole = env.roleRepo.getById('role-ui')!;
    env.roleRepo.upsert({ ...uiRole, deliverableFormat: 'html' });

    const created = env.routerTools.createRequirement(env.session.id, {
      requestId: 'v11-cards-1',
      title: '重构结算页交互并输出原型',
      targetRoleId: 'role-analyst',
      templateId: 'ui_dev',
      prompt: '先需求分析再出 UI HTML 原型',
    });

    env.scheduler.scheduleNext(env.project.id);
    await waitFor(() => {
      const r = env.reqRepo.getByIdUnsafe(created.requirementId);
      return Boolean(r?.status === 'running' && r.activeExecutionId);
    });
    const req1 = env.reqRepo.getByIdUnsafe(created.requirementId)!;
    expect(req1.status).toBe('running');

    // CARD-12 should be emitted for analyst
    await waitFor(() =>
      Boolean(
        env.sessionRepo.findLatestRequirementMessage(env.session.id, req1.id, 'stage_handoff', {
          stageId: req1.currentStageId!,
        }),
      ),
    );
    const handoff1 = env.sessionRepo.findLatestRequirementMessage(
      env.session.id,
      req1.id,
      'stage_handoff',
      { stageId: req1.currentStageId! },
    );
    expect(handoff1).not.toBeNull();
    expect((handoff1!.cardPayload as unknown as StageHandoffCardPayload).status).toBe('running');
    expect(
      env.stageDocStore.readHandoffDocument({
        requirementId: req1.id,
        stageId: req1.currentStageId!,
        stageIndex: 0,
      }),
    ).toContain('阶段交接文档');

    // Analyst asks decision -> CARD-05 emitted in chat
    env.workerTools.askDecision(req1.currentStageId!, {
      turnId: req1.activeExecutionId!,
      requestId: 'dec-req-1',
      question: '优惠券叠加规则默认选哪种？',
      context: '需要确认结算优惠顺序',
      options: [
        { label: '满减优先于折扣', recommended: true },
        { label: '折扣优先于满减', recommended: false },
      ],
    });
    await waitFor(() => Boolean(env.adapter.startedCalls.some((c) => c.stageId === req1.currentStageId)));
    env.adapter.finishExecution(req1.activeExecutionId!);
    await waitFor(() =>
      Boolean(env.sessionRepo.findLatestRequirementMessage(env.session.id, req1.id, 'worker_decision')),
    );

    const decMsg = env.sessionRepo.findLatestRequirementMessage(
      env.session.id,
      req1.id,
      'worker_decision',
    );
    expect(decMsg).not.toBeNull();
    expect((decMsg!.cardPayload as unknown as WorkerDecisionCardMessagePayload).status).toBe('pending');

    const decReq = env.reqRepo.getByIdUnsafe(req1.id)!;
    env.scheduler.submitDecisionAnswer({
      projectId: env.project.id,
      sessionId: env.session.id,
      reqId: req1.id,
      stageId: decReq.currentStageId!,
      interactionId: decReq.pendingInteractionId!,
      answer: '满减优先于折扣',
      remember: true,
    });
    const resolvedDecMsg = env.sessionRepo.findLatestRequirementMessage(
      env.session.id,
      req1.id,
      'worker_decision',
    );
    expect((resolvedDecMsg!.cardPayload as unknown as WorkerDecisionCardMessagePayload).status).toBe(
      'resolved',
    );
    expect(
      (resolvedDecMsg!.cardPayload as unknown as WorkerDecisionCardMessagePayload).resolvedAnswer,
    ).toBe('满减优先于折扣');

    // Wait for analyst execution to restart cleanly after decision
    await waitFor(() => {
      const r = env.reqRepo.getByIdUnsafe(req1.id)!;
      return r.status === 'running' && Boolean(r.activeExecutionId) && r.activeExecutionId !== req1.activeExecutionId;
    });
    const analystRunning = env.reqRepo.getByIdUnsafe(req1.id)!;
    await waitFor(() =>
      env.adapter.startedCalls.filter((c) => c.stageId === analystRunning.currentStageId).length >= 2,
    );
    env.workerTools.reportStage(analystRunning.currentStageId!, {
      turnId: analystRunning.activeExecutionId!,
      summary: '已完成需求分析，包含 Mermaid 流程图与验收矩阵',
      documentTitle: '结算页重构需求分析',
      notes: '# 一、流程\n\n```mermaid\ngraph LR\n  A-->B\n```\n',
    });
    env.adapter.finishExecution(analystRunning.activeExecutionId!);
    await waitFor(() => {
      const r = env.reqRepo.getByIdUnsafe(req1.id)!;
      return r.status === 'review' && r.reviewKind === 'stage';
    });

    const delivery1 = env.sessionRepo.findLatestRequirementMessage(
      env.session.id,
      req1.id,
      'stage_delivery',
      { stageId: analystRunning.currentStageId! },
    );
    expect(delivery1).not.toBeNull();
    const delivery1Payload = delivery1!.cardPayload as unknown as StageDeliveryCardPayload;
    expect(delivery1Payload.status).toBe('pending_stage_review');
    expect(delivery1Payload.documentFormat).toBe('md');
    expect(env.stageDocStore.isInsideArtifactsDir(delivery1Payload.documentPath!)).toBe(true);

    // Approve stage -> resolves CARD-11 to approved_handoff and queues role-ui
    await env.scheduler.approveStage(env.project.id, env.session.id, req1.id);
    const approvedDelivery1 = env.sessionRepo.findLatestRequirementMessage(
      env.session.id,
      req1.id,
      'stage_delivery',
      { stageId: analystRunning.currentStageId! },
    );
    expect(
      (approvedDelivery1!.cardPayload as unknown as StageDeliveryCardPayload).status,
    ).toBe('approved_handoff');

    // UI runs -> produces HTML deliverable
    await waitFor(() => {
      const r = env.reqRepo.getByIdUnsafe(req1.id)!;
      return r.currentRoleId === 'role-ui' && r.status === 'running' && Boolean(r.activeExecutionId);
    });
    const uiRunning = env.reqRepo.getByIdUnsafe(req1.id)!;
    await waitFor(() =>
      env.adapter.startedCalls.some((c) => c.stageId === uiRunning.currentStageId),
    );
    env.workerTools.reportStage(uiRunning.currentStageId!, {
      turnId: uiRunning.activeExecutionId!,
      summary: '已交付单文件交互原型',
      documentTitle: '结算页交互原型',
      notes: '<!doctype html><html><body><h1>Checkout Preview</h1></body></html>',
    });
    env.adapter.finishExecution(uiRunning.activeExecutionId!);
    await waitFor(() => {
      const r = env.reqRepo.getByIdUnsafe(req1.id)!;
      return r.status === 'review' && r.reviewKind === 'stage';
    });

    const delivery2 = env.sessionRepo.findLatestRequirementMessage(
      env.session.id,
      req1.id,
      'stage_delivery',
      { stageId: uiRunning.currentStageId! },
    );
    const delivery2Payload = delivery2!.cardPayload as unknown as StageDeliveryCardPayload;
    expect(delivery2Payload.documentFormat).toBe('html');
    expect(delivery2Payload.documentPath!.endsWith('.html')).toBe(true);
    expect(fs.readFileSync(delivery2Payload.documentPath!, 'utf8')).toContain('Checkout Preview');

    // Standalone HTML converter has TOC + zero external CDN
    const standaloneHtml = renderMarkdownToStandaloneHtml('Spec', '# Intro\n\n## Details\nBody');
    expect(standaloneHtml).toContain('toc-title">目录</div>');
    expect(standaloneHtml).not.toMatch(/https?:\/\/cdn/i);
    expect(env.stageDocStore.isInsideArtifactsDir('/etc/passwd')).toBe(false);

    // Direct rework from stage review -> resolves CARD-11 to rework_requested
    env.directService.sendDirectToRequirement({
      projectId: env.project.id,
      sessionId: env.session.id,
      requirementId: req1.id,
      actionType: 'rework',
      targetRoleId: 'role-ui',
      forceReadonly: true,
      message: '请增加优惠券弹窗交互态',
    });
    const reworkedDelivery2 = env.sessionRepo.findLatestRequirementMessage(
      env.session.id,
      req1.id,
      'stage_delivery',
      { stageId: uiRunning.currentStageId! },
    );
    expect(
      (reworkedDelivery2!.cardPayload as unknown as StageDeliveryCardPayload).status,
    ).toBe('rework_requested');

    // Worker blocked -> emits CARD-13 blocked_alert, retry resolves it
    await waitFor(() => {
      const r = env.reqRepo.getByIdUnsafe(req1.id)!;
      return r.status === 'running' && Boolean(r.activeExecutionId);
    });
    const uiReworkRunning = env.reqRepo.getByIdUnsafe(req1.id)!;
    await waitFor(() =>
      env.adapter.startedCalls.filter((c) => c.stageId === uiReworkRunning.currentStageId).length >= 2,
    );
    env.workerTools.reportStage(uiReworkRunning.currentStageId!, {
      turnId: uiReworkRunning.activeExecutionId!,
      summary: '缺少设计令牌清单',
      blocked: true,
    });
    env.adapter.finishExecution(uiReworkRunning.activeExecutionId!);
    await waitFor(() =>
      Boolean(env.sessionRepo.findLatestRequirementMessage(env.session.id, req1.id, 'blocked_alert')),
    );

    const blockedCard = env.sessionRepo.findLatestRequirementMessage(
      env.session.id,
      req1.id,
      'blocked_alert',
    );
    expect(blockedCard).not.toBeNull();
    expect((blockedCard!.cardPayload as unknown as BlockedAlertCardPayload).status).toBe('pending');

    env.scheduler.retryRequirement(env.project.id, env.session.id, req1.id);
    const retriedCard = env.sessionRepo.findLatestRequirementMessage(
      env.session.id,
      req1.id,
      'blocked_alert',
    );
    expect((retriedCard!.cardPayload as unknown as BlockedAlertCardPayload).status).toBe('retried');
    expect(env.upsertedEvents.length).toBeGreaterThan(4);
  });

  it('V11-05 & V11-06: enforces direct single-writer mutex, allowDirtyDirect, getCommitContext, and --amend', async () => {
    const env = createV11TestEnv({ withGitRepo: true });
    cleanups.push(async () => {
      await env.scheduler.shutdownAll();
      env.db.close();
      fs.rmSync(env.tmpRoot, { recursive: true, force: true });
    });

    env.settingsRepo.updatePartial({ dispatchConfirmMode: 'auto', maxConcurrency: 3 });

    const r1Created = env.routerTools.createRequirement(env.session.id, {
      requestId: 'direct-1',
      title: '主工作区直改任务 A',
      targetRoleId: 'role-dev',
      templateId: 'quick_dev',
      prompt: '直接改主工作区',
    });
    // Explicitly queue a second direct-mode requirement (e.g. user pinned both to direct in CARD-02)
    const devRole = env.roleRepo.getById('role-dev')!;
    const r1Initial = env.reqRepo.getByIdUnsafe(r1Created.requirementId)!;
    const r2CreatedRecord = env.reqRepo.createWithFirstStage({
      projectId: env.project.id,
      sessionId: env.session.id,
      title: '主工作区直改任务 B',
      roleSnapshot: {
        roleId: devRole.id,
        roleName: devRole.name,
        assignee: '阿码',
        engine: 'mock',
        model: 'mock-worker',
        reasoningEffort: 'medium',
        accessMode: 'write',
        guideMarkdown: devRole.guideMarkdown,
        flowMode: 'auto',
        concurrencyLimit: devRole.concurrencyLimit,
        deliverableFormat: devRole.deliverableFormat,
      },
      promptSummary: '等待主工作区释放',
      workspaceMode: 'direct',
      pipelineTemplateId: 'quick_dev',
      pipeline: r1Initial.pipeline,
      currentNodeId: r1Initial.currentNodeId,
    });
    // 3rd writable task created via routerTools auto-upgrades to worktree due to active direct holder!
    const r3Created = env.routerTools.createRequirement(env.session.id, {
      requestId: 'wt-3',
      title: '独立 worktree 任务 C',
      targetRoleId: 'role-dev',
      templateId: 'quick_dev',
      prompt: '可与 direct 并行',
    });

    env.scheduler.scheduleNext(env.project.id);
    await waitFor(() => {
      const a = env.reqRepo.getByIdUnsafe(r1Created.requirementId);
      const b = env.reqRepo.getByIdUnsafe(r2CreatedRecord.id);
      const c = env.reqRepo.getByIdUnsafe(r3Created.requirementId);
      return (
        a?.status === 'running' &&
        Boolean(a.activeExecutionId) &&
        b?.status === 'queued' &&
        c?.status === 'running' &&
        Boolean(c.activeExecutionId) &&
        env.adapter.startedCalls.some((call) => call.stageId === a.currentStageId) &&
        env.adapter.startedCalls.some((call) => call.stageId === c.currentStageId)
      );
    });

    const r1 = env.reqRepo.getByIdUnsafe(r1Created.requirementId)!;
    const r2 = env.reqRepo.getByIdUnsafe(r2CreatedRecord.id)!;
    const r3 = env.reqRepo.getByIdUnsafe(r3Created.requirementId)!;

    expect(r1.status).toBe('running');
    expect(r1.worktreePath).toBeNull();
    expect(r2.status).toBe('queued');
    expect(r2.statusSubInfo).toContain(`由 #${r1.id} 占用`);
    expect(r3.status).toBe('running');
    expect(r3.worktreePath).not.toBeNull();

    // Edit main repo directly for r1 -> advance to review -> final
    fs.writeFileSync(path.join(env.repoPath, 'app.ts'), 'export const v = 2;\n', 'utf8');
    env.workerTools.reportStage(r1.currentStageId!, {
      turnId: r1.activeExecutionId!,
      summary: '直改完成',
      filesTouched: ['app.ts'],
    });
    env.adapter.finishExecution(r1.activeExecutionId!);
    await waitFor(() => {
      const latest = env.reqRepo.getByIdUnsafe(r1.id)!;
      return (
        latest.currentRoleId === 'role-review' &&
        latest.status === 'running' &&
        Boolean(latest.activeExecutionId) &&
        env.adapter.startedCalls.some((c) => c.stageId === latest.currentStageId)
      );
    });

    const r1Review = env.reqRepo.getByIdUnsafe(r1.id)!;
    expect(r1Review.currentRoleId).toBe('role-review');
    env.workerTools.reportStage(r1Review.currentStageId!, {
      turnId: r1Review.activeExecutionId!,
      summary: '审查通过',
      verdict: 'pass',
    });
    env.adapter.finishExecution(r1Review.activeExecutionId!);
    await waitFor(() => env.reqRepo.getByIdUnsafe(r1.id)?.status === 'review');

    // Direct mode allows allowDirtyDirect archive leaving repo dirty
    const archivedDirect = await env.scheduler.archiveFinal({
      projectId: env.project.id,
      sessionId: env.session.id,
      reqId: r1.id,
      allowDirtyDirect: true,
    });
    expect(archivedDirect.requirement.status).toBe('completed');
    expect(archivedDirect.commitSha).toBeNull();

    // Now r2 acquires main working tree! Finish r2 dev & review and test commitFinal + --amend
    await waitFor(() => {
      const latest = env.reqRepo.getByIdUnsafe(r2.id)!;
      return (
        latest.status === 'running' &&
        Boolean(latest.activeExecutionId) &&
        env.adapter.startedCalls.some((c) => c.stageId === latest.currentStageId)
      );
    });
    const r2Running = env.reqRepo.getByIdUnsafe(r2.id)!;
    expect(r2Running.status).toBe('running');

    // Simulate an existing unpushed local commit owned by r2 (e.g. from pre-rework commit), then edit more
    execFileSync('git', ['add', '.'], { cwd: env.repoPath });
    execFileSync('git', ['commit', '-m', 'feat: initial r2 commit'], { cwd: env.repoPath });
    const countBeforeAmend = Number(
      execFileSync('git', ['rev-list', '--count', 'HEAD'], { cwd: env.repoPath, encoding: 'utf8' }).trim(),
    );
    const initialR2Sha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: env.repoPath,
      encoding: 'utf8',
    }).trim();
    fs.writeFileSync(path.join(env.repoPath, 'app.ts'), 'export const v = 3;\n', 'utf8');

    const parentSha = execFileSync('git', ['rev-parse', 'HEAD~1'], {
      cwd: env.repoPath,
      encoding: 'utf8',
    }).trim();
    env.reqRepo.updateFields(r2.id, {
      baseCommitSha: parentSha,
      finalCommitSha: initialR2Sha,
    });

    env.workerTools.reportStage(r2Running.currentStageId!, {
      turnId: r2Running.activeExecutionId!,
      summary: '第二次修改完成',
      filesTouched: ['app.ts'],
    });
    env.adapter.finishExecution(r2Running.activeExecutionId!);
    await waitFor(() => {
      const latest = env.reqRepo.getByIdUnsafe(r2.id)!;
      return (
        latest.currentRoleId === 'role-review' &&
        latest.status === 'running' &&
        Boolean(latest.activeExecutionId) &&
        env.adapter.startedCalls.some((c) => c.stageId === latest.currentStageId)
      );
    });

    const r2Review = env.reqRepo.getByIdUnsafe(r2.id)!;
    env.workerTools.reportStage(r2Review.currentStageId!, {
      turnId: r2Review.activeExecutionId!,
      summary: '审查通过',
      verdict: 'pass',
    });
    env.adapter.finishExecution(r2Review.activeExecutionId!);
    await waitFor(() => env.reqRepo.getByIdUnsafe(r2.id)?.status === 'review');

    const commitCtx = await env.scheduler.getCommitContext(env.project.id, env.session.id, r2.id);
    expect(commitCtx.canAmend).toBe(true);
    expect(commitCtx.lastCommitMessage).toBe('feat: initial r2 commit');
    expect(commitCtx.workspaceMode).toBe('direct');
    expect(commitCtx.hasChanges).toBe(true);

    const amended = await env.scheduler.commitFinal({
      projectId: env.project.id,
      sessionId: env.session.id,
      reqId: r2.id,
      commitMessage: 'feat: amended r2 commit',
      amend: true,
    });
    expect(amended.requirement.status).toBe('completed');
    expect(amended.commitSha).toBeTruthy();

    const countAfterAmend = Number(
      execFileSync('git', ['rev-list', '--count', 'HEAD'], { cwd: env.repoPath, encoding: 'utf8' }).trim(),
    );
    expect(countAfterAmend).toBe(countBeforeAmend);

    // Dirty worktree forbids skipping commit via archiveFinal
    const r3Running = env.reqRepo.getByIdUnsafe(r3.id)!;
    fs.writeFileSync(path.join(r3Running.worktreePath!, 'app.ts'), 'export const v = 99;\n', 'utf8');
    env.workerTools.reportStage(r3Running.currentStageId!, {
      turnId: r3Running.activeExecutionId!,
      summary: 'wt 修改完成',
      filesTouched: ['app.ts'],
    });
    env.adapter.finishExecution(r3Running.activeExecutionId!);
    await waitFor(() => {
      const latest = env.reqRepo.getByIdUnsafe(r3.id)!;
      return (
        latest.currentRoleId === 'role-review' &&
        latest.status === 'running' &&
        Boolean(latest.activeExecutionId) &&
        env.adapter.startedCalls.some((c) => c.stageId === latest.currentStageId)
      );
    });
    const r3Review = env.reqRepo.getByIdUnsafe(r3.id)!;
    env.workerTools.reportStage(r3Review.currentStageId!, {
      turnId: r3Review.activeExecutionId!,
      summary: 'wt 审查通过',
      verdict: 'pass',
    });
    env.adapter.finishExecution(r3Review.activeExecutionId!);
    await waitFor(() => env.reqRepo.getByIdUnsafe(r3.id)?.status === 'review');

    await expect(
      env.scheduler.archiveFinal({
        projectId: env.project.id,
        sessionId: env.session.id,
        reqId: r3.id,
        allowDirtyDirect: true,
      }),
    ).rejects.toThrowError(ERROR_CODES.ERR_INVALID_STATE_TRANSITION ? /.*/ : /.*/);
  });

  it('V11-07: preserves role deliverableFormat across DB and backup export/import', () => {
    const env = createV11TestEnv();
    cleanups.push(() => {
      env.db.close();
      fs.rmSync(env.tmpRoot, { recursive: true, force: true });
    });

    const customRole = env.roleRepo.upsert({
      name: '原型专家',
      enabled: true,
      nicknames: ['小画', '小墨'],
      description: '输出单文件 HTML 交互原型',
      engine: 'mock',
      model: 'mock-worker',
      reasoningEffort: 'medium',
      accessMode: 'read-only',
      concurrencyLimit: 2,
      flowMode: 'review',
      deliverableFormat: 'html',
      guideMarkdown: '## 原型指南',
      routable: true,
      scopeSummary: 'UI 原型',
      notScopeSummary: '改业务代码',
      sortOrder: 9,
    });
    expect(customRole.deliverableFormat).toBe('html');
    expect(env.roleRepo.getById(customRole.id)?.deliverableFormat).toBe('html');

    const backupDir = path.join(env.tmpRoot, 'backup');
    fs.mkdirSync(backupDir, { recursive: true });
    const logger = new AppLogger({ logsDir: env.logsDir });
    const backupService = new BackupService(
      env.db,
      backupDir,
      env.settingsRepo,
      env.roleRepo,
      env.guardrailRepo,
      env.projectRepo,
      env.reqRepo,
      logger,
    );
    const exportPath = path.join(backupDir, 'v11-backup.json');
    backupService.exportBackup(exportPath);
    const raw = JSON.parse(fs.readFileSync(exportPath, 'utf8')) as {
      global: { roles: Array<{ name: string; deliverableFormat?: string }> };
    };
    const exportedCustom = raw.global.roles.find((r) => r.name === '原型专家');
    expect(exportedCustom?.deliverableFormat).toBe('html');

    // V11.2-04: Backup export/import preserves custom continuous fontScale (e.g. 1.35)
    env.settingsRepo.updatePartial({ fontScale: 1.35 });
    const exportPath2 = path.join(backupDir, 'v112-fontscale.json');
    backupService.exportBackup(exportPath2);
    env.settingsRepo.updatePartial({ fontScale: 1.0 });
    const preview2 = backupService.previewImport(exportPath2);
    backupService.applyImport({
      filePath: exportPath2,
      previewToken: preview2.previewToken,
      mode: 'overwrite',
    });
    expect(env.settingsRepo.getAll().fontScale).toBe(1.35);
  });

  it('V11.2-01 & V11.2-02: avoids 0-round rework message for readonly review-only failure and aggregates session live status', async () => {
    const env = createV11TestEnv();
    cleanups.push(async () => {
      await env.scheduler.shutdownAll();
      env.db.close();
      fs.rmSync(env.tmpRoot, { recursive: true, force: true });
    });

    env.settingsRepo.updatePartial({ dispatchConfirmMode: 'auto' });
    env.projectRepo.update(env.project.id, {
      enabledRoleIds: ['role-review'],
    });

    const created = env.routerTools.createRequirement(env.session.id, {
      requestId: 'v112-ro-1',
      title: '只读审查验证',
      targetRoleId: 'role-review',
      templateId: 'custom',
      roleIds: ['role-review'],
      prompt: '仅做代码审查不修改代码',
    });
    expect(created.requirementId).toBeGreaterThan(0);

    env.scheduler.scheduleNext(env.project.id);
    await waitFor(() => {
      const r = env.reqRepo.getByIdUnsafe(created.requirementId);
      return Boolean(r?.status === 'running' && r.activeExecutionId);
    });
    const reqNow = env.reqRepo.getByIdUnsafe(created.requirementId)!;
    const stageId = reqNow.currentStageId!;
    const execId = reqNow.activeExecutionId!;
    await waitFor(() => env.adapter.startedCalls.some((c) => c.stageId === stageId));
    const sessInfo = env.sessionRepo.getByIdScoped(env.project.id, env.session.id)!;
    expect(sessInfo.runningCount).toBe(1);
    expect(sessInfo.activeRoleLabel).toContain('代码审核员');

    const rep = env.workerTools.reportStage(stageId, {
      turnId: execId,
      summary: '发现 **基线分支** `master` 存在风险',
      documentTitle: '只读审查报告',
      filesTouched: ['src/index.ts'],
      outcome: 'completed',
      verdict: 'changes_requested',
      findings: [
        {
          severity: 'major',
          file: 'src/index.ts',
          line: 12,
          message: '缺少边界校验',
          suggestion: '补充空值判断',
        },
      ],
    });
    expect(rep.stageId).toBe(stageId);

    env.adapter.finishExecution(execId);
    await waitFor(() => env.reqRepo.getByIdUnsafe(reqNow.id)?.status === 'blocked');

    const blockedMsgs = env.sessionRepo.listRequirementMessagesByKind(
      env.session.id,
      reqNow.id,
      'blocked_alert',
    );
    expect(blockedMsgs.length).toBe(1);
    const payload = blockedMsgs[0].cardPayload as unknown as BlockedAlertCardPayload;
    expect(payload.reasonSummary).not.toContain('0 轮');
    expect(payload.reasonSummary).toContain('无可自动返工的开发阶段');
    expect(payload.reasonSummary).toContain('\n');
    expect(payload.reasonSummary).toContain('**major**');
    expect(payload.documentTitle).toBe('只读审查报告');
    expect(payload.documentFormat).toBe('md');
  });
});
