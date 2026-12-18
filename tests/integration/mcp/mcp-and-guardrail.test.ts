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
import {
  evaluateGuardrailRules,
  GuardrailHookServer,
} from '../../../src/main/guardrail/guardrail-hook-server';
import { validateWritableRootPath } from '../../../src/main/guardrail/sandbox-roots';
import { PendingGuardrailRegistry } from '../../../src/main/guardrail/mock-guardrail-handle';
import {
  LocalHttpMcpBridge,
  MAX_HTTP_BODY_BYTES,
} from '../../../src/main/mcp/local-http-mcp-bridge';
import { RouterToolsService } from '../../../src/main/mcp/router-tools';
import { WorkerToolsService } from '../../../src/main/mcp/worker-tools';
import { StageDocumentStore } from '../../../src/main/orchestrator/stage-document-store';
import { Scheduler } from '../../../src/main/orchestrator/scheduler';
import { ERROR_CODES } from '../../../src/shared/constants';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0)) {
    await fn();
  }
});

describe('integration/mcp LocalHttpMcpBridge & GuardrailHookServer H1', () => {
  it('allows read-only stderr and scratch/temp output redirections while blocking repository output', () => {
    const base = {
      rules: [],
      roleAccessMode: 'read-only' as const,
      allowWorkerNetwork: false,
      worktreePath: '/repo/worktree',
      repoRootPath: '/repo',
      scratchDir: '/scratch/stage',
      cwd: '/scratch/stage',
    };

    expect(evaluateGuardrailRules({ ...base, toolName: 'shell', command: 'rg TODO src 2>/dev/null' })).toEqual({
      hit: false,
    });
    expect(evaluateGuardrailRules({ ...base, toolName: 'shell', command: 'rg TODO src 2>&1' })).toEqual({
      hit: false,
    });
    expect(evaluateGuardrailRules({ ...base, toolName: 'shell', command: 'lark-cli docs > doc.md' })).toEqual({
      hit: false,
    });
    expect(evaluateGuardrailRules({ ...base, toolName: 'shell', command: 'mkdir -p tmp_sub && cp /repo/README.md ./README.md' })).toEqual({
      hit: false,
    });
    expect(evaluateGuardrailRules({ ...base, toolName: 'shell', command: 'rg TODO /repo | tee notes.txt' })).toEqual({
      hit: false,
    });
    expect(evaluateGuardrailRules({ ...base, toolName: 'shell', command: 'rg TODO > /tmp/out.json' })).toEqual({
      hit: false,
    });
    expect(evaluateGuardrailRules({ ...base, toolName: 'shell', command: 'rg TODO > /repo/out.json' })).toMatchObject({
      hit: true,
      ruleId: 'readonly-role-write',
    });
    expect(evaluateGuardrailRules({ ...base, toolName: 'shell', command: 'echo x 2> /repo/hack.txt' })).toMatchObject({
      hit: true,
      ruleId: 'readonly-role-write',
    });
    expect(evaluateGuardrailRules({ ...base, toolName: 'shell', command: 'rm /repo/a.ts' })).toMatchObject({
      hit: true,
      ruleId: 'readonly-role-write',
    });
    expect(evaluateGuardrailRules({ ...base, toolName: 'shell', command: 'cd /repo && touch pwned.txt' })).toMatchObject({
      hit: true,
      ruleId: 'readonly-role-write',
    });
    expect(evaluateGuardrailRules({ ...base, toolName: 'shell', command: 'git status && git commit -m hack' })).toMatchObject({
      hit: true,
      ruleId: 'readonly-role-write',
    });
  });

  it('expands preset and tilde writableRoots in GuardrailHookServer and permits read-only lark-cli / external roots safely', async () => {
    const db = openDatabase(':memory:');
    runMigrations(db, { dbPath: ':memory:' });
    const projectRepo = new ProjectRepository(db);
    const roleRepo = new RoleRepository(db);
    const sessionRepo = new SessionRepository(db);
    const reqRepo = new RequirementRepository(db);
    const stageRepo = new StageRepository(db);
    const guardrailRepo = new GuardrailRepository(db);

    roleRepo.importPresets();
    const analyst = roleRepo.getById('role-analyst')!;
    const createdProject = projectRepo.create({
      name: 'preset-expand-proj',
      rootPath: '/tmp/preset-expand-repo',
      baseBranch: 'main',
      worktreeDir: '../preset-expand.sa-worktrees',
      enabledRoleIds: ['role-analyst'],
      activate: true,
    });
    const project = projectRepo.update(createdProject.id, {
      writableRoots: ['preset:lark-cli'],
    })!;
    const session = sessionRepo.create(project.id, 's1');
    const req = reqRepo.createWithFirstStage({
      projectId: project.id,
      sessionId: session.id,
      title: 'expand test',
      roleSnapshot: {
        roleId: analyst.id,
        roleName: analyst.name,
        assignee: '阿析',
        engine: 'mock',
        model: 'mock',
        reasoningEffort: 'low',
        accessMode: 'read-only',
        concurrencyLimit: 2,
        flowMode: 'review',
        guideMarkdown: '',
      },
      promptSummary: 'read docs',
    });
    reqRepo.updateFields(req.id, { status: 'running', activeExecutionId: 'exec-expand-1' });

    const registry = new PendingGuardrailRegistry();
    const hookServer = new GuardrailHookServer(projectRepo, reqRepo, stageRepo, guardrailRepo, registry);
    hookServer.setScratchRootResolver(() => '/tmp/beeclaw-scratch-expand');

    try {
      const expandedLarkTarget = path.join(os.homedir(), '.lark-cli', 'token.json');
      const allowedByPreset = await hookServer.evaluateAndMaybeSuspend({
        requirementId: req.id,
        stageId: req.currentStageId!,
        executionId: 'exec-expand-1',
        toolName: 'edit_file',
        filePath: expandedLarkTarget,
      });
      expect(allowedByPreset).toEqual({ decision: 'allow' });

      const deniedRepoTarget = await hookServer.evaluateAndMaybeSuspend({
        requirementId: req.id,
        stageId: req.currentStageId!,
        executionId: 'exec-expand-1',
        toolName: 'edit_file',
        filePath: '/tmp/preset-expand-repo/src/index.ts',
      });
      expect(deniedRepoTarget.decision).toBe('deny');
    } finally {
      db.close();
    }
  });

  it('enforces Bearer auth, endpoint isolation, idempotency replay/conflict, and cross-session protection over HTTP', async () => {
    const db = openDatabase(':memory:');
    runMigrations(db, { dbPath: ':memory:' });
    const settingsRepo = new AppSettingsRepository(db);
    const projectRepo = new ProjectRepository(db);
    const roleRepo = new RoleRepository(db);
    const sessionRepo = new SessionRepository(db);
    const reqRepo = new RequirementRepository(db);
    const stageRepo = new StageRepository(db);
    const guardrailRepo = new GuardrailRepository(db);
    const idemRepo = new McpIdempotencyRepository(db);

    roleRepo.importPresets();
    settingsRepo.updatePartial({ dispatchConfirmMode: 'auto' });
    const project = projectRepo.create({
      name: 'mcp-proj',
      rootPath: '/tmp/mcp-proj',
      baseBranch: 'main',
      worktreeDir: '../mcp-proj.sa-worktrees',
      enabledRoleIds: ['role-dev', 'role-review'],
      activate: true,
    });
    const sess1 = sessionRepo.create(project.id, 's1');
    const sess2 = sessionRepo.create(project.id, 's2');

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
    const bridge = new LocalHttpMcpBridge(routerTools, workerTools);
    await bridge.start();

    const guardrailServer = new GuardrailHookServer(
      projectRepo,
      reqRepo,
      stageRepo,
      guardrailRepo,
      new PendingGuardrailRegistry(),
    );
    await guardrailServer.start();

    cleanups.push(async () => {
      await bridge.stop();
      await guardrailServer.stop();
      db.close();
    });

    // Unauthorized request rejected
    const unauth = await fetch(bridge.getRouterEndpoint(sess1.id), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(unauth.status).toBe(401);

    // tools/list returns accurate annotations
    const toolsListRes = await fetch(bridge.getRouterEndpoint(sess1.id), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${bridge.authToken}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    const toolsListJson = (await toolsListRes.json()) as {
      result: { tools: Array<{ name: string; annotations: { readOnlyHint: boolean } }> };
    };
    const createTool = toolsListJson.result.tools.find((t) => t.name === 'create_requirement');
    const queryTool = toolsListJson.result.tools.find((t) => t.name === 'query_session_tasks');
    expect(createTool?.annotations.readOnlyHint).toBe(false);
    expect(queryTool?.annotations.readOnlyHint).toBe(true);

    // resources/list, resources/templates/list, prompts/list return empty lists instead of -32601
    for (const [method, key] of [
      ['resources/list', 'resources'],
      ['resources/templates/list', 'resourceTemplates'],
      ['prompts/list', 'prompts'],
    ] as const) {
      const probeRes = await fetch(bridge.getWorkerEndpoint('stg-probe'), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${bridge.authToken}`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 2, method }),
      });
      expect(probeRes.status).toBe(200);
      const probeJson = (await probeRes.json()) as {
        error?: unknown;
        result?: Record<string, unknown[]>;
      };
      expect(probeJson.error).toBeUndefined();
      expect(probeJson.result?.[key]).toEqual([]);
    }

    // Idempotency replay with same key & payload
    const args = {
      requestId: 'idem-1',
      title: '测试需求',
      targetRoleId: 'role-dev',
      prompt: '实现 A',
    };
    const first = routerTools.createRequirement(sess1.id, args);
    expect(first.duplicate).toBe(false);

    const replay = routerTools.createRequirement(sess1.id, args);
    expect(replay.duplicate).toBe(true);
    expect(replay.requirementId).toBe(first.requirementId);

    // Same key with mismatched payload throws ERR_DUPLICATE_REQUEST
    expect(() =>
      routerTools.createRequirement(sess1.id, { ...args, prompt: '实现 B' }),
    ).toThrow(expect.objectContaining({ code: ERROR_CODES.ERR_DUPLICATE_REQUEST }));

    // Cross-session send_to_requirement rejected
    expect(() =>
      routerTools.sendToRequirement(sess2.id, {
        requestId: 'cross-1',
        requirementId: first.requirementId,
        action: 'followup',
        message: '越界操作',
      }),
    ).toThrow(expect.objectContaining({ code: ERROR_CODES.ERR_CROSS_SESSION_FORBIDDEN }));

    // Auto relay limit guard
    settingsRepo.updatePartial({ maxAutoRelayHops: 1 });
    reqRepo.updateFields(first.requirementId, { status: 'running' });
    routerTools.sendToRequirement(sess1.id, {
      requestId: 'hop-1',
      requirementId: first.requirementId,
      action: 'handoff',
      targetRoleId: 'role-review',
      message: '第一棒交接',
    });
    reqRepo.updateFields(first.requirementId, { status: 'running' });
    expect(() =>
      routerTools.sendToRequirement(sess1.id, {
        requestId: 'hop-2',
        requirementId: first.requirementId,
        action: 'handoff',
        targetRoleId: 'role-dev',
        message: '超限交接',
      }),
    ).toThrow(expect.objectContaining({ code: ERROR_CODES.ERR_AUTO_RELAY_LIMIT }));
    expect(reqRepo.getByIdUnsafe(first.requirementId)!.status).toBe('blocked');
  });

  it('handles H1 HTTP PreToolUse suspension, double-resolve rejection, timeout, and disconnect cleanup', async () => {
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
    settingsRepo.updatePartial({ dispatchConfirmMode: 'auto' });
    const project = projectRepo.create({
      name: 'h1-proj',
      rootPath: '/tmp/h1-proj',
      baseBranch: 'main',
      worktreeDir: '../h1-proj.sa-worktrees',
      enabledRoleIds: ['role-dev'],
      activate: true,
    });
    const sess = sessionRepo.create(project.id, 's1');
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
    const bridge = new LocalHttpMcpBridge(routerTools, workerTools);
    const registry = new PendingGuardrailRegistry();
    const guardrailServer = new GuardrailHookServer(
      projectRepo,
      reqRepo,
      stageRepo,
      guardrailRepo,
      registry,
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
      bridge,
      guardrailServer,
    );
    const hookUrl = await guardrailServer.start();

    cleanups.push(async () => {
      await scheduler.shutdownAll();
      await guardrailServer.stop();
      db.close();
    });

    const created = routerTools.createRequirement(sess.id, {
      requestId: 'req-h1',
      title: 'H1 测试',
      targetRoleId: 'role-dev',
      prompt: 'test h1',
    });
    const req = reqRepo.getByIdUnsafe(created.requirementId)!;
    reqRepo.updateFields(req.id, {
      status: 'running',
      activeExecutionId: 'exec-h1-1',
    });
    stageRepo.updateStage(req.currentStageId!, { status: 'running' });

    // Send real HTTP PreToolUse request that hits g-add-dep
    const hookPromise = fetch(`${hookUrl}/guardrail/pre-tool-use`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${guardrailServer.authToken}`,
      },
      body: JSON.stringify({
        requirementId: req.id,
        stageId: req.currentStageId,
        executionId: 'exec-h1-1',
        tool_name: 'shell',
        tool_input: { command: 'npm install lodash' },
      }),
    });

    // Wait until requirement enters decision(guardrail)
    for (let i = 0; i < 50; i++) {
      if (reqRepo.getByIdUnsafe(req.id)!.status === 'decision') break;
      await new Promise((r) => setTimeout(r, 10));
    }

    const suspendedReq = reqRepo.getByIdUnsafe(req.id)!;
    expect(suspendedReq.status).toBe('decision');
    expect(suspendedReq.pendingInteractionType).toBe('guardrail');
    const interactionId = suspendedReq.pendingInteractionId!;

    // Allow once
    scheduler.resolveGuardrailInteraction({
      projectId: project.id,
      sessionId: sess.id,
      reqId: req.id,
      stageId: req.currentStageId!,
      executionId: 'exec-h1-1',
      interactionId,
      decision: 'allow',
    });

    const hookRes = await hookPromise;
    const hookJson = (await hookRes.json()) as {
      hookSpecificOutput: { permissionDecision: string };
    };
    expect(hookJson.hookSpecificOutput.permissionDecision).toBe('allow');
    expect(reqRepo.getByIdUnsafe(req.id)!.status).toBe('running');

    // Double resolve fails with ERR_INTERACTION_ALREADY_RESOLVED
    expect(() =>
      registry.resolve(interactionId, 'exec-h1-1', 'allow'),
    ).toThrow(expect.objectContaining({ code: ERROR_CODES.ERR_INTERACTION_ALREADY_RESOLVED }));

    // Simulate Hook disconnect while suspended
    const disconnectPromise = guardrailServer.evaluateAndMaybeSuspend({
      requirementId: req.id,
      stageId: req.currentStageId!,
      executionId: 'exec-h1-1',
      toolName: 'shell',
      command: 'rm -rf /tmp/something',
    });

    for (let i = 0; i < 50; i++) {
      if (reqRepo.getByIdUnsafe(req.id)!.status === 'decision') break;
      await new Promise((r) => setTimeout(r, 10));
    }
    const disIntId = reqRepo.getByIdUnsafe(req.id)!.pendingInteractionId!;
    registry.simulateDisconnect(disIntId);
    const disRes = await disconnectPromise;
    expect(disRes.decision).toBe('deny');
    expect(disRes.disconnected).toBe(true);
    await new Promise((r) => setTimeout(r, 20));
    expect(reqRepo.getByIdUnsafe(req.id)!.status).toBe('blocked');
  });

  it('enforces ask_decision replay state guards and HTTP 413 payload limits', async () => {
    const db = openDatabase(':memory:');
    runMigrations(db, { dbPath: ':memory:' });
    const settingsRepo = new AppSettingsRepository(db);
    const projectRepo = new ProjectRepository(db);
    const roleRepo = new RoleRepository(db);
    const sessionRepo = new SessionRepository(db);
    const reqRepo = new RequirementRepository(db);
    const stageRepo = new StageRepository(db);
    const guardrailRepo = new GuardrailRepository(db);
    const idemRepo = new McpIdempotencyRepository(db);

    roleRepo.importPresets();
    settingsRepo.updatePartial({ dispatchConfirmMode: 'auto' });
    const project = projectRepo.create({
      name: 'guard-test',
      rootPath: '/tmp/guard-test',
      baseBranch: 'main',
      worktreeDir: '../guard-test.sa-worktrees',
      enabledRoleIds: ['role-dev'],
      activate: true,
    });
    const sess = sessionRepo.create(project.id, 's1');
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
    const bridge = new LocalHttpMcpBridge(routerTools, workerTools);
    const registry = new PendingGuardrailRegistry();
    const guardrailServer = new GuardrailHookServer(
      projectRepo,
      reqRepo,
      stageRepo,
      guardrailRepo,
      registry,
    );
    await bridge.start();
    const hookUrl = await guardrailServer.start();

    cleanups.push(async () => {
      await bridge.stop();
      await guardrailServer.stop();
      db.close();
    });

    const created = routerTools.createRequirement(sess.id, {
      requestId: 'req-dec-1',
      title: 'Decision 幂等校验',
      targetRoleId: 'role-dev',
      prompt: 'test decision',
    });
    const req = reqRepo.getByIdUnsafe(created.requirementId)!;
    reqRepo.updateFields(req.id, {
      status: 'running',
      activeExecutionId: 'exec-dec-1',
    });
    stageRepo.updateStage(req.currentStageId!, { status: 'running' });

    const askArgs = {
      turnId: 'turn-1',
      requestId: 'dec-req-1',
      question: '请选择导出分隔符',
      context: 'CSV 格式',
      options: [
        { id: 'comma', label: '逗号', recommended: true },
        { id: 'tab', label: '制表符' },
      ],
    };

    // First ask_decision suspends requirement cleanly
    const first = workerTools.askDecision(req.currentStageId!, askArgs);
    expect(first.duplicate).toBe(false);
    expect(first.status).toBe('suspended_for_user_input');

    // Exact replay while same decision interaction is pending succeeds
    const replay = workerTools.askDecision(req.currentStageId!, askArgs);
    expect(replay.duplicate).toBe(true);
    expect(replay.interactionId).toBe(first.interactionId);

    // Same key with different payload fails with ERR_DUPLICATE_REQUEST
    expect(() =>
      workerTools.askDecision(req.currentStageId!, {
        ...askArgs,
        question: '修改后的问题',
      }),
    ).toThrow(expect.objectContaining({ code: ERROR_CODES.ERR_DUPLICATE_REQUEST }));

    // Partial mismatch: status stays 'decision' but pendingInteractionType differs
    reqRepo.updateFields(req.id, {
      status: 'decision',
      pendingInteractionType: 'guardrail',
      pendingInteractionId: first.interactionId,
    });
    expect(() => workerTools.askDecision(req.currentStageId!, askArgs)).toThrow(
      expect.objectContaining({ code: ERROR_CODES.ERR_INTERACTION_ALREADY_RESOLVED }),
    );

    // Different pendingInteractionId even when type is 'decision'
    reqRepo.updateFields(req.id, {
      status: 'decision',
      pendingInteractionType: 'decision',
      pendingInteractionId: 'dec-other',
    });
    expect(() => workerTools.askDecision(req.currentStageId!, askArgs)).toThrow(
      expect.objectContaining({ code: ERROR_CODES.ERR_INTERACTION_ALREADY_RESOLVED }),
    );

    // Fully resolved interaction
    reqRepo.updateFields(req.id, {
      status: 'running',
      pendingInteractionType: null,
      pendingInteractionId: null,
    });
    expect(() => workerTools.askDecision(req.currentStageId!, askArgs)).toThrow(
      expect.objectContaining({ code: ERROR_CODES.ERR_INTERACTION_ALREADY_RESOLVED }),
    );

    // HTTP body size limit (P2-1): > 2 MiB rejected with 413 on both servers
    const oversizedBody = JSON.stringify({
      padding: 'x'.repeat(MAX_HTTP_BODY_BYTES + 1024),
    });

    const mcpTooLargeRes = await fetch(bridge.getRouterEndpoint(sess.id), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${bridge.authToken}`,
      },
      body: oversizedBody,
    });
    expect(mcpTooLargeRes.status).toBe(413);

    const hookTooLargeRes = await fetch(`${hookUrl}/guardrail/pre-tool-use`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${guardrailServer.authToken}`,
      },
      body: oversizedBody,
    });
    expect(hookTooLargeRes.status).toBe(413);
  });

  it('persists stage deliverable Markdown outside worktree and serves read_stage_document with isolation and slicing', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beeclaw-stage-doc-'));
    try {
      const db = openDatabase(':memory:');
      runMigrations(db, { dbPath: ':memory:' });
      const settingsRepo = new AppSettingsRepository(db);
      const projectRepo = new ProjectRepository(db);
      const roleRepo = new RoleRepository(db);
      const sessionRepo = new SessionRepository(db);
      const reqRepo = new RequirementRepository(db);
      const stageRepo = new StageRepository(db);
      const idemRepo = new McpIdempotencyRepository(db);

      roleRepo.importPresets();
      settingsRepo.updatePartial({ dispatchConfirmMode: 'auto' });
      const worktreeMockDir = path.join(tmpDir, 'worktree-repo');
      fs.mkdirSync(worktreeMockDir, { recursive: true });
      const artifactsDir = path.join(tmpDir, 'artifacts');
      const stageDocStore = new StageDocumentStore(artifactsDir);

      const project = projectRepo.create({
        name: 'doc-test',
        rootPath: worktreeMockDir,
        baseBranch: 'main',
        worktreeDir: '../doc-test.sa-worktrees',
        enabledRoleIds: ['role-analyst', 'role-architect'],
        activate: true,
      });
      const sess = sessionRepo.create(project.id, 's-doc');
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
      const bridge = new LocalHttpMcpBridge(routerTools, workerTools);
      await bridge.start();
      cleanups.push(async () => {
        await bridge.stop();
        db.close();
      });

      const req1 = routerTools.createRequirement(sess.id, {
        requestId: 'doc-req-1',
        title: '订单导入方案',
        targetRoleId: 'role-analyst',
        prompt: '梳理订单导入需求',
      });
      const req2 = routerTools.createRequirement(sess.id, {
        requestId: 'doc-req-2',
        title: '无关需求',
        targetRoleId: 'role-analyst',
        prompt: '其他任务',
      });

      const stage1Id = reqRepo.getByIdUnsafe(req1.requirementId)!.currentStageId!;
      stageRepo.updateStage(stage1Id, { status: 'running' });
      reqRepo.updateFields(req1.requirementId, { status: 'running' });

      const fullDocBody = `# 需求分析文档\n\n## 核心边界\n${'段落内容A'.repeat(20)}`;
      const reportRes = workerTools.reportStage(stage1Id, {
        turnId: 'turn-doc-1',
        documentTitle: '需求分析文档',
        summary: '完成需求分析与验收标准定义',
        filesTouched: ['src/orders/import.ts'],
        testsPassed: true,
        notes: fullDocBody,
      });

      expect(reportRes.documentTitle).toBe('需求分析文档');
      expect(reportRes.documentPath).toBeTruthy();
      expect(reportRes.documentPath!.startsWith(artifactsDir)).toBe(true);
      expect(fs.existsSync(reportRes.documentPath!)).toBe(true);
      expect(fs.readFileSync(reportRes.documentPath!, 'utf8')).toContain('# 需求分析文档');
      expect(fs.readdirSync(worktreeMockDir)).toEqual([]);

      routerTools.sendToRequirement(sess.id, {
        requestId: 'doc-handoff-2',
        requirementId: req1.requirementId,
        action: 'handoff',
        targetRoleId: 'role-architect',
        message: '请基于需求分析文档输出技术方案',
      });

      const stage2Id = reqRepo.getByIdUnsafe(req1.requirementId)!.currentStageId!;
      const callWorkerTool = async (
        targetStageId: string,
        name: string,
        args: Record<string, unknown>,
      ) => {
        const res = await fetch(bridge.getWorkerEndpoint(targetStageId), {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${bridge.authToken}`,
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: { name, arguments: args },
          }),
        });
        return (await res.json()) as {
          result?: { structuredContent?: Record<string, unknown>; isError?: boolean };
          error?: { message: string };
        };
      };

      // List documents via HTTP MCP
      const listRpc = await callWorkerTool(stage2Id, 'read_stage_document', {});
      const listStructured = listRpc.result?.structuredContent as {
        requirementId: number;
        documents: Array<{ stageId: string; documentTitle: string }>;
      };
      expect(listStructured.requirementId).toBe(req1.requirementId);
      expect(listStructured.documents).toHaveLength(1);
      expect(listStructured.documents[0].stageId).toBe(stage1Id);
      expect(listStructured.documents[0].documentTitle).toBe('需求分析文档');

      // Read slice with offset + limit
      const slice1 = (
        await callWorkerTool(stage2Id, 'read_stage_document', {
          stageId: stage1Id,
          offset: 0,
          limit: 30,
        })
      ).result?.structuredContent as {
        content: string;
        truncated: boolean;
        nextOffset: number | null;
      };
      expect(slice1.truncated).toBe(true);
      expect(slice1.nextOffset).toBe(30);

      const slice2 = (
        await callWorkerTool(stage2Id, 'read_stage_document', {
          stageId: stage1Id,
          offset: slice1.nextOffset!,
          limit: 500,
        })
      ).result?.structuredContent as { content: string; truncated: boolean };
      expect(`${slice1.content}${slice2.content}`).toBe(fullDocBody);
      expect(slice2.truncated).toBe(false);

      // Cross-requirement stageId & self/future stageId must be rejected
      const otherStageId = reqRepo.getByIdUnsafe(req2.requirementId)!.currentStageId!;
      const crossReqRpc = await callWorkerTool(stage2Id, 'read_stage_document', {
        stageId: otherStageId,
      });
      expect(crossReqRpc.result?.isError).toBe(true);

      const selfStageRpc = await callWorkerTool(stage2Id, 'read_stage_document', {
        stageId: stage2Id,
      });
      expect(selfStageRpc.result?.isError).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('blocks BeeClaw userDataDir, sensitive user directories, and Windows system paths in validateWritableRootPath', () => {
    const fakeUserData = path.join(os.tmpdir(), 'beeclaw-userdata-guard-test');
    const ownScratch = path.join(fakeUserData, 'stage-scratch', 'req-1', 'stg-1');

    // BeeClaw userDataDir itself and its SQLite/backup subdirs must be blocked
    expect(() =>
      validateWritableRootPath(fakeUserData, {
        accessMode: 'write',
        userDataDir: fakeUserData,
        allowedScratchDir: ownScratch,
      }),
    ).toThrow(expect.objectContaining({ code: ERROR_CODES.ERR_VALIDATION_FAILED }));

    expect(() =>
      validateWritableRootPath(path.join(fakeUserData, 'backups'), {
        accessMode: 'write',
        userDataDir: fakeUserData,
        allowedScratchDir: ownScratch,
      }),
    ).toThrow(expect.objectContaining({ code: ERROR_CODES.ERR_VALIDATION_FAILED }));

    // Stage's own scratch subdir inside userDataDir is permitted
    expect(
      validateWritableRootPath(ownScratch, {
        accessMode: 'write',
        userDataDir: fakeUserData,
        allowedScratchDir: ownScratch,
      }),
    ).toEqual([path.resolve(ownScratch)]);

    // Sensitive credential & system paths must be rejected
    for (const forbidden of [
      '~/.config',
      '~/.beeclaw',
      '~/Library/Keychains',
      'C:\\Windows',
      'C:\\Program Files',
    ]) {
      expect(() =>
        validateWritableRootPath(forbidden, {
          accessMode: 'write',
          userDataDir: fakeUserData,
        }),
      ).toThrow(expect.objectContaining({ code: ERROR_CODES.ERR_VALIDATION_FAILED }));
    }
  });
});
