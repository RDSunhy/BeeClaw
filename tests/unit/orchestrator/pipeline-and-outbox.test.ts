import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
import type { AgentAdapter, AgentTurnHandle } from '../../../src/main/engine/agent-adapter';
import { DiffService } from '../../../src/main/git/diff-service';
import { GitService } from '../../../src/main/git/git-service';
import { WorktreeManager } from '../../../src/main/git/worktree-manager';
import { GuardrailHookServer } from '../../../src/main/guardrail/guardrail-hook-server';
import { PendingGuardrailRegistry } from '../../../src/main/guardrail/mock-guardrail-handle';
import { LocalHttpMcpBridge } from '../../../src/main/mcp/local-http-mcp-bridge';
import { RouterToolsService } from '../../../src/main/mcp/router-tools';
import { WorkerToolsService } from '../../../src/main/mcp/worker-tools';
import { RouterLoop } from '../../../src/main/orchestrator/router-loop';
import { Scheduler } from '../../../src/main/orchestrator/scheduler';
import { StageDocumentStore } from '../../../src/main/orchestrator/stage-document-store';
import { DEFAULT_WORKER_COMMON_PROMPT, ERROR_CODES } from '../../../src/shared/constants';
import type {
  ConfirmCardPayload,
  RequirementCardDto,
  TokenUsageSnapshot,
} from '../../../src/shared/domain';

interface RecordedTurnCall {
  mode: 'router' | 'worker';
  reqId: number;
  stageId?: string;
  roleId?: string;
  executionId?: string;
  workingDirectory: string;
  ephemeral?: boolean;
  resumeThreadId?: string;
  images?: string[];
  text: string;
  writableRoots?: string[];
}

class ControllableAdapter implements AgentAdapter {
  readonly id = 'mock' as const;
  readonly calls: RecordedTurnCall[] = [];
  private readonly resolvers = new Map<string, (opts?: { aborted?: boolean; threadId?: string; finalResponse?: string; usage?: TokenUsageSnapshot | null }) => void>();
  private turnSeq = 0;
  routerBehavior: 'normal' | 'hang' = 'normal';

  async detectAvailability() {
    return {
      available: true,
      loggedIn: true,
      version: 'mock-1.0',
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
    this.turnSeq += 1;
    const key = config.meta?.executionId || `router-${this.turnSeq}`;
    const call: RecordedTurnCall = {
      mode: config.mode,
      reqId: config.meta?.requirementId ?? 0,
      stageId: config.meta?.stageId,
      roleId: config.meta?.roleId,
      executionId: config.meta?.executionId,
      workingDirectory: config.workingDirectory,
      ephemeral: config.ephemeral,
      resumeThreadId: input.resumeThreadId,
      images: input.images,
      text: input.text,
      writableRoots: config.writableRoots,
    };
    this.calls.push(call);

    if (config.mode === 'router' && this.routerBehavior === 'normal') {
      return {
        abort: async () => undefined,
        completion: Promise.resolve({
          threadId: null,
          finalResponse: 'ok',
          usage: null,
        }),
      };
    }

    let settled = false;
    const completion = new Promise<Awaited<AgentTurnHandle['completion']>>((resolve) => {
      this.resolvers.set(key, (opts) => {
        if (settled) return;
        settled = true;
        if (opts?.usage) {
          onEvent({ type: 'usage.reported', usage: opts.usage });
        }
        resolve({
          threadId: opts?.threadId ?? input.resumeThreadId ?? `th-${this.turnSeq}`,
          finalResponse: opts?.aborted ? '' : (opts?.finalResponse ?? 'done'),
          usage: opts?.usage ?? null,
          aborted: opts?.aborted,
        });
      });
    });

    const threadIdToEmit = input.resumeThreadId ?? `th-${this.turnSeq}`;
    if (config.mode === 'worker') {
      onEvent({ type: 'thread.started', threadId: threadIdToEmit });
    }

    return {
      abort: async () => {
        this.resolvers.get(key)?.({ aborted: true });
      },
      completion,
    };
  }

  hasResolver(executionId: string): boolean {
    return this.resolvers.has(executionId);
  }

  resolveExecution(
    executionId: string,
    opts?: { aborted?: boolean; threadId?: string; finalResponse?: string; usage?: TokenUsageSnapshot | null },
  ): void {
    const fn = this.resolvers.get(executionId);
    if (!fn) {
      throw new Error(`No active execution resolver for ${executionId}`);
    }
    fn(opts);
  }
}

function createTempGitRepo(baseDir: string): string {
  const repoDir = path.join(baseDir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'BeeClaw Test'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'test@beeclaw.local'], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# BeeClaw Repo\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'chore: init'], { cwd: repoDir });
  return fs.realpathSync(repoDir);
}

function makeEnv(options?: { withGitRepo?: boolean; routerTimeoutMs?: number }) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'beeclaw-pipe-test-'));
  const userDataDir = path.join(tmpRoot, 'userdata');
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
    roleRepo.upsert({
      id: role.id,
      name: role.name,
      enabled: true,
      nicknames: role.nicknames,
      description: role.description,
      engine: 'mock',
      model: 'mock-worker',
      reasoningEffort: role.reasoningEffort,
      accessMode: role.accessMode,
      concurrencyLimit: role.concurrencyLimit,
      flowMode: role.flowMode,
      guideMarkdown: role.guideMarkdown,
      routable: role.routable,
      scopeSummary: role.scopeSummary,
      notScopeSummary: role.notScopeSummary,
      sortOrder: role.sortOrder,
    });
  }
  settingsRepo.updatePartial({
    routerEngine: 'mock',
    routerModel: 'mock-router',
    dispatchConfirmMode: 'auto',
  });

  const repoPath = options?.withGitRepo ? createTempGitRepo(tmpRoot) : path.join(tmpRoot, 'repo-plain');
  if (!options?.withGitRepo) {
    fs.mkdirSync(repoPath, { recursive: true });
  }
  const project = projectRepo.create({
    name: 'pipe-proj',
    rootPath: repoPath,
    baseBranch: 'main',
    defaultWorkspaceMode: 'worktree',
    worktreeDir: path.join(tmpRoot, 'worktrees'),
    enabledRoleIds: ['role-analyst', 'role-architect', 'role-dev', 'role-review'],
    activate: true,
  });
  const session = sessionRepo.create(project.id, 'pipe-sess');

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
  const stageDocStore = new StageDocumentStore(path.join(userDataDir, 'artifacts'));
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
      stageDocStore,
      userDataDir,
    },
  );
  routerTools.setOutboxRepository(scheduler.outboxRepo);
  const adapter = new ControllableAdapter();
  scheduler.registerAdapter(adapter);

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
    10,
    path.join(userDataDir, 'router-ws'),
    options?.routerTimeoutMs ?? 5000,
  );
  routerLoop.setCodeMapService(scheduler.codeMapService);

  return {
    tmpRoot,
    db,
    project,
    session,
    projectRepo,
    roleRepo,
    sessionRepo,
    reqRepo,
    stageRepo,
    memoryRepo,
    routerTools,
    workerTools,
    guardrailServer,
    scheduler,
    routerLoop,
    adapter,
    gitService,
    diffService,
    cleanup: async () => {
      await routerLoop.shutdownAll();
      await scheduler.shutdownAll();
      db.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    },
  };
}

async function flushMicrotasks(): Promise<void> {
  await new Promise((r) => setTimeout(r, 40));
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('Timed out waiting for condition');
}

async function waitForActiveTurn(
  env: ReturnType<typeof makeEnv>,
  reqId: number,
  expectedRoleId?: string,
): Promise<RequirementCardDto> {
  let latest: RequirementCardDto | null = null;
  await waitFor(() => {
    const curr = env.reqRepo.getByIdUnsafe(reqId);
    if (!curr || curr.status !== 'running' || !curr.activeExecutionId) return false;
    if (expectedRoleId && curr.currentRoleId !== expectedRoleId) return false;
    if (!env.adapter.hasResolver(curr.activeExecutionId)) return false;
    latest = curr;
    return true;
  });
  return latest!;
}

describe('orchestrator PipelineEngine, TurnIntentBuffer, StageOutbox, Shift & Stateless Router regressions', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    for (const fn of cleanups.splice(0)) {
      await fn();
    }
  });

  it('runs standard_dev deterministically (lazy worktree only at dev, auto review->dev rework loop, zero false read-only diff alerts)', async () => {
    const env = makeEnv({ withGitRepo: true });
    cleanups.push(env.cleanup);

    const created = env.routerTools.createRequirement(env.session.id, {
      requestId: 'std-1',
      title: '订单导出',
      targetRoleId: 'role-analyst',
      templateId: 'standard_dev',
      prompt: '实现账单 CSV 导出并审阅',
    });

    // Stage 0: role-analyst (read-only) -> NO worktree created!
    env.scheduler.scheduleNext(env.project.id);
    let req = await waitForActiveTurn(env, created.requirementId, 'role-analyst');
    expect(req.currentRoleId).toBe('role-analyst');
    expect(req.worktreePath).toBeNull();
    expect(req.status).toBe('running');

    const analystExec = req.activeExecutionId!;
    env.workerTools.reportStage(req.currentStageId!, {
      turnId: analystExec,
      summary: '需求分析完成',
      notes: '# 需求分析\n列出验收边界。',
    });
    // Still running until process exits (TurnIntentBuffer lock!)
    expect(env.reqRepo.getByIdUnsafe(req.id)!.activeExecutionId).toBe(analystExec);
    env.adapter.resolveExecution(analystExec);
    await waitFor(() => env.reqRepo.getByIdUnsafe(req.id)?.status === 'review');

    req = env.reqRepo.getByIdUnsafe(req.id)!;
    expect(req.status).toBe('review');
    expect(req.reviewKind).toBe('stage');
    expect(req.nextOwner).toBe('user');

    // Approve analyst -> deterministic role-architect (still no worktree!)
    await env.scheduler.approveStage(env.project.id, env.session.id, req.id);
    req = await waitForActiveTurn(env, req.id, 'role-architect');
    expect(req.currentRoleId).toBe('role-architect');
    expect(req.worktreePath).toBeNull();

    const archExec = req.activeExecutionId!;
    env.workerTools.reportStage(req.currentStageId!, {
      turnId: archExec,
      summary: '架构方案完成',
      notes: '新增 src/export.ts',
    });
    env.adapter.resolveExecution(archExec);
    await waitFor(() => env.reqRepo.getByIdUnsafe(req.id)?.status === 'review');

    // Approve architect -> deterministic role-dev -> LAZY worktree created!
    await env.scheduler.approveStage(env.project.id, env.session.id, req.id);
    req = await waitForActiveTurn(env, req.id, 'role-dev');
    expect(req.currentRoleId).toBe('role-dev');
    expect(req.worktreePath).toBeTruthy();
    expect(fs.existsSync(req.worktreePath!)).toBe(true);

    // role-dev writes an untracked file -> git add -N . & auto-advance to role-review
    const devExec1 = req.activeExecutionId!;
    fs.writeFileSync(path.join(req.worktreePath!, 'src-export.ts'), 'export const x = 1;\n', 'utf8');
    env.workerTools.reportStage(req.currentStageId!, {
      turnId: devExec1,
      summary: '初版开发完成',
      filesTouched: ['src-export.ts'],
      testsPassed: true,
    });
    env.adapter.resolveExecution(devExec1);
    req = await waitForActiveTurn(env, req.id, 'role-review');
    expect(req.currentRoleId).toBe('role-review');
    expect(req.status).toBe('running');
    // Untracked file was intent-to-added so `git diff` sees it
    const trackedInDiff = await env.gitService.getDiffNameOnly(req.worktreePath!, req.baseCommitSha!);
    expect(trackedInDiff).toContain('src-export.ts');

    // role-review rejects with changes_requested -> automatically routes back to role-dev!
    const revExec1 = req.activeExecutionId!;
    env.workerTools.reportStage(req.currentStageId!, {
      turnId: revExec1,
      summary: '发现空值边界问题',
      verdict: 'changes_requested',
      findings: [
        {
          severity: 'major',
          file: 'src-export.ts',
          line: 1,
          message: '缺少空值防御',
          suggestion: '补充 null 检查',
        },
      ],
    });
    env.adapter.resolveExecution(revExec1);
    req = await waitForActiveTurn(env, req.id, 'role-dev');
    // CRITICAL: Dev's dirty file in worktree MUST NOT trigger readonly-role-write violation on role-review!
    expect(req.diffViolations).toEqual([]);
    expect(req.reworkRound).toBe(1);
    expect(req.currentRoleId).toBe('role-dev');
    expect(req.status).toBe('running');
    const devReworkPrompt = env.adapter.calls[env.adapter.calls.length - 1].text;
    expect(devReworkPrompt).toContain('缺少空值防御');

    // role-dev fixes and reports -> back to role-review -> verdict: 'pass' -> final review
    const devExec2 = req.activeExecutionId!;
    fs.writeFileSync(path.join(req.worktreePath!, 'src-export.ts'), 'export const x = 2;\n', 'utf8');
    env.workerTools.reportStage(req.currentStageId!, {
      turnId: devExec2,
      summary: '已修复空值边界',
      testsPassed: true,
    });
    env.adapter.resolveExecution(devExec2);
    req = await waitForActiveTurn(env, req.id, 'role-review');
    expect(req.currentRoleId).toBe('role-review');
    const revExec2 = req.activeExecutionId!;
    env.workerTools.reportStage(req.currentStageId!, {
      turnId: revExec2,
      summary: '复审通过',
      verdict: 'pass',
      testsPassed: true,
    });
    env.adapter.resolveExecution(revExec2);
    await waitFor(() => env.reqRepo.getByIdUnsafe(req.id)?.status === 'review');

    req = env.reqRepo.getByIdUnsafe(req.id)!;
    expect(req.status).toBe('review');
    expect(req.reviewKind).toBe('final');
    expect(req.nextOwner).toBe('user');
    expect(req.diffViolations).toEqual([]);
  });

  it('handles verdict maxRounds -> blocked, design_revision_needed -> decision routing, and analysis_only archive without commit', async () => {
    const env = makeEnv();
    cleanups.push(env.cleanup);

    // 1. analysis_only archive without commit + worklog entry
    const analysis = env.routerTools.createRequirement(env.session.id, {
      requestId: 'ana-1',
      title: '排查导出性能瓶颈',
      targetRoleId: 'role-analyst',
      templateId: 'analysis_only',
      prompt: '调研性能问题',
    });
    env.scheduler.scheduleNext(env.project.id);
    await flushMicrotasks();
    let reqA = env.reqRepo.getByIdUnsafe(analysis.requirementId)!;
    env.workerTools.reportStage(reqA.currentStageId!, {
      turnId: reqA.activeExecutionId!,
      summary: '定位到全表扫导致卡顿',
    });
    env.adapter.resolveExecution(reqA.activeExecutionId!);
    await flushMicrotasks();
    reqA = env.reqRepo.getByIdUnsafe(reqA.id)!;
    expect(reqA.status).toBe('review');
    expect(reqA.reviewKind).toBe('final');
    expect(reqA.pipeline?.requiresCommit).toBe(false);

    const archived = await env.scheduler.archiveFinal({
      projectId: env.project.id,
      sessionId: env.session.id,
      reqId: reqA.id,
    });
    expect(archived.requirement.status).toBe('completed');
    expect(archived.requirement.nextOwner).toBe('none');
    expect(archived.commitSha).toBeNull();
    expect(env.scheduler.worklogRepo.listRecentByProject(env.project.id, 5)).toHaveLength(1);

    // 2. maxRounds exceeded -> blocked, and design_revision_needed -> decision -> role-architect
    const quick = env.routerTools.createRequirement(env.session.id, {
      requestId: 'qk-1',
      title: '架构退回测试',
      targetRoleId: 'role-dev',
      templateId: 'standard_dev',
      prompt: '实现并触发方案修订',
    });
    // Jump requirement straight to review stage in standard_dev at reworkRound = 3 to test maxRounds block
    env.reqRepo.updateFields(quick.requirementId, { status: 'review', reviewKind: 'stage' });
    await env.scheduler.approveStage(env.project.id, env.session.id, quick.requirementId);
    await flushMicrotasks();
    // Skip ahead to role-dev & role-review
    let qReq = env.reqRepo.getByIdUnsafe(quick.requirementId)!;
    env.workerTools.reportStage(qReq.currentStageId!, {
      turnId: qReq.activeExecutionId!,
      summary: 'arch ok',
    });
    env.adapter.resolveExecution(qReq.activeExecutionId!);
    await flushMicrotasks();
    await env.scheduler.approveStage(env.project.id, env.session.id, qReq.id);
    await flushMicrotasks();

    qReq = env.reqRepo.getByIdUnsafe(qReq.id)!;
    env.workerTools.reportStage(qReq.currentStageId!, {
      turnId: qReq.activeExecutionId!,
      summary: 'dev ok',
    });
    env.adapter.resolveExecution(qReq.activeExecutionId!);
    await flushMicrotasks();

    // role-review calls design_revision_needed -> decision card asking user
    qReq = env.reqRepo.getByIdUnsafe(qReq.id)!;
    expect(qReq.currentRoleId).toBe('role-review');
    env.workerTools.reportStage(qReq.currentStageId!, {
      turnId: qReq.activeExecutionId!,
      summary: '需要修改架构方案',
      verdict: 'design_revision_needed',
      findings: [{ severity: 'critical', message: '接口结构不兼容' }],
    });
    env.adapter.resolveExecution(qReq.activeExecutionId!);
    await flushMicrotasks();

    qReq = env.reqRepo.getByIdUnsafe(qReq.id)!;
    expect(qReq.status).toBe('decision');
    expect(qReq.pendingInteractionType).toBe('decision');
    env.scheduler.submitDecisionAnswer({
      projectId: env.project.id,
      sessionId: env.session.id,
      reqId: qReq.id,
      stageId: qReq.currentStageId!,
      interactionId: qReq.pendingInteractionId!,
      answer: '回退技术架构师重出修改方案',
      remember: false,
    });
    await flushMicrotasks();

    qReq = env.reqRepo.getByIdUnsafe(qReq.id)!;
    expect(qReq.currentRoleId).toBe('role-architect');
    expect(qReq.status).toBe('running');

    // Now test maxRounds exceeded directly
    env.reqRepo.updateFields(qReq.id, { reworkRound: 3 });
    env.workerTools.reportStage(qReq.currentStageId!, {
      turnId: qReq.activeExecutionId!,
      summary: 're-arch',
    });
    env.adapter.resolveExecution(qReq.activeExecutionId!);
    await flushMicrotasks();
    await env.scheduler.approveStage(env.project.id, env.session.id, qReq.id);
    await flushMicrotasks();
    qReq = env.reqRepo.getByIdUnsafe(qReq.id)!;
    env.workerTools.reportStage(qReq.currentStageId!, {
      turnId: qReq.activeExecutionId!,
      summary: 'dev2',
    });
    env.adapter.resolveExecution(qReq.activeExecutionId!);
    await flushMicrotasks();
    qReq = env.reqRepo.getByIdUnsafe(qReq.id)!;
    env.workerTools.reportStage(qReq.currentStageId!, {
      turnId: qReq.activeExecutionId!,
      summary: 'still failing after 3 rounds',
      verdict: 'changes_requested',
      findings: [{ severity: 'major', message: '仍未通过' }],
    });
    env.adapter.resolveExecution(qReq.activeExecutionId!);
    await flushMicrotasks();
    qReq = env.reqRepo.getByIdUnsafe(qReq.id)!;
    expect(qReq.status).toBe('blocked');
    expect(qReq.nextOwner).toBe('user');
  });

  it('enforces TurnIntentBuffer terminal lock, abort race safety, and request_write_access grantScope lifecycle', async () => {
    const env = makeEnv();
    cleanups.push(env.cleanup);

    // 1. Read-only role requesting repo path is synchronously rejected
    const roReq = env.routerTools.createRequirement(env.session.id, {
      requestId: 'ro-1',
      title: '只读目录申请拦截',
      targetRoleId: 'role-analyst',
      templateId: 'analysis_only',
      prompt: '检查文档',
    });
    env.scheduler.scheduleNext(env.project.id);
    await flushMicrotasks();
    let req1 = env.reqRepo.getByIdUnsafe(roReq.requirementId)!;
    const exec1 = req1.activeExecutionId!;

    expect(() =>
      env.workerTools.requestWriteAccess(req1.currentStageId!, {
        requestId: 'bad-repo-req',
        turnId: exec1,
        paths: [env.project.rootPath],
        reason: '想改代码',
        scope: 'stage',
      }),
    ).toThrowError(/只读角色/);

    // Request valid external cache path -> buffered without modifying DB until exit; post-intent hook call denied!
    const extDir = path.join(env.tmpRoot, 'external-cache');
    fs.mkdirSync(extDir, { recursive: true });
    const reqWriteRes = env.workerTools.requestWriteAccess(req1.currentStageId!, {
      requestId: 'ok-ext-req',
      turnId: exec1,
      paths: [extDir],
      reason: '需要写入缓存报告',
      scope: 'project',
    });
    expect(reqWriteRes.status).toBe('suspended_for_user_approval');
    expect(env.reqRepo.getByIdUnsafe(req1.id)!.status).toBe('running');
    expect(env.reqRepo.getByIdUnsafe(req1.id)!.activeExecutionId).toBe(exec1);

    const postIntentHook = await env.guardrailServer.evaluateAndMaybeSuspend({
      requirementId: req1.id,
      stageId: req1.currentStageId!,
      executionId: exec1,
      toolName: 'shell',
      command: 'echo after-intent',
    });
    expect(postIntentHook.decision).toBe('deny');

    // Worker process exits -> atomic settlement sets decision(guardrail) & clears activeExecutionId
    env.adapter.resolveExecution(exec1);
    await flushMicrotasks();
    req1 = env.reqRepo.getByIdUnsafe(req1.id)!;
    expect(req1.status).toBe('decision');
    expect(req1.pendingInteractionType).toBe('guardrail');
    expect(req1.activeExecutionId).toBeNull();
    expect(req1.pendingGuardrail?.executionId).toBe(exec1);
    expect(req1.pendingGuardrail?.accessRequest?.paths).toEqual([extDir]);

    // Grant for project -> project.writableRoots updated & stage resumes incrementally via outbox!
    env.scheduler.resolveGuardrailInteraction({
      projectId: env.project.id,
      sessionId: env.session.id,
      reqId: req1.id,
      stageId: req1.currentStageId!,
      executionId: exec1,
      interactionId: req1.pendingInteractionId!,
      decision: 'allow',
      grantScope: 'project',
    });
    await flushMicrotasks();
    expect(env.projectRepo.getById(env.project.id)!.writableRoots).toContain(extDir);
    const resumedReq = env.reqRepo.getByIdUnsafe(req1.id)!;
    expect(resumedReq.status).toBe('running');
    const lastCall = env.adapter.calls[env.adapter.calls.length - 1];
    expect(lastCall.writableRoots).toContain(extDir);
    expect(lastCall.text).toContain('[增量信箱]');
    expect(lastCall.text).toContain('write_access_reply'.length > 0 ? '已批准目录可写权限' : '');

    // 2. Abort race: stopRequirement after intent buffered but before process exits must NOT crash or revert to decision!
    const askRes = env.workerTools.askDecision(resumedReq.currentStageId!, {
      requestId: 'race-dec-1',
      turnId: resumedReq.activeExecutionId!,
      question: '继续吗？',
      options: [{ label: 'A' }, { label: 'B' }],
    });
    expect(askRes.status).toBe('suspended_for_user_input');
    const stopped = await env.scheduler.stopRequirement(env.project.id, env.session.id, resumedReq.id);
    expect(stopped.status).toBe('stopped');
    await flushMicrotasks();
    expect(env.reqRepo.getByIdUnsafe(resumedReq.id)!.status).toBe('stopped');
  });

  it('delivers incremental StageOutbox resume, triggers Shift on high context/checkpoint_diagnosis, and preserves CARD-02 attachments + stepToggles', async () => {
    const env = makeEnv();
    cleanups.push(env.cleanup);

    const imgPath = path.join(env.tmpRoot, 'mockup.png');
    const refFile = path.join(env.tmpRoot, 'spec.md');
    fs.writeFileSync(imgPath, 'fake-png', 'utf8');
    fs.writeFileSync(refFile, '# External Spec\nDetails here.', 'utf8');

    // Insert user message with image + file + long paste
    const userMsg = env.sessionRepo.insertMessage({
      sessionId: env.session.id,
      kind: 'user',
      contentText: '请参考附件实现表单',
      attachments: {
        images: [{ id: 'img1', name: 'mockup.png', localCachePath: imgPath, mimeType: 'image/png', sizeBytes: 8 }],
        files: [{ id: 'f1', name: 'spec.md', path: refFile, sizeBytes: 28 }],
        pastes: [{ id: 'p1', content: 'PASTED_STACK_TRACE_LINE_1\nPASTED_LINE_2', lineCount: 2 }],
      },
    });

    // Confirm card built from sourceMessageId with standard_dev steps
    const confirmInfo = env.routerTools.askUserConfirm(env.session.id, {
      requestId: 'cfm-attach-1',
      confirmType: 'intent',
      summary: '确认按标准流水线执行带附件任务',
      plannedRequirements: [
        {
          title: '带附件表单改造',
          templateId: 'standard_dev',
          initialBrief: '完成表单开发',
          acceptanceCriteria: ['还原截图交互'],
        },
      ],
    });
    const confirmMsg = env.sessionRepo.getMessageScoped(env.project.id, env.session.id, confirmInfo.cardMessageId)!;
    const payload = confirmMsg.cardPayload as unknown as ConfirmCardPayload;
    expect(payload.sourceMessageId).toBe(userMsg.id);
    const analystStep = payload.plannedRequirements[0].steps.find((s) => s.roleId === 'role-analyst')!;
    const archStep = payload.plannedRequirements[0].steps.find((s) => s.roleId === 'role-architect')!;

    // Confirm while skipping skippable analyst & architect steps -> jumps straight to role-dev with attachments preserved!
    env.routerLoop.resolveConfirmCard({
      projectId: env.project.id,
      sessionId: env.session.id,
      msgId: confirmMsg.id,
      cardVersion: 1,
      requestId: 'exec-cfm-1',
      action: 'confirm',
      stepToggles: {
        'plan-1': {
          [analystStep.nodeId]: false,
          [archStep.nodeId]: false,
        },
      },
    });
    await flushMicrotasks();

    const reqs = env.reqRepo.listBySession(env.project.id, env.session.id);
    expect(reqs).toHaveLength(1);
    let req = reqs[0];
    expect(req.currentRoleId).toBe('role-dev');
    expect(req.sourceMessageId).toBe(userMsg.id);
    expect(req.sourceUserText).toContain('PASTED_STACK_TRACE_LINE_1');

    // Turn 1: full brief + images + copied files in inputs dir
    const turn1 = env.adapter.calls[env.adapter.calls.length - 1];
    expect(turn1.resumeThreadId).toBeUndefined();
    expect(turn1.images).toEqual([imgPath]);
    expect(turn1.text).toContain('spec.md');
    expect(turn1.text).toContain(DEFAULT_WORKER_COMMON_PROMPT.slice(0, 20));
    const immutablePromptSummary = env.stageRepo.getById(req.currentStageId!)!.promptSummary;

    // Ask decision -> resolve -> Turn 2 resumes cleanly with compact [增量信箱] without repeating guide/common prompt!
    const exec1 = req.activeExecutionId!;
    env.workerTools.askDecision(req.currentStageId!, {
      requestId: 'dec-outbox-1',
      turnId: exec1,
      question: '需要校验邮箱吗？',
      options: [{ label: '需要' }, { label: '不需要' }],
    });
    env.adapter.resolveExecution(exec1, {
      usage: {
        inputTokens: 10_000,
        cachedInputTokens: 0,
        cacheWriteInputTokens: 0,
        outputTokens: 500,
        reasoningOutputTokens: 0,
        totalTokens: 10_500,
        contextWindow: 100_000,
        contextPercent: 10,
      },
    });
    await flushMicrotasks();

    req = env.reqRepo.getByIdUnsafe(req.id)!;
    env.scheduler.submitDecisionAnswer({
      projectId: env.project.id,
      sessionId: env.session.id,
      reqId: req.id,
      stageId: req.currentStageId!,
      interactionId: req.pendingInteractionId!,
      answer: '需要严格校验',
      remember: false,
    });
    await flushMicrotasks();

    const turn2 = env.adapter.calls[env.adapter.calls.length - 1];
    expect(turn2.resumeThreadId).toBeTruthy();
    expect(turn2.text).toContain('[增量信箱]');
    expect(turn2.text).toContain('需要严格校验');
    expect(turn2.text).not.toContain(DEFAULT_WORKER_COMMON_PROMPT);
    expect(env.stageRepo.getById(req.currentStageId!)!.promptSummary).toBe(immutablePromptSummary);

    // checkpoint_diagnosis triggers Shift -> fresh thread (resumeThreadId undefined) + handover facts + diagnosis!
    req = env.reqRepo.getByIdUnsafe(req.id)!;
    const exec2 = req.activeExecutionId!;
    env.workerTools.checkpointDiagnosis(req.currentStageId!, {
      requestId: 'diag-1',
      turnId: exec2,
      rootCause: '校验正则遗漏国际域名',
      targetFiles: ['src/validator.ts'],
      fixPlan: '改用 RFC 邮箱验证函数',
    });
    env.adapter.resolveExecution(exec2);
    await flushMicrotasks();

    const turn3 = env.adapter.calls[env.adapter.calls.length - 1];
    expect(turn3.resumeThreadId).toBeUndefined();
    expect(turn3.text).toContain('[上下文换班交接事实]');
    expect(turn3.text).toContain('校验正则遗漏国际域名');
  });

  it('enforces stateless Router ephemeral turns, 90s timeout card, /status fast-path, and reusable=false guard', async () => {
    const env = makeEnv({ routerTimeoutMs: 60 });
    cleanups.push(env.cleanup);

    // 1. /status runs deterministically without invoking adapter
    const statusRes = await env.routerLoop.sendMessage({
      projectId: env.project.id,
      sessionId: env.session.id,
      requestId: 'l0-status',
      text: '/status',
    });
    expect(statusRes.status).toBe('completed');
    expect(env.adapter.calls.filter((c) => c.mode === 'router')).toHaveLength(0);

    // 2. Normal turn uses ephemeral: true & no resumeThreadId
    await env.routerLoop.sendMessage({
      projectId: env.project.id,
      sessionId: env.session.id,
      requestId: 'stateless-1',
      text: '你好，帮我规划一下',
    });
    await flushMicrotasks();
    const routerCalls = env.adapter.calls.filter((c) => c.mode === 'router');
    expect(routerCalls).toHaveLength(1);
    expect(routerCalls[0].ephemeral).toBe(true);
    expect(routerCalls[0].resumeThreadId).toBeUndefined();

    // 3. Timed-out Router turn emits retryable ERR_ROUTER_TIMEOUT card
    env.adapter.routerBehavior = 'hang';
    await env.routerLoop.sendMessage({
      projectId: env.project.id,
      sessionId: env.session.id,
      requestId: 'timeout-1',
      text: '挂起测试',
    });
    await new Promise((r) => setTimeout(r, 130));
    const msgs = env.sessionRepo.listMessages(env.project.id, env.session.id) ?? [];
    const errCard = msgs.find((m) => m.kind === 'error');
    expect(errCard).toBeDefined();
    expect(errCard?.cardPayload?.errorCode).toBe(ERROR_CODES.ERR_ROUTER_TIMEOUT);
    expect(errCard?.cardPayload?.retryable).toBe(true);

    // 4. reusable=false gate rejects followup on completed requirement
    const doneReq = env.routerTools.createRequirement(env.session.id, {
      requestId: 'done-task-1',
      title: '已完成任务',
      targetRoleId: 'role-analyst',
      templateId: 'analysis_only',
      prompt: 'done',
    });
    env.reqRepo.updateFields(doneReq.requirementId, { status: 'completed', reviewKind: null });
    expect(() =>
      env.routerTools.sendToRequirement(env.session.id, {
        requestId: 'fu-done',
        requirementId: doneReq.requirementId,
        action: 'followup',
        message: '再改一下',
      }),
    ).toThrowError(/已完成或已停止/);
  });

  it('preserves stage_outbox entries on mid-turn abort, releases slots for offline request_write_access, and enforces maxAutoRelayHops', async () => {
    const env = makeEnv({ withGitRepo: true });
    cleanups.push(env.cleanup);

    // 1. Two-phase outbox consumption: pending followup stays unconsumed if interrupted before completion
    const created = env.routerTools.createRequirement(env.session.id, {
      requestId: 'outbox-2phase-1',
      title: '两阶段 Outbox 验证',
      targetRoleId: 'role-dev',
      templateId: 'quick_dev',
      prompt: '实现功能 A',
    });
    const req1 = env.reqRepo.getByIdUnsafe(created.requirementId)!;
    env.scheduler.outboxRepo.enqueue({
      projectId: env.project.id,
      sessionId: env.session.id,
      requirementId: req1.id,
      stageId: req1.currentStageId!,
      kind: 'user_followup',
      contentText: '务必补充边界校验',
    });
    expect(env.scheduler.outboxRepo.listPendingForStage(req1.currentStageId!)).toHaveLength(1);

    env.scheduler.scheduleNext(env.project.id);
    const active1 = await waitForActiveTurn(env, req1.id, 'role-dev');
    // Still unconsumed while in-flight!
    expect(env.scheduler.outboxRepo.listPendingForStage(active1.currentStageId!)).toHaveLength(1);

    // Pause mid-turn -> outbox entry survives for resume
    await env.scheduler.pauseAll(env.project.id);
    expect(env.scheduler.outboxRepo.listPendingForStage(active1.currentStageId!)).toHaveLength(1);

    // Resume and complete normally -> outbox entry is committed as consumed
    env.scheduler.resumeAll(env.project.id);
    const activeResumed = await waitForActiveTurn(env, req1.id, 'role-dev');
    fs.writeFileSync(path.join(activeResumed.worktreePath!, 'feature.ts'), 'export const a = 1;\n');
    env.workerTools.reportStage(activeResumed.currentStageId!, {
      turnId: activeResumed.activeExecutionId!,
      summary: '开发完成',
      filesTouched: ['feature.ts'],
    });
    env.adapter.resolveExecution(activeResumed.activeExecutionId!);
    await waitForActiveTurn(env, req1.id, 'role-review');
    expect(env.scheduler.outboxRepo.listPendingForStage(activeResumed.currentStageId!)).toHaveLength(0);

    // 2. Offline request_write_access (guardrail without activeExecutionId) releases concurrency & survives pause
    const req2Created = env.routerTools.createRequirement(env.session.id, {
      requestId: 'offline-wa-1',
      title: '离线目录授权',
      targetRoleId: 'role-analyst',
      templateId: 'analysis_only',
      prompt: '读取外部文档',
    });
    env.reqRepo.updateFields(req2Created.requirementId, {
      status: 'decision',
      pendingInteractionType: 'guardrail',
      pendingInteractionId: 'wa-offline-1',
      activeExecutionId: null,
    });
    expect(env.reqRepo.listRunningOrH1InProject(env.project.id)).toHaveLength(1); // only req1 in review
    await env.scheduler.pauseAll(env.project.id);
    expect(env.reqRepo.getByIdUnsafe(req2Created.requirementId)?.status).toBe('decision');

    // 3. maxAutoRelayHops blocks when automatic pipeline advance exceeds limit
    const settingsRepo = new AppSettingsRepository(env.db);
    settingsRepo.updatePartial({ maxAutoRelayHops: 1 });
    const req3Created = env.routerTools.createRequirement(env.session.id, {
      requestId: 'hop-limit-1',
      title: '接力上限验证',
      targetRoleId: 'role-dev',
      templateId: 'quick_dev',
      prompt: '触发接力上限',
    });
    // Simulate already having consumed 1 auto-relay hop
    env.reqRepo.updateFields(req3Created.requirementId, { autoRelayHops: 1 });
    env.scheduler.scheduleNext(env.project.id);
    const active3 = await waitForActiveTurn(env, req3Created.requirementId, 'role-dev');
    fs.writeFileSync(path.join(active3.worktreePath!, 'hop.ts'), 'export const h = 1;\n');
    env.workerTools.reportStage(active3.currentStageId!, {
      turnId: active3.activeExecutionId!,
      summary: '准备交接给审查',
      filesTouched: ['hop.ts'],
    });
    env.adapter.resolveExecution(active3.activeExecutionId!);
    await waitFor(() => env.reqRepo.getByIdUnsafe(req3Created.requirementId)?.status === 'blocked');
    const blocked3 = env.reqRepo.getByIdUnsafe(req3Created.requirementId)!;
    expect(blocked3.statusSubInfo).toContain('自动流转达上限');
  });
});
