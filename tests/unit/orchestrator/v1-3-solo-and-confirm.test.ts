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
import { buildPipelineSpec } from '../../../src/main/orchestrator/pipeline-engine';
import { RouterLoop } from '../../../src/main/orchestrator/router-loop';
import { Scheduler } from '../../../src/main/orchestrator/scheduler';
import { StageDocumentStore } from '../../../src/main/orchestrator/stage-document-store';
import type { ConfirmCardPayload, RoleDto, TokenUsageSnapshot } from '../../../src/shared/domain';
import { buildConfirmQuickPresets } from '../../../src/shared/pipeline-presets';

class ControlledWorkerAdapter implements AgentAdapter {
  readonly id = 'mock' as const;
  private readonly resolvers = new Map<
    string,
    (opts?: { aborted?: boolean; finalResponse?: string }) => void
  >();
  private seq = 0;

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
    this.seq += 1;
    const key = config.meta?.executionId || `turn-${this.seq}`;
    if (config.mode === 'router') {
      return {
        abort: async () => undefined,
        completion: Promise.resolve({
          threadId: null,
          finalResponse: 'ok',
          usage: null as TokenUsageSnapshot | null,
        }),
      };
    }

    let settled = false;
    const completion = new Promise<Awaited<AgentTurnHandle['completion']>>((resolve) => {
      this.resolvers.set(key, (opts) => {
        if (settled) return;
        settled = true;
        resolve({
          threadId: input.resumeThreadId ?? `th-${this.seq}`,
          finalResponse: opts?.aborted ? '' : (opts?.finalResponse ?? 'done'),
          usage: null,
          aborted: opts?.aborted,
        });
      });
    });

    onEvent({ type: 'thread.started', threadId: input.resumeThreadId ?? `th-${this.seq}` });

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

  resolveExecution(executionId: string, opts?: { aborted?: boolean; finalResponse?: string }) {
    const fn = this.resolvers.get(executionId);
    if (!fn) throw new Error(`No resolver for ${executionId}`);
    fn(opts);
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`waitFor timed out after ${timeoutMs}ms`);
    }
    await new Promise((r) => setTimeout(r, 15));
  }
}

async function flushMicrotasks(ticks = 6): Promise<void> {
  for (let i = 0; i < ticks; i += 1) {
    await new Promise((r) => setTimeout(r, 10));
  }
}

function createTempGitRepo(rootDir: string): string {
  const repoDir = path.join(rootDir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.name', 'BeeClaw Test'], { cwd: repoDir });
  execFileSync('git', ['config', 'user.email', 'test@beeclaw.local'], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# BeeClaw V13 Test\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoDir });
  execFileSync('git', ['commit', '-m', 'chore: init'], { cwd: repoDir });
  return fs.realpathSync(repoDir);
}

function makeEnv(options?: { withGitRepo?: boolean }) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'beeclaw-v13-solo-'));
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
      deliverableFormat: role.deliverableFormat,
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
    dispatchConfirmMode: 'always',
  });

  const repoPath = options?.withGitRepo
    ? createTempGitRepo(tmpRoot)
    : path.join(tmpRoot, 'repo-plain');
  if (!options?.withGitRepo) {
    fs.mkdirSync(repoPath, { recursive: true });
  }
  const project = projectRepo.create({
    name: 'v13-proj',
    rootPath: repoPath,
    baseBranch: 'main',
    defaultWorkspaceMode: 'direct',
    worktreeDir: path.join(tmpRoot, 'worktrees'),
    enabledRoleIds: ['role-analyst', 'role-ui', 'role-architect', 'role-dev', 'role-review'],
    activate: true,
  });
  const session = sessionRepo.create(project.id, 'v13-sess');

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
  const adapter = new ControlledWorkerAdapter();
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
    5000,
  );
  routerLoop.setCodeMapService(scheduler.codeMapService);

  return {
    tmpRoot,
    db,
    project,
    session,
    roleRepo,
    sessionRepo,
    reqRepo,
    stageRepo,
    routerTools,
    workerTools,
    scheduler,
    routerLoop,
    adapter,
    cleanup: async () => {
      await routerLoop.shutdownAll();
      await scheduler.shutdownAll();
      db.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    },
  };
}

describe('V13-01 solo_dev template and CARD-02 pipelineOverrides', () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it('builds strict 1-node solo_dev pipelines across standard, custom writable, and review-configured roles', () => {
    const env = makeEnv();
    cleanups.push(env.cleanup);
    const allRoles = env.roleRepo.list();

    // 1. Standard 5 enabled roles -> strictly [role-dev] (never appends role-review)
    const stdSolo = buildPipelineSpec({ templateId: 'solo_dev', enabledRoles: allRoles });
    expect(stdSolo.templateId).toBe('solo_dev');
    expect(stdSolo.requiresCommit).toBe(true);
    expect(stdSolo.nodes).toHaveLength(1);
    expect(stdSolo.nodes[0].roleId).toBe('role-dev');
    expect(stdSolo.nodes[0].gateMode).toBe('auto');
    expect(stdSolo.nodes[0].skippable).toBe(false);

    // 2. Without role-dev -> selects first writable custom role with review flowMode forced to auto
    const customWriteRole: RoleDto = {
      id: 'role-custom-coder',
      name: '全栈研发',
      enabled: true,
      nicknames: ['全栈'],
      description: 'custom writable',
      engine: 'mock',
      engineLabel: 'MockAdapter（内置测试）',
      model: 'mock-worker',
      reasoningEffort: 'medium',
      accessMode: 'write',
      concurrencyLimit: 1,
      flowMode: 'review',
      deliverableFormat: 'structured_markdown',
      guideMarkdown: 'guide',
      routable: true,
      scopeSummary: 'code',
      notScopeSummary: 'none',
      sortOrder: 9,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const withoutDev = allRoles.filter((r) => r.id !== 'role-dev').concat(customWriteRole);
    const customSolo = buildPipelineSpec({
      templateId: 'solo_dev',
      enabledRoles: withoutDev,
      primaryRoleId: customWriteRole.id,
    });
    expect(customSolo.templateId).toBe('solo_dev');
    expect(customSolo.requiresCommit).toBe(true);
    expect(customSolo.nodes).toHaveLength(1);
    expect(customSolo.nodes[0].roleId).toBe(customWriteRole.id);
    expect(customSolo.nodes[0].gateMode).toBe('auto');
  });

  it('executes solo_dev requirement directly to final review skipping code review', async () => {
    const env = makeEnv({ withGitRepo: true });
    cleanups.push(env.cleanup);

    const created = env.routerTools.createRequirement(env.session.id, {
      requestId: 'create-solo-1',
      title: '修复登录文案错别字',
      targetRoleId: 'role-dev',
      templateId: 'solo_dev',
      prompt: '把按钮文案改成登录系统',
      acceptanceCriteria: ['按钮文案准确'],
    });
    const confirmMsg = env.sessionRepo.getMessageScoped(
      env.project.id,
      env.session.id,
      created.cardMessageId!,
    )!;
    const payload = confirmMsg.cardPayload as unknown as ConfirmCardPayload;
    expect(payload.plannedRequirements[0].templateId).toBe('solo_dev');
    expect(payload.plannedRequirements[0].steps).toHaveLength(1);

    env.routerLoop.resolveConfirmCard({
      projectId: env.project.id,
      sessionId: env.session.id,
      msgId: confirmMsg.id,
      cardVersion: payload.cardVersion,
      requestId: 'cfm-solo-1',
      action: 'confirm',
    });

    await waitFor(() => {
      const r = env.reqRepo.listBySession(env.project.id, env.session.id)[0];
      return Boolean(r?.activeExecutionId && env.adapter.hasResolver(r.activeExecutionId));
    });

    const req = env.reqRepo.listBySession(env.project.id, env.session.id)[0];
    expect(req.pipelineTemplateId).toBe('solo_dev');
    expect(req.currentRoleId).toBe('role-dev');

    const execId = req.activeExecutionId!;
    env.workerTools.reportStage(req.currentStageId!, {
      turnId: execId,
      outcome: 'completed',
      documentTitle: '文案修复记录',
      summary: '已完成登录文案微调并自测通过',
      notes: '已修改按钮文案为登录系统',
      filesTouched: ['README.md'],
    });
    env.adapter.resolveExecution(execId);

    await waitFor(() => env.reqRepo.getByIdUnsafe(req.id)?.status === 'review');

    const after = env.reqRepo.getByIdUnsafe(req.id)!;
    expect(after.status).toBe('review');
    expect(after.reviewKind).toBe('final');
    expect(after.currentRoleId).toBe('role-dev');
    expect(env.stageRepo.listByRequirement(req.id)).toHaveLength(1);
  });

  it('applies CARD-02 pipelineOverrides for standard_dev->solo_dev, solo_dev->standard_dev+toggle, and quick_dev->analysis_only', async () => {
    const env = makeEnv();
    cleanups.push(env.cleanup);

    const enabledRoles = env.roleRepo
      .listByIds(env.project.enabledRoleIds)
      .filter((r) => r.enabled);
    const presets = buildConfirmQuickPresets(enabledRoles);
    const soloPreset = presets.find((p) => p.key === 'solo_dev')!.pipeline!;
    const fullPreset = presets.find((p) => p.key === 'full')!.pipeline!;
    const analysisPreset = presets.find((p) => p.key === 'analysis_only')!.pipeline!;

    // Case 1: standard_dev overridden to solo_dev -> creates 1-node solo_dev and persists override on CARD-02
    const cfm1 = env.routerTools.askUserConfirm(env.session.id, {
      requestId: 'ask-ovr-1',
      confirmType: 'intent',
      summary: '测试切 solo_dev',
      plannedRequirements: [
        {
          title: '小修改走 solo_dev',
          templateId: 'standard_dev',
          initialBrief: '修复标题样式',
        },
      ],
    });
    env.routerLoop.resolveConfirmCard({
      projectId: env.project.id,
      sessionId: env.session.id,
      msgId: cfm1.cardMessageId,
      cardVersion: 1,
      requestId: 'exec-ovr-1',
      action: 'confirm',
      pipelineOverrides: {
        'plan-1': {
          templateId: soloPreset.templateId,
          steps: soloPreset.nodes,
        },
      },
    });
    await flushMicrotasks();

    const req1 = env.reqRepo.listBySession(env.project.id, env.session.id)[0];
    expect(req1.pipelineTemplateId).toBe('solo_dev');
    expect(req1.currentRoleId).toBe('role-dev');
    expect(req1.pipeline?.nodes.map((n) => n.roleId)).toEqual(['role-dev']);
    const persistedMsg1 = env.sessionRepo.getMessageScoped(
      env.project.id,
      env.session.id,
      cfm1.cardMessageId,
    )!;
    const persistedPayload1 = persistedMsg1.cardPayload as unknown as ConfirmCardPayload;
    expect(persistedPayload1.plannedRequirements[0].templateId).toBe('solo_dev');
    expect(persistedPayload1.plannedRequirements[0].steps).toHaveLength(1);

    // Case 2: solo_dev overridden to full preset with role-architect & role-ui unchecked -> analyst -> dev -> review
    const cfm2 = env.routerTools.askUserConfirm(env.session.id, {
      requestId: 'ask-ovr-2',
      confirmType: 'intent',
      summary: '测试从 solo_dev 升级并裁剪节点',
      plannedRequirements: [
        {
          title: '升级流程并跳过架构节点',
          templateId: 'solo_dev',
          initialBrief: '扩展需求流程',
        },
      ],
    });
    const archStep = fullPreset.nodes.find((s) => s.roleId === 'role-architect')!;
    const uiStep = fullPreset.nodes.find((s) => s.roleId === 'role-ui')!;
    env.routerLoop.resolveConfirmCard({
      projectId: env.project.id,
      sessionId: env.session.id,
      msgId: cfm2.cardMessageId,
      cardVersion: 1,
      requestId: 'exec-ovr-2',
      action: 'confirm',
      pipelineOverrides: {
        'plan-1': {
          templateId: fullPreset.templateId,
          steps: fullPreset.nodes.map((s) =>
            s.nodeId === archStep.nodeId || s.nodeId === uiStep.nodeId
              ? { ...s, enabled: false }
              : s,
          ),
        },
      },
    });
    await flushMicrotasks();

    const req2 = env.reqRepo
      .listBySession(env.project.id, env.session.id)
      .find((r) => r.title === '升级流程并跳过架构节点')!;
    expect(req2.currentRoleId).toBe('role-analyst');
    expect(
      req2.pipeline?.nodes.filter((n) => n.enabled).map((n) => n.roleId),
    ).toEqual(['role-analyst', 'role-dev', 'role-review']);
    const reviewNode = req2.pipeline!.nodes.find((n) => n.roleId === 'role-review')!;
    const devNode = req2.pipeline!.nodes.find((n) => n.roleId === 'role-dev')!;
    expect(reviewNode.onChangesRequested?.targetNodeId).toBe(devNode.nodeId);
    expect(reviewNode.onDesignIssue).toBe('ask_user');

    // Case 3: quick_dev overridden to analysis_only -> read-only, requiresCommit = false
    const cfm3 = env.routerTools.askUserConfirm(env.session.id, {
      requestId: 'ask-ovr-3',
      confirmType: 'intent',
      summary: '测试切换仅调研',
      plannedRequirements: [
        {
          title: '先做技术调研不改代码',
          templateId: 'quick_dev',
          initialBrief: '调研内存占用根因',
        },
      ],
    });
    env.routerLoop.resolveConfirmCard({
      projectId: env.project.id,
      sessionId: env.session.id,
      msgId: cfm3.cardMessageId,
      cardVersion: 1,
      requestId: 'exec-ovr-3',
      action: 'confirm',
      pipelineOverrides: {
        'plan-1': {
          templateId: analysisPreset.templateId,
          steps: analysisPreset.nodes,
        },
      },
    });
    await flushMicrotasks();

    const req3 = env.reqRepo
      .listBySession(env.project.id, env.session.id)
      .find((r) => r.title === '先做技术调研不改代码')!;
    expect(req3.pipelineTemplateId).toBe('analysis_only');
    expect(req3.pipeline?.requiresCommit).toBe(false);
    expect(req3.currentRoleId).toBe('role-analyst');
  });
});
