import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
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
import { resolveCodexBinary } from '../../../src/main/engine/codex-process-runner';
import { GuardrailHookServer } from '../../../src/main/guardrail/guardrail-hook-server';
import {
  prepareManagedCodexHome,
  resolveHookGuardScriptPath,
} from '../../../src/main/guardrail/managed-codex-home';
import { PendingGuardrailRegistry } from '../../../src/main/guardrail/mock-guardrail-handle';
import { LocalHttpMcpBridge } from '../../../src/main/mcp/local-http-mcp-bridge';
import { RouterToolsService } from '../../../src/main/mcp/router-tools';
import { WorkerToolsService } from '../../../src/main/mcp/worker-tools';
import { Scheduler } from '../../../src/main/orchestrator/scheduler';
import { ERROR_CODES } from '../../../src/shared/constants';

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0)) {
    await fn();
  }
});

function runHookGuard(
  scriptPath: string,
  stdinPayload: Record<string, unknown>,
  env: Record<string, string>,
): { promise: Promise<{ stdout: string; stderr: string }>; child: ReturnType<typeof spawn> } {
  const child = spawn(process.execPath, [scriptPath], {
    env: { PATH: process.env.PATH, ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', (c) => {
    stdout += String(c);
  });
  child.stderr?.on('data', (c) => {
    stderr += String(c);
  });
  child.stdin?.write(JSON.stringify(stdinPayload));
  child.stdin?.end();

  const promise = new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', () => resolve({ stdout, stderr }));
  });
  return { promise, child };
}

describe('integration/codex packaging, managed CODEX_HOME, Streamable HTTP & hook-guard.cjs', () => {
  it('validates electron-builder.yml asarUnpack + extraResources and app.asar.unpacked binary resolution', () => {
    const builderYaml = fs.readFileSync(
      path.resolve(process.cwd(), 'electron-builder.yml'),
      'utf8',
    );
    expect(builderYaml).toContain('node_modules/better-sqlite3/**/*');
    expect(builderYaml).toContain('node_modules/@openai/codex/**/*');
    expect(builderYaml).toContain('node_modules/@openai/codex-*/**/*');
    expect(builderYaml).toContain('from: resources/hook-guard.cjs');

    const hookScript = resolveHookGuardScriptPath({ appRoot: process.cwd() });
    expect(fs.existsSync(hookScript)).toBe(true);

    // Simulated packaged app layout (`app.asar` + `app.asar.unpacked` + `resources/hook-guard.cjs`)
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beeclaw-asar-probe-'));
    cleanups.push(async () => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const resourcesDir = path.join(tmpDir, 'Resources');
    const packedHook = path.join(resourcesDir, 'hook-guard.cjs');
    const unpackedBin = path.join(
      resourcesDir,
      'app.asar.unpacked',
      'node_modules',
      '@openai',
      'codex-darwin-arm64',
      'vendor',
      'aarch64-apple-darwin',
      'bin',
      'codex',
    );
    fs.mkdirSync(path.dirname(unpackedBin), { recursive: true });
    fs.writeFileSync(unpackedBin, '#!/bin/sh\necho ok\n', { mode: 0o755 });
    fs.writeFileSync(packedHook, 'module.exports = {};\n');

    expect(resolveHookGuardScriptPath({ resourcesPath: resourcesDir })).toBe(packedHook);

    const asarResolved = resolveCodexBinary({
      resourcesPath: resourcesDir,
      appRoot: path.join(resourcesDir, 'app.asar'),
      platform: 'darwin',
      arch: 'arm64',
    });
    expect(asarResolved.ok).toBe(true);
    expect(asarResolved.executablePath).toBe(unpackedBin);
  });

  it('constructs symlink-isolated managed codex-home without copying ~/.codex credentials and throws ERR_CODEX_HOME_UNAVAILABLE when missing', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beeclaw-codex-home-'));
    cleanups.push(async () => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    const sourceCodexDir = path.join(tmpDir, 'host-codex');
    const userDataDir = path.join(tmpDir, 'userData');
    fs.mkdirSync(sourceCodexDir, { recursive: true });

    const configFile = path.join(sourceCodexDir, 'config.toml');
    const authFile = path.join(sourceCodexDir, 'auth.json');
    const sourceHooks = path.join(sourceCodexDir, 'hooks.json');
    fs.writeFileSync(configFile, 'model = "gpt-5-codex"\n');
    fs.writeFileSync(authFile, '{"secret":"host-only"}\n');
    fs.writeFileSync(sourceHooks, '{"hooks":{"PreToolUse":[{"matcher":".*"}]}}\n');

    const configSha = createHash('sha256').update(fs.readFileSync(configFile)).digest('hex');
    const authSha = createHash('sha256').update(fs.readFileSync(authFile)).digest('hex');

    // Router variant: hook disabled
    const routerHome = prepareManagedCodexHome({
      userDataDir,
      variant: 'router',
      enableHook: false,
      sourceCodexDir,
    });
    expect(fs.existsSync(path.join(routerHome.managedDir, 'hooks.json'))).toBe(false);
    expect(fs.lstatSync(path.join(routerHome.managedDir, 'config.toml')).isSymbolicLink()).toBe(true);
    expect(fs.lstatSync(path.join(routerHome.managedDir, 'auth.json')).isSymbolicLink()).toBe(true);

    // Worker variant: hook enabled -> writes managed hooks.json pointing to resources/hook-guard.cjs
    const hookGuardScript = path.resolve(process.cwd(), 'resources/hook-guard.cjs');
    const workerHome = prepareManagedCodexHome({
      userDataDir,
      variant: 'worker',
      enableHook: true,
      sourceCodexDir,
      hookGuardScriptPath: hookGuardScript,
    });
    expect(workerHome.hooksJsonPath).toBe(path.join(workerHome.managedDir, 'hooks.json'));
    const hooksContent = fs.readFileSync(workerHome.hooksJsonPath!, 'utf8');
    expect(hooksContent).toContain('hook-guard.cjs');
    expect(hooksContent).toContain('PreToolUse');

    // Re-running prepareManagedCodexHome is idempotent: live symlinks & unchanged hooks.json are preserved in place
    const authLinkBefore = fs.lstatSync(path.join(workerHome.managedDir, 'auth.json'));
    const hooksStatBefore = fs.statSync(workerHome.hooksJsonPath!);
    const workerHomeSecond = prepareManagedCodexHome({
      userDataDir,
      variant: 'worker',
      enableHook: true,
      sourceCodexDir,
      hookGuardScriptPath: hookGuardScript,
    });
    expect(fs.lstatSync(path.join(workerHomeSecond.managedDir, 'auth.json')).ino).toBe(
      authLinkBefore.ino,
    );
    expect(fs.statSync(workerHomeSecond.hooksJsonPath!).mtimeMs).toBe(hooksStatBefore.mtimeMs);

    // Host files unchanged
    expect(createHash('sha256').update(fs.readFileSync(configFile)).digest('hex')).toBe(configSha);
    expect(createHash('sha256').update(fs.readFileSync(authFile)).digest('hex')).toBe(authSha);

    // Missing source ~/.codex throws ERR_CODEX_HOME_UNAVAILABLE with zero fallback
    expect(() =>
      prepareManagedCodexHome({
        userDataDir,
        variant: 'worker',
        enableHook: true,
        sourceCodexDir: path.join(tmpDir, 'nonexistent-codex'),
      }),
    ).toThrow(expect.objectContaining({ code: ERROR_CODES.ERR_CODEX_HOME_UNAVAILABLE }));
  });

  it('executes real hook-guard.cjs subprocess against GuardrailHookServer and handles Streamable HTTP MCP handshake', async () => {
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
      name: 'hook-subproc-proj',
      rootPath: '/tmp/hook-subproc-proj',
      baseBranch: 'main',
      worktreeDir: '../hook-subproc-proj.sa-worktrees',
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
    await bridge.start();
    const hookUrl = await guardrailServer.start();

    cleanups.push(async () => {
      await scheduler.shutdownAll();
      await bridge.stop();
      await guardrailServer.stop();
      db.close();
    });

    // 1. Streamable HTTP handshake (initialize + notifications/initialized + ping + DELETE)
    const initRes = await fetch(bridge.getRouterEndpoint(sess.id), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${bridge.authToken}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    expect(initRes.status).toBe(200);
    expect(initRes.headers.get('mcp-session-id')).toBeTruthy();

    const notifRes = await fetch(bridge.getRouterEndpoint(sess.id), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${bridge.authToken}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    expect(notifRes.status).toBe(202);

    const pingRes = await fetch(bridge.getRouterEndpoint(sess.id), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${bridge.authToken}`,
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'ping' }),
    });
    expect(pingRes.status).toBe(200);

    const delRes = await fetch(bridge.getRouterEndpoint(sess.id), {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${bridge.authToken}` },
    });
    expect(delRes.status).toBe(204);

    // 2. Real hook-guard.cjs subprocess tests
    const created = routerTools.createRequirement(sess.id, {
      requestId: 'req-hg-1',
      title: 'Hook 实测',
      targetRoleId: 'role-dev',
      prompt: 'test',
    });
    const req = reqRepo.getByIdUnsafe(created.requirementId)!;
    reqRepo.updateFields(req.id, { status: 'running', activeExecutionId: 'exec-hg-1' });
    stageRepo.updateStage(req.currentStageId!, { status: 'running' });

    const hookScript = path.resolve(process.cwd(), 'resources/hook-guard.cjs');
    const hookEnv = {
      BEECLAW_GUARDRAIL_URL: hookUrl,
      BEECLAW_GUARDRAIL_TOKEN: guardrailServer.authToken,
      BEECLAW_REQ_ID: String(req.id),
      BEECLAW_STAGE_ID: req.currentStageId!,
      BEECLAW_EXECUTION_ID: 'exec-hg-1',
    };

    // 2a. Missing guardrail URL/token falls back cleanly to allow
    const noUrlRun = runHookGuard(
      hookScript,
      { tool_name: 'shell', tool_input: { command: 'echo no-guard' } },
      {},
    );
    const noUrlRes = await noUrlRun.promise;
    expect(JSON.parse(noUrlRes.stdout).hookSpecificOutput.permissionDecision).toBe('allow');

    // Non-hazardous command returns immediate allow over live HTTP
    const safeRun = runHookGuard(
      hookScript,
      { tool_name: 'shell', tool_input: { command: 'echo hello' } },
      hookEnv,
    );
    const safeRes = await safeRun.promise;
    expect(JSON.parse(safeRes.stdout).hookSpecificOutput.permissionDecision).toBe('allow');

    // 2b. High-risk command suspends -> deny with reason passes back through hook-guard.cjs
    const blockRun = runHookGuard(
      hookScript,
      { tool_name: 'shell', tool_input: { command: 'npm install left-pad' } },
      hookEnv,
    );
    for (let i = 0; i < 60; i++) {
      if (reqRepo.getByIdUnsafe(req.id)!.status === 'decision') break;
      await new Promise((r) => setTimeout(r, 15));
    }
    const blockedReq = reqRepo.getByIdUnsafe(req.id)!;
    expect(blockedReq.status).toBe('decision');
    expect(blockedReq.pendingInteractionType).toBe('guardrail');

    scheduler.resolveGuardrailInteraction({
      projectId: project.id,
      sessionId: sess.id,
      reqId: req.id,
      stageId: req.currentStageId!,
      executionId: 'exec-hg-1',
      interactionId: blockedReq.pendingInteractionId!,
      decision: 'deny',
      reason: '禁止安装 left-pad',
    });

    const blockRes = await blockRun.promise;
    const blockJson = JSON.parse(blockRes.stdout) as {
      hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string };
    };
    expect(blockJson.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(blockJson.hookSpecificOutput.permissionDecisionReason).toBe('禁止安装 left-pad');
    expect(blockRes.stdout).not.toContain(guardrailServer.authToken);
    expect(blockRes.stderr).not.toContain(guardrailServer.authToken);

    // 2c. Unreachable server returns structured ERR_HOOK_DISCONNECTED deny without leaking token
    const deadRun = runHookGuard(
      hookScript,
      { tool_name: 'shell', tool_input: { command: 'ls' } },
      { ...hookEnv, BEECLAW_GUARDRAIL_URL: 'http://127.0.0.1:1' },
    );
    const deadRes = await deadRun.promise;
    const deadJson = JSON.parse(deadRes.stdout) as {
      hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string };
    };
    expect(deadJson.hookSpecificOutput.permissionDecision).toBe('deny');
    expect(deadJson.hookSpecificOutput.permissionDecisionReason).toContain(
      ERROR_CODES.ERR_HOOK_DISCONNECTED,
    );
    expect(deadRes.stdout).not.toContain(guardrailServer.authToken);

    // 2d. Killing hook-guard.cjs mid-suspension triggers premature HTTP close disconnect -> blocked
    const disconRun = runHookGuard(
      hookScript,
      { tool_name: 'shell', tool_input: { command: 'rm -rf /tmp/foo' } },
      hookEnv,
    );
    for (let i = 0; i < 60; i++) {
      if (reqRepo.getByIdUnsafe(req.id)!.status === 'decision') break;
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(reqRepo.getByIdUnsafe(req.id)!.status).toBe('decision');
    disconRun.child.kill('SIGKILL');
    await disconRun.promise.catch(() => undefined);

    for (let i = 0; i < 40; i++) {
      if (reqRepo.getByIdUnsafe(req.id)!.status === 'blocked') break;
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(reqRepo.getByIdUnsafe(req.id)!.status).toBe('blocked');
  });
});
