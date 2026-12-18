import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../../../src/main/db/database';
import { runMigrations } from '../../../src/main/db/migration-runner';
import { AppSettingsRepository } from '../../../src/main/db/repositories/app-settings-repository';
import { GuardrailRepository } from '../../../src/main/db/repositories/guardrail-repository';
import { McpIdempotencyRepository } from '../../../src/main/db/repositories/mcp-idempotency-repository';
import { ProjectRepository } from '../../../src/main/db/repositories/project-repository';
import { RequirementRepository } from '../../../src/main/db/repositories/requirement-repository';
import { RoleRepository } from '../../../src/main/db/repositories/role-repository';
import { SessionRepository } from '../../../src/main/db/repositories/session-repository';
import { StageRepository } from '../../../src/main/db/repositories/stage-repository';
import { CodexAdapter } from '../../../src/main/engine/codex-adapter';
import { MockAdapter } from '../../../src/main/engine/mock-adapter';
import {
  buildSanitizedCodexEnv,
  isVersionAtLeast,
  parseCodexVersion,
  probeCodexAccount,
  probeCodexVersion,
  resolveCodexBinary,
  stripApiKeyEnvVars,
} from '../../../src/main/engine/codex-process-runner';
import { GuardrailHookServer } from '../../../src/main/guardrail/guardrail-hook-server';
import { PendingGuardrailRegistry } from '../../../src/main/guardrail/mock-guardrail-handle';
import { ActiveProcessRegistry } from '../../../src/main/guardrail/process-tree-killer';
import { LocalHttpMcpBridge } from '../../../src/main/mcp/local-http-mcp-bridge';
import { RouterToolsService } from '../../../src/main/mcp/router-tools';
import { WorkerToolsService } from '../../../src/main/mcp/worker-tools';
import { ERROR_CODES, MIN_CODEX_VERSION } from '../../../src/shared/constants';

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('integration/codex version probe & binary resolution', () => {
  it('verifies pinned @openai/codex@0.172.0 binary, --version parsing, and API key stripping', async () => {
    const pkgJson = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), 'package.json'), 'utf8'),
    ) as { dependencies?: Record<string, string> };
    expect(pkgJson.dependencies?.['@openai/codex']).toBe(MIN_CODEX_VERSION);

    const resolution = resolveCodexBinary({ appRoot: process.cwd() });
    expect(resolution.ok).toBe(true);
    expect(resolution.executablePath).toBeTruthy();

    const versionCheck = await probeCodexVersion(resolution.executablePath!);
    expect(versionCheck.supported).toBe(true);
    expect(versionCheck.version).toBe(MIN_CODEX_VERSION);
    expect(parseCodexVersion('codex-cli 0.172.0')).toBe('0.172.0');
    expect(isVersionAtLeast('0.172.0', '0.172.0')).toBe(true);
    expect(isVersionAtLeast('0.171.9', '0.172.0')).toBe(false);
    expect(isVersionAtLeast('0.173.0', '0.172.0')).toBe(true);

    // Ensure OPENAI_API_KEY and CODEX_API_KEY are completely purged from child env
    const stripped = stripApiKeyEnvVars({
      PATH: '/usr/bin',
      OPENAI_API_KEY: 'sk-secret-1',
      CODEX_API_KEY: 'sk-secret-2',
      openai_api_key: 'sk-secret-3',
      HOME: '/tmp/home',
    });
    expect(stripped.OPENAI_API_KEY).toBeUndefined();
    expect(stripped.CODEX_API_KEY).toBeUndefined();
    expect(stripped.openai_api_key).toBeUndefined();
    expect(stripped.HOME).toBe('/tmp/home');

    const sanitized = buildSanitizedCodexEnv({
      baseEnv: {
        PATH: process.env.PATH,
        OPENAI_API_KEY: 'sk-must-not-exist',
        CODEX_API_KEY: 'sk-must-not-exist-2',
      },
      managedCodexHome: '/tmp/managed-codex-home',
      turnId: 'turn-123',
      mcpToken: 'mcp-tok',
      guardrailUrl: 'http://127.0.0.1:9999',
      guardrailToken: 'grd-tok',
      envTags: {
        BEECLAW_REQ_ID: '7',
        OPENAI_API_KEY: 'sk-bypass-attempt',
      },
    });
    expect(sanitized.OPENAI_API_KEY).toBeUndefined();
    expect(sanitized.CODEX_API_KEY).toBeUndefined();
    expect(sanitized.CODEX_HOME).toBe('/tmp/managed-codex-home');
    expect(sanitized.BEECLAW_TURN_ID).toBe('turn-123');
    expect(sanitized.BEECLAW_MCP_TOKEN).toBe('mcp-tok');
    expect(sanitized.BEECLAW_REQ_ID).toBe('7');

    // Run real bundled binary `login status` read-only with keys removed (sanity exit check)
    let loginStdout = '';
    try {
      const res = await execFileAsync(resolution.executablePath!, ['login', 'status'], {
        env: stripApiKeyEnvVars(process.env),
        timeout: 5000,
      });
      loginStdout = `${res.stdout}\n${res.stderr}`.trim();
    } catch (error) {
      const errObj = error as { stdout?: string; stderr?: string };
      loginStdout = `${errObj.stdout ?? ''}\n${errObj.stderr ?? ''}`.trim();
    }
    expect(loginStdout.length).toBeGreaterThan(0);
  });

  it('enforces >= 0.172.0 version gate and missing path error for codexPathOverride', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beeclaw-codex-ver-'));
    tempDirs.push(tmpDir);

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
    const hookServer = new GuardrailHookServer(
      projectRepo,
      reqRepo,
      stageRepo,
      guardrailRepo,
      new PendingGuardrailRegistry(),
    );
    const registry = new ActiveProcessRegistry();

    const fakeCodexHome = path.join(tmpDir, 'host-codex');
    fs.mkdirSync(fakeCodexHome, { recursive: true });
    fs.writeFileSync(path.join(fakeCodexHome, 'config.toml'), 'model = "gpt-5-codex"\n');

    const adapter = new CodexAdapter(settingsRepo, tmpDir, bridge, hookServer, registry, {
      appRoot: process.cwd(),
      sourceCodexDir: fakeCodexHome,
    });

    // 1. Missing codexPathOverride -> ERR_CODEX_NOT_FOUND
    settingsRepo.updatePartial({ codexPathOverride: path.join(tmpDir, 'missing-codex') });
    const missingAvail = await adapter.detectAvailability();
    expect(missingAvail.available).toBe(false);
    expect(missingAvail.errorCode).toBe(ERROR_CODES.ERR_CODEX_NOT_FOUND);

    // 2. Old version override (< 0.172.0) -> ERR_CODEX_VERSION_UNSUPPORTED in BOTH detect and runTurn
    const oldBin = path.join(tmpDir, 'codex-old');
    fs.writeFileSync(oldBin, '#!/bin/sh\necho "codex-cli 0.160.0"\n', { mode: 0o755 });
    settingsRepo.updatePartial({ codexPathOverride: oldBin });

    const oldAvail = await adapter.detectAvailability();
    expect(oldAvail.available).toBe(false);
    expect(oldAvail.version).toBe('0.160.0');
    expect(oldAvail.errorCode).toBe(ERROR_CODES.ERR_CODEX_VERSION_UNSUPPORTED);

    const workDir = path.join(tmpDir, 'work');
    fs.mkdirSync(workDir, { recursive: true });
    const events: string[] = [];
    const handle = adapter.runTurn(
      {
        mode: 'router',
        workingDirectory: workDir,
        accessMode: 'read-only',
        networkAccessEnabled: false,
      },
      { text: 'hello' },
      (ev) => events.push(ev.type),
    );
    const turnRes = await handle.completion;
    expect(turnRes.errorMessage).toContain(ERROR_CODES.ERR_CODEX_VERSION_UNSUPPORTED);
    expect(events).toContain('turn.failed');

    // 3. Valid override (>= 0.172.0) with logged in output -> ready
    const validBin = path.join(tmpDir, 'codex-ok');
    fs.writeFileSync(
      validBin,
      [
        '#!/bin/sh',
        'if [ "$1" = "--version" ]; then echo "codex-cli 0.172.1"; exit 0; fi',
        'if [ "$1" = "login" ]; then echo "Logged in using ChatGPT subscription"; exit 0; fi',
      ].join('\n'),
      { mode: 0o755 },
    );
    settingsRepo.updatePartial({ codexPathOverride: validBin });

    const okAvail = await adapter.detectAvailability();
    expect(okAvail.available).toBe(true);
    expect(okAvail.loggedIn).toBe(true);
    expect(okAvail.version).toBe('0.172.1');
    expect(okAvail.errorCode).toBeNull();

    db.close();
  });

  it('fetches dynamic model catalogs & per-model reasoning efforts from MockAdapter and bundled Codex CLI', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beeclaw-codex-models-'));
    tempDirs.push(tmpDir);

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
    const hookServer = new GuardrailHookServer(
      projectRepo,
      reqRepo,
      stageRepo,
      guardrailRepo,
      new PendingGuardrailRegistry(),
    );
    const registry = new ActiveProcessRegistry();

    try {
      const mockAdapter = new MockAdapter(bridge, hookServer);
      const mockCatalog = await mockAdapter.listModels();
      expect(mockCatalog.engine).toBe('mock');
      expect(mockCatalog.available).toBe(true);
      expect(mockCatalog.models.map((m) => m.id)).toEqual([
        'mock-router',
        'mock-worker',
        'mock-fast',
      ]);
      const fastModel = mockCatalog.models.find((m) => m.id === 'mock-fast');
      expect(fastModel?.supportedReasoningEfforts).toEqual([]);
      expect(fastModel?.defaultReasoningEffort).toBeNull();

      // Point sourceCodexDir to a non-existent folder to confirm isolated empty probe home works cleanly
      const codexAdapter = new CodexAdapter(settingsRepo, tmpDir, bridge, hookServer, registry, {
        appRoot: process.cwd(),
        sourceCodexDir: path.join(tmpDir, 'nonexistent-codex-home'),
      });
      const codexCatalog = await codexAdapter.listModels();
      expect(codexCatalog.engine).toBe('codex');
      expect(codexCatalog.available).toBe(true);
      expect(codexCatalog.errorMessage).toBeNull();
      expect(codexCatalog.models.length).toBeGreaterThan(0);
      expect(codexCatalog.models.some((m) => m.supportedReasoningEfforts.length > 0)).toBe(true);
    } finally {
      db.close();
    }
  });

  it('falls back to codex app-server account/read when codex login status reports Not logged in (supports requires_openai_auth=false custom providers)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beeclaw-codex-auth-'));
    tempDirs.push(tmpDir);

    const binary = resolveCodexBinary({ appRoot: process.cwd() });
    expect(binary.ok).toBe(true);
    if (!binary.executablePath) return;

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
    const hookServer = new GuardrailHookServer(
      projectRepo,
      reqRepo,
      stageRepo,
      guardrailRepo,
      new PendingGuardrailRegistry(),
    );
    const registry = new ActiveProcessRegistry();

    try {
      // Case 1: Empty host codex home -> requiresOpenaiAuth=true, loggedIn=false
      const emptyHostHome = path.join(tmpDir, 'empty-host-codex');
      fs.mkdirSync(emptyHostHome, { recursive: true });

      const emptyAccount = await probeCodexAccount({
        executablePath: binary.executablePath,
        codexHome: emptyHostHome,
      });
      expect(emptyAccount.requiresOpenaiAuth).toBe(true);
      expect(emptyAccount.loggedIn).toBe(false);

      const emptyAdapter = new CodexAdapter(
        settingsRepo,
        path.join(tmpDir, 'ud-empty'),
        bridge,
        hookServer,
        registry,
        {
          appRoot: process.cwd(),
          sourceCodexDir: emptyHostHome,
        },
      );
      const emptyAvail = await emptyAdapter.detectAvailability();
      expect(emptyAvail.available).toBe(true);
      expect(emptyAvail.loggedIn).toBe(false);
      expect(emptyAvail.errorCode).toBe(ERROR_CODES.ERR_CODEX_AUTH_INVALID);

      // Case 2: Host codex home configured with a custom provider (requires_openai_auth = false)
      const customProviderHome = path.join(tmpDir, 'custom-provider-codex');
      fs.mkdirSync(customProviderHome, { recursive: true });
      fs.writeFileSync(
        path.join(customProviderHome, 'config.toml'),
        [
          'model_provider = "custom_proxy"',
          '',
          '[model_providers.custom_proxy]',
          'name = "Custom Proxy"',
          'base_url = "http://127.0.0.1:9999/v1"',
          'wire_api = "responses"',
          'requires_openai_auth = false',
        ].join('\n'),
      );

      const customAdapter = new CodexAdapter(
        settingsRepo,
        path.join(tmpDir, 'ud-custom'),
        bridge,
        hookServer,
        registry,
        {
          appRoot: process.cwd(),
          sourceCodexDir: customProviderHome,
        },
      );
      const customAvail = await customAdapter.detectAvailability();
      expect(customAvail.available).toBe(true);
      expect(customAvail.loggedIn).toBe(true);
      expect(customAvail.errorCode).toBeNull();
      expect(customAvail.message).toContain('免 OpenAI 登录');
    } finally {
      db.close();
    }
  });
});
