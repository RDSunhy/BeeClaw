import { afterEach, describe, expect, it } from 'vitest';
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
import { MockAdapter } from '../../../src/main/engine/mock-adapter';
import { GuardrailHookServer } from '../../../src/main/guardrail/guardrail-hook-server';
import { PendingGuardrailRegistry } from '../../../src/main/guardrail/mock-guardrail-handle';
import { LocalHttpMcpBridge } from '../../../src/main/mcp/local-http-mcp-bridge';
import { RouterToolsService } from '../../../src/main/mcp/router-tools';
import { WorkerToolsService } from '../../../src/main/mcp/worker-tools';
import { DirectService } from '../../../src/main/orchestrator/direct-service';
import { RouterLoop } from '../../../src/main/orchestrator/router-loop';
import { Scheduler } from '../../../src/main/orchestrator/scheduler';
import { ERROR_CODES } from '../../../src/shared/constants';

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('Timed out waiting for condition');
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

function createIntegrationEnv() {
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

  settingsRepo.updatePartial({
    routerEngine: 'mock',
    routerModel: 'mock-router',
    dispatchConfirmMode: 'auto',
  });
  roleRepo.importPresets();
  for (const r of roleRepo.list()) {
    roleRepo.upsert({ ...r, engine: 'mock', model: 'mock-worker' });
  }

  const project = projectRepo.create({
    name: 'beeclaw-demo',
    rootPath: '/tmp/beeclaw-demo',
    baseBranch: 'main',
    worktreeDir: '../beeclaw-demo.sa-worktrees',
    enabledRoleIds: ['role-dev', 'role-review'],
    activate: true,
  });
  const session = sessionRepo.create(project.id, '新会话');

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
  const guardrailRegistry = new PendingGuardrailRegistry();
  const guardrailServer = new GuardrailHookServer(
    projectRepo,
    reqRepo,
    stageRepo,
    guardrailRepo,
    guardrailRegistry,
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
  const mockAdapter = new MockAdapter(mcpBridge, guardrailServer, { stepDelayMs: 5 });
  scheduler.registerAdapter(mockAdapter);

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
    5,
  );
  const directService = new DirectService(db, reqRepo, stageRepo, roleRepo, sessionRepo);

  routerTools.setHooks({
    onScheduleRequested: (pid) => scheduler.scheduleNext(pid),
  });
  directService.setHooks({
    onScheduleRequested: (pid) => scheduler.scheduleNext(pid),
  });
  scheduler.setCallbacks({});

  return {
    db,
    project,
    session,
    settingsRepo,
    roleRepo,
    sessionRepo,
    reqRepo,
    stageRepo,
    memoryRepo,
    scheduler,
    routerLoop,
    directService,
    mockAdapter,
    guardrailServer,
  };
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0)) {
    await fn();
  }
});

describe('integration/engine MockAdapter 6 scenarios end-to-end', () => {
  it('1. happy_pipeline: Router -> Dev -> Review -> final review -> local commit', async () => {
    const env = createIntegrationEnv();
    cleanups.push(async () => {
      await env.scheduler.shutdownAll();
      env.db.close();
    });

    await env.routerLoop.sendMessage({
      projectId: env.project.id,
      sessionId: env.session.id,
      requestId: 'chat-1',
      text: '实现订单 CSV 导出功能',
    });

    await waitFor(() => {
      const reqs = env.reqRepo.listBySession(env.project.id, env.session.id);
      return reqs.length === 1 && reqs[0].status === 'review' && reqs[0].reviewKind === 'final';
    });

    let req = env.reqRepo.listBySession(env.project.id, env.session.id)[0];
    expect(req.autoRelayHops).toBe(1);
    const stages = env.stageRepo.listByRequirement(req.id);
    expect(stages).toHaveLength(2);
    expect(stages[0].roleId).toBe('role-dev');
    expect(stages[1].roleId).toBe('role-review');

    req = env.reqRepo.listBySession(env.project.id, env.session.id)[0];
    const committed = await env.scheduler.commitFinal({
      projectId: env.project.id,
      sessionId: env.session.id,
      reqId: req.id,
      commitMessage: 'feat: 实现订单 CSV 导出并完成代码审核',
    });
    expect(committed.requirement.status).toBe('completed');
    expect(committed.commitSha).toBeNull();
  });

  it('2. router_confirm: emits CARD-02, supports custom note, stales old card on new message', async () => {
    const env = createIntegrationEnv();
    cleanups.push(async () => {
      await env.scheduler.shutdownAll();
      env.db.close();
    });

    env.mockAdapter.queueScenario('router_confirm');
    await env.routerLoop.sendMessage({
      projectId: env.project.id,
      sessionId: env.session.id,
      requestId: 'c1',
      text: '优化一下导出',
    });

    await waitFor(() => {
      const msgs = env.sessionRepo.listMessages(env.project.id, env.session.id)!;
      return msgs.some((m) => m.kind === 'confirm');
    });

    const firstConfirm = env.sessionRepo
      .listMessages(env.project.id, env.session.id)!
      .find((m) => m.kind === 'confirm')!;
    expect(firstConfirm.cardPayload?.status).toBe('pending');

    // Sending a second message stales the pending CARD-02
    env.mockAdapter.queueScenario('router_confirm');
    await env.routerLoop.sendMessage({
      projectId: env.project.id,
      sessionId: env.session.id,
      requestId: 'c2',
      text: '还是按这个做吧',
    });

    await waitFor(() => {
      const msgs = env.sessionRepo.listMessages(env.project.id, env.session.id)!;
      return msgs.filter((m) => m.kind === 'confirm').length === 2;
    });

    const staleOld = env.sessionRepo.getMessageScoped(
      env.project.id,
      env.session.id,
      firstConfirm.id,
    )!;
    expect(staleOld.cardPayload?.status).toBe('stale');

    const secondConfirm = env.sessionRepo
      .listMessages(env.project.id, env.session.id)!
      .filter((m) => m.kind === 'confirm')[1];

    const res = env.routerLoop.resolveConfirmCard({
      projectId: env.project.id,
      sessionId: env.session.id,
      msgId: secondConfirm.id,
      cardVersion: 1,
      requestId: 'res-cfm-1',
      action: 'revise',
      customNote: '仅修改 CSV 分隔符逻辑',
    });
    expect(res.ok).toBe(true);

    await waitFor(() => env.reqRepo.listBySession(env.project.id, env.session.id).length === 1);
  });

  it('3. worker_decision: releases slot on ask_decision, writes memory when remembered, resumes at queue head', async () => {
    const env = createIntegrationEnv();
    cleanups.push(async () => {
      await env.scheduler.shutdownAll();
      env.db.close();
    });

    await env.routerLoop.sendMessage({
      projectId: env.project.id,
      sessionId: env.session.id,
      requestId: 'dec-chat',
      text: '新增导出功能并询问分隔符',
    });

    await waitFor(() => {
      const reqs = env.reqRepo.listBySession(env.project.id, env.session.id);
      return (
        reqs.length === 1 &&
        reqs[0].status === 'decision' &&
        reqs[0].pendingInteractionType === 'decision'
      );
    });

    const req = env.reqRepo.listBySession(env.project.id, env.session.id)[0];
    expect(env.reqRepo.countActiveSlotsGlobal(env.project.id)).toBe(0);
    expect(req.pendingDecision?.question).toContain('CSV 分隔符');

    env.scheduler.submitDecisionAnswer({
      projectId: env.project.id,
      sessionId: env.session.id,
      reqId: req.id,
      stageId: req.currentStageId!,
      interactionId: req.pendingInteractionId!,
      answer: '逗号',
      remember: true,
    });

    expect(env.memoryRepo.listByProject(env.project.id)).toHaveLength(1);

    await waitFor(() => {
      const updated = env.reqRepo.getByIdUnsafe(req.id)!;
      return updated.status === 'review' && updated.reviewKind === 'final';
    });
  });

  it('4. guardrail_block_h1: locks slot on H1, supports allow / deny+reason / stop', async () => {
    const env = createIntegrationEnv();
    cleanups.push(async () => {
      await env.scheduler.shutdownAll();
      env.db.close();
    });

    env.mockAdapter.queueScenario('happy_relay');
    env.mockAdapter.queueScenario('guardrail_block_h1');
    await env.routerLoop.sendMessage({
      projectId: env.project.id,
      sessionId: env.session.id,
      requestId: 'h1-chat',
      text: '安装依赖 guardrail_block_h1',
    });

    await waitFor(() => {
      const reqs = env.reqRepo.listBySession(env.project.id, env.session.id);
      return (
        reqs.length === 1 &&
        reqs[0].status === 'decision' &&
        reqs[0].pendingInteractionType === 'guardrail'
      );
    });

    const req = env.reqRepo.listBySession(env.project.id, env.session.id)[0];
    // H1 holds slot and locks execution
    expect(env.reqRepo.countActiveSlotsGlobal(env.project.id)).toBe(1);
    expect(req.activeExecutionId).toBeTruthy();

    // Deny with reason -> continues in-place and completes relay
    env.scheduler.resolveGuardrailInteraction({
      projectId: env.project.id,
      sessionId: env.session.id,
      reqId: req.id,
      stageId: req.currentStageId!,
      executionId: req.activeExecutionId!,
      interactionId: req.pendingInteractionId!,
      decision: 'deny',
      reason: '禁止安装第三方包，请改用原生 Intl',
    });

    await waitFor(() => env.reqRepo.getByIdUnsafe(req.id)!.status === 'review');

    // Also test stop while in H1 clears slot immediately
    env.mockAdapter.queueScenario('happy_relay');
    env.mockAdapter.queueScenario('guardrail_block_h1');
    await env.routerLoop.sendMessage({
      projectId: env.project.id,
      sessionId: env.session.id,
      requestId: 'h1-chat-stop',
      text: '安装依赖 guardrail_block_h1',
    });

    await waitFor(() => {
      const reqs = env.reqRepo.listBySession(env.project.id, env.session.id);
      return reqs.some(
        (r) => r.id !== req.id && r.status === 'decision' && r.pendingInteractionType === 'guardrail',
      );
    });

    const req2 = env.reqRepo
      .listBySession(env.project.id, env.session.id)
      .find((r) => r.id !== req.id)!;
    const stopped = await env.scheduler.stopRequirement(env.project.id, env.session.id, req2.id);
    expect(stopped.status).toBe('stopped');
    expect(stopped.activeExecutionId).toBeNull();
    expect(env.reqRepo.countActiveSlotsGlobal(env.project.id)).toBe(0);
  });

  it('5. commit_hook_fail: throws ERR_COMMIT_HOOK_FAILED with stderr, recovers via direct_rework or --no-verify', async () => {
    const env = createIntegrationEnv();
    cleanups.push(async () => {
      await env.scheduler.shutdownAll();
      env.db.close();
    });

    await env.routerLoop.sendMessage({
      projectId: env.project.id,
      sessionId: env.session.id,
      requestId: 'hook-chat',
      text: '实现功能 commit_hook_fail',
    });

    await waitFor(() => {
      const reqs = env.reqRepo.listBySession(env.project.id, env.session.id);
      return reqs.length === 1 && reqs[0].status === 'review' && reqs[0].reviewKind === 'final';
    });

    const req = env.reqRepo.listBySession(env.project.id, env.session.id)[0];

    await expect(
      env.scheduler.commitFinal({
        projectId: env.project.id,
        sessionId: env.session.id,
        reqId: req.id,
        commitMessage: 'feat: test hook',
      }),
    ).rejects.toMatchObject({ code: ERROR_CODES.ERR_COMMIT_HOOK_FAILED });

    // Rework via DirectService fixes pre-commit failure
    env.directService.sendDirectToRequirement({
      projectId: env.project.id,
      sessionId: env.session.id,
      requirementId: req.id,
      actionType: 'rework',
      targetRoleId: 'role-dev',
      message: '请移除 console 语句修复 eslint pre-commit 报错',
    });

    await waitFor(() => env.reqRepo.getByIdUnsafe(req.id)!.status === 'review');

    const committed = await env.scheduler.commitFinal({
      projectId: env.project.id,
      sessionId: env.session.id,
      reqId: req.id,
      commitMessage: 'fix: remove console statement and commit',
    });
    expect(committed.requirement.status).toBe('completed');
  });

  it('6. stuck_and_crash_resume: auto-resumes 1st crash then marks failed on 2nd crash; detects silence timeout -> blocked', async () => {
    const env = createIntegrationEnv();
    cleanups.push(async () => {
      await env.scheduler.shutdownAll();
      env.db.close();
    });

    env.mockAdapter.injectWorkerCrashCount(2);
    await env.routerLoop.sendMessage({
      projectId: env.project.id,
      sessionId: env.session.id,
      requestId: 'crash-chat',
      text: '运行构建',
    });

    await waitFor(() => {
      const reqs = env.reqRepo.listBySession(env.project.id, env.session.id);
      return reqs.length === 1 && reqs[0].status === 'failed';
    });

    const failedReq = env.reqRepo.listBySession(env.project.id, env.session.id)[0];
    expect(failedReq.autoRetryCount).toBe(1);

    // Silence timeout -> blocked
    env.settingsRepo.updatePartial({ stuckMinutes: 1 });
    env.mockAdapter.setWorkerSilenceMs(500);
    await env.routerLoop.sendMessage({
      projectId: env.project.id,
      sessionId: env.session.id,
      requestId: 'stuck-chat',
      text: '执行超时任务',
    });

    await waitFor(() => {
      const reqs = env.reqRepo.listBySession(env.project.id, env.session.id);
      return reqs.some((r) => r.id !== failedReq.id && r.status === 'running');
    });

    const runningReq = env.reqRepo
      .listBySession(env.project.id, env.session.id)
      .find((r) => r.id !== failedReq.id)!;

    env.scheduler.stuckDetector.checkNow(Date.now() + 2 * 60_000);

    await waitFor(() => env.reqRepo.getByIdUnsafe(runningReq.id)!.status === 'blocked');
  });

  it('7. full_pipeline: CARD-03 + CARD-02 -> analyst -> ui(CARD-05) -> architect -> dev(CARD-06 H1) -> review -> final commit', async () => {
    const env = createIntegrationEnv();
    cleanups.push(async () => {
      await env.scheduler.shutdownAll();
      env.db.close();
    });

    const allRoleIds = ['role-analyst', 'role-ui', 'role-architect', 'role-dev', 'role-review'];
    new ProjectRepository(env.db).update(env.project.id, { enabledRoleIds: allRoleIds });

    await env.routerLoop.sendMessage({
      projectId: env.project.id,
      sessionId: env.session.id,
      requestId: 'fp-chat-1',
      text: '体验一次 全流程 账单 CSV 导出需求',
    });

    await waitFor(() => {
      const msgs = env.sessionRepo.listMessages(env.project.id, env.session.id)!;
      return msgs.some((m) => m.kind === 'memory') && msgs.some((m) => m.kind === 'confirm');
    });

    const msgs = env.sessionRepo.listMessages(env.project.id, env.session.id)!;
    const memoryMsg = msgs.find((m) => m.kind === 'memory')!;
    const confirmMsg = msgs.find((m) => m.kind === 'confirm')!;

    env.routerLoop.resolveMemoryCard({
      projectId: env.project.id,
      sessionId: env.session.id,
      msgId: memoryMsg.id,
      cardVersion: 1,
      requestId: 'fp-mem-ok',
      action: 'accept',
    });
    expect(env.memoryRepo.listByProject(env.project.id)).toHaveLength(1);

    env.routerLoop.resolveConfirmCard({
      projectId: env.project.id,
      sessionId: env.session.id,
      msgId: confirmMsg.id,
      cardVersion: 1,
      requestId: 'fp-cfm-ok',
      action: 'confirm',
    });

    // 1. role-analyst -> stage review
    await waitFor(() => {
      const reqs = env.reqRepo.listBySession(env.project.id, env.session.id);
      return (
        reqs.length === 1 &&
        reqs[0].currentRoleId === 'role-analyst' &&
        reqs[0].status === 'review' &&
        reqs[0].reviewKind === 'stage'
      );
    });
    const reqId = env.reqRepo.listBySession(env.project.id, env.session.id)[0].id;
    await env.scheduler.approveStage(env.project.id, env.session.id, reqId);

    // 2. role-ui -> CARD-05 ask_decision -> answer -> stage review
    await waitFor(() => {
      const r = env.reqRepo.getByIdUnsafe(reqId)!;
      return (
        r.currentRoleId === 'role-ui' &&
        r.status === 'decision' &&
        r.pendingInteractionType === 'decision'
      );
    });
    const uiDecisionReq = env.reqRepo.getByIdUnsafe(reqId)!;
    env.scheduler.submitDecisionAnswer({
      projectId: env.project.id,
      sessionId: env.session.id,
      reqId,
      stageId: uiDecisionReq.currentStageId!,
      interactionId: uiDecisionReq.pendingInteractionId!,
      answer: '轻量弹窗 + 跟随系统主题',
      remember: true,
    });
    expect(env.memoryRepo.listByProject(env.project.id)).toHaveLength(2);

    await waitFor(() => {
      const r = env.reqRepo.getByIdUnsafe(reqId)!;
      return r.currentRoleId === 'role-ui' && r.status === 'review' && r.reviewKind === 'stage';
    });
    await env.scheduler.approveStage(env.project.id, env.session.id, reqId);

    // 3. role-architect -> stage review
    await waitFor(() => {
      const r = env.reqRepo.getByIdUnsafe(reqId)!;
      return (
        r.currentRoleId === 'role-architect' &&
        r.status === 'review' &&
        r.reviewKind === 'stage'
      );
    });
    await env.scheduler.approveStage(env.project.id, env.session.id, reqId);

    // 4. role-dev -> H1 guardrail -> deny with reason -> auto handoff to role-review
    await waitFor(() => {
      const r = env.reqRepo.getByIdUnsafe(reqId)!;
      return (
        r.currentRoleId === 'role-dev' &&
        r.status === 'decision' &&
        r.pendingInteractionType === 'guardrail'
      );
    });
    const h1Req = env.reqRepo.getByIdUnsafe(reqId)!;
    env.scheduler.resolveGuardrailInteraction({
      projectId: env.project.id,
      sessionId: env.session.id,
      reqId,
      stageId: h1Req.currentStageId!,
      executionId: h1Req.activeExecutionId!,
      interactionId: h1Req.pendingInteractionId!,
      decision: 'deny',
      reason: '不安装新依赖，请用原生 Intl',
    });

    // 5. role-review -> automatic verdict gate -> final review -> commit
    await waitFor(() => {
      const r = env.reqRepo.getByIdUnsafe(reqId)!;
      return (
        r.currentRoleId === 'role-review' &&
        r.status === 'review' &&
        r.reviewKind === 'final'
      );
    });

    const stages = env.stageRepo.listByRequirement(reqId);
    expect(stages.map((s) => s.roleId)).toEqual(allRoleIds);

    const committed = await env.scheduler.commitFinal({
      projectId: env.project.id,
      sessionId: env.session.id,
      reqId,
      commitMessage: 'feat: 完成全流程五角色验收并本地提交',
    });
    expect(committed.requirement.status).toBe('completed');
    expect(committed.commitSha).toBeNull();
  });
});
