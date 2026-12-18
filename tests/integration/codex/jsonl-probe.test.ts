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
import { ProjectRepository } from '../../../src/main/db/repositories/project-repository';
import { RequirementRepository } from '../../../src/main/db/repositories/requirement-repository';
import { RoleRepository } from '../../../src/main/db/repositories/role-repository';
import { SessionRepository } from '../../../src/main/db/repositories/session-repository';
import { StageRepository } from '../../../src/main/db/repositories/stage-repository';
import type { AgentEvent } from '../../../src/main/engine/agent-adapter';
import { CodexAdapter } from '../../../src/main/engine/codex-adapter';
import {
  ROUTER_DISABLED_CODEX_FEATURES,
  buildCodexExecArgs,
  buildSanitizedCodexEnv,
  parseCodexJsonlLine,
  redactSecrets,
} from '../../../src/main/engine/codex-process-runner';
import { GuardrailHookServer } from '../../../src/main/guardrail/guardrail-hook-server';
import { PendingGuardrailRegistry } from '../../../src/main/guardrail/mock-guardrail-handle';
import { ActiveProcessRegistry } from '../../../src/main/guardrail/process-tree-killer';
import { LocalHttpMcpBridge } from '../../../src/main/mcp/local-http-mcp-bridge';
import { RouterToolsService } from '../../../src/main/mcp/router-tools';
import { WorkerToolsService } from '../../../src/main/mcp/worker-tools';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('integration/codex jsonl probe, security args, and host isolation', () => {
  it('parses Codex JSONL schema into AgentEvent sequence and redacts secrets', () => {
    expect(parseCodexJsonlLine('not json at all')).toBeNull();

    const th = parseCodexJsonlLine(JSON.stringify({ type: 'thread.started', thread_id: 'th-abc' }));
    expect(th?.events).toEqual([{ type: 'thread.started', threadId: 'th-abc' }]);

    const reason = parseCodexJsonlLine(
      JSON.stringify({
        type: 'item.completed',
        item: { id: 'it-1', type: 'reasoning', text: 'Inspecting files' },
      }),
    );
    expect(reason?.events).toEqual([{ type: 'thinking.delta', text: 'Inspecting files' }]);

    const cmdStart = parseCodexJsonlLine(
      JSON.stringify({
        type: 'item.started',
        item: { id: 'it-2', type: 'command_execution', command: 'npm test' },
      }),
    );
    expect(cmdStart?.events).toEqual([
      { type: 'command.started', itemId: 'it-2', command: 'npm test' },
    ]);

    const cmdDone = parseCodexJsonlLine(
      JSON.stringify({
        type: 'item.completed',
        item: {
          id: 'it-2',
          type: 'command_execution',
          command: 'npm test',
          exit_code: 0,
          aggregated_output: '36 passed',
        },
      }),
    );
    expect(cmdDone?.events).toEqual([
      {
        type: 'command.completed',
        itemId: 'it-2',
        command: 'npm test',
        exitCode: 0,
        output: '36 passed',
      },
    ]);

    const mcpDecision = parseCodexJsonlLine(
      JSON.stringify({
        type: 'item.completed',
        item: {
          id: 'it-3',
          type: 'mcp_tool_call',
          server: 'beeclaw',
          tool: 'ask_decision',
          status: 'completed',
          result: { structuredContent: { status: 'suspended_for_user_input', interactionId: 'dec-1' } },
        },
      }),
    );
    expect(mcpDecision?.suspendedForDecision).toBe(true);

    const msg = parseCodexJsonlLine(
      JSON.stringify({
        type: 'item.completed',
        item: { id: 'it-4', type: 'agent_message', text: 'Done!' },
      }),
    );
    expect(msg?.finalResponseText).toBe('Done!');

    const usageKnown = parseCodexJsonlLine(
      JSON.stringify({
        type: 'turn.completed',
        usage: {
          input_tokens: 1200,
          cached_input_tokens: 200,
          cache_write_input_tokens: 0,
          output_tokens: 300,
          reasoning_output_tokens: 100,
        },
      }),
      'gpt-5-codex',
    );
    expect(usageKnown?.usage?.totalTokens).toBe(1500);
    expect(usageKnown?.usage?.contextWindow).toBe(200_000);
    expect(usageKnown?.usage?.contextPercent).toBe(1);

    const usageUnknown = parseCodexJsonlLine(
      JSON.stringify({
        type: 'turn.completed',
        usage: { input_tokens: 100, output_tokens: 50 },
      }),
      'custom-local-model',
    );
    expect(usageUnknown?.usage?.contextWindow).toBeNull();
    expect(usageUnknown?.usage?.contextPercent).toBeNull();

    const redacted = redactSecrets(
      'Authorization: Bearer abc.def.ghi sk-testsecret123456 BEECLAW_MCP_TOKEN=secret999',
    );
    expect(redacted).not.toContain('abc.def.ghi');
    expect(redacted).not.toContain('sk-testsecret123456');
    expect(redacted).not.toContain('secret999');
  });

  it('builds 0.172.0-compliant CLI args, streams events, redacts stderr, and leaves source ~/.codex files untouched', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beeclaw-codex-jsonl-'));
    tempDirs.push(tmpDir);

    const fakeCodexHome = path.join(tmpDir, 'host-codex');
    fs.mkdirSync(fakeCodexHome, { recursive: true });
    const configPath = path.join(fakeCodexHome, 'config.toml');
    const authPath = path.join(fakeCodexHome, 'auth.json');
    fs.writeFileSync(configPath, 'model = "gpt-5-codex"\n');
    fs.writeFileSync(authPath, '{"tokens":{"access_token":"never-read"}}\n');

    const configShaBefore = createHash('sha256').update(fs.readFileSync(configPath)).digest('hex');
    const authShaBefore = createHash('sha256').update(fs.readFileSync(authPath)).digest('hex');
    const configMtimeBefore = fs.statSync(configPath).mtimeMs;
    const authMtimeBefore = fs.statSync(authPath).mtimeMs;

    const capturedMetaPath = path.join(tmpDir, 'captured.json');
    const fakeCli = path.join(tmpDir, 'fake-codex.cjs');
    fs.writeFileSync(
      fakeCli,
      `#!${process.execPath}
'use strict';
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') {
  process.stdout.write('codex-cli 0.172.0\\n');
  process.exit(0);
}
let stdinText = '';
process.stdin.on('data', (c) => { stdinText += String(c); });
process.stdin.on('end', () => {
  fs.writeFileSync(${JSON.stringify(capturedMetaPath)}, JSON.stringify({
    args,
    stdinText,
    codexHome: process.env.CODEX_HOME || null,
    hasOpenAiKey: Object.prototype.hasOwnProperty.call(process.env, 'OPENAI_API_KEY'),
    hasCodexKey: Object.prototype.hasOwnProperty.call(process.env, 'CODEX_API_KEY'),
    mcpToken: process.env.BEECLAW_MCP_TOKEN || null,
    turnId: process.env.BEECLAW_TURN_ID || null,
  }));
  process.stderr.write('warn Bearer fake_secret_tok sk-fake123456789\\n');
  process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'th-live-sim' }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'r1', type: 'reasoning', text: 'Plan' } }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'All good' } }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 500, output_tokens: 120 } }) + '\\n');
});
`,
      { mode: 0o755 },
    );

    const db = openDatabase(':memory:');
    runMigrations(db, { dbPath: ':memory:' });
    const settingsRepo = new AppSettingsRepository(db);
    settingsRepo.updatePartial({ codexPathOverride: fakeCli });
    const projectRepo = new ProjectRepository(db);
    const roleRepo = new RoleRepository(db);
    const sessionRepo = new SessionRepository(db);
    const reqRepo = new RequirementRepository(db);
    const stageRepo = new StageRepository(db);
    const guardrailRepo = new GuardrailRepository(db);
    const idemRepo = new McpIdempotencyRepository(db);

    const bridge = new LocalHttpMcpBridge(
      new RouterToolsService(
        db,
        settingsRepo,
        projectRepo,
        roleRepo,
        sessionRepo,
        reqRepo,
        stageRepo,
        idemRepo,
      ),
      new WorkerToolsService(db, reqRepo, stageRepo, idemRepo),
    );
    const hookServer = new GuardrailHookServer(
      projectRepo,
      reqRepo,
      stageRepo,
      guardrailRepo,
      new PendingGuardrailRegistry(),
    );
    const adapter = new CodexAdapter(
      settingsRepo,
      tmpDir,
      bridge,
      hookServer,
      new ActiveProcessRegistry(),
      {
        appRoot: process.cwd(),
        sourceCodexDir: fakeCodexHome,
        hookGuardScriptPath: path.resolve(process.cwd(), 'resources/hook-guard.cjs'),
      },
    );

    const workDir = path.join(tmpDir, 'repo');
    fs.mkdirSync(workDir, { recursive: true });

    const seenEvents: AgentEvent[] = [];
    const oldOpenAi = process.env.OPENAI_API_KEY;
    const oldCodexKey = process.env.CODEX_API_KEY;
    process.env.OPENAI_API_KEY = 'sk-parent-leak-test';
    process.env.CODEX_API_KEY = 'sk-parent-codex-leak';

    try {
      const handle = adapter.runTurn(
        {
          mode: 'worker',
          workingDirectory: workDir,
          model: 'gpt-5-codex',
          reasoningEffort: 'medium',
          accessMode: 'write',
          networkAccessEnabled: false,
          mcpServerUrl: 'http://127.0.0.1:45555/mcp/worker/stg-1',
          guardrailSocketUrl: 'http://127.0.0.1:45556',
          envTags: { BEECLAW_STAGE_ID: 'stg-1', BEECLAW_EXECUTION_ID: 'exec-1' },
        },
        { text: 'Implement feature X', images: ['/tmp/shot.png'] },
        (ev) => seenEvents.push(ev),
      );
      const result = await handle.completion;
      expect(result.threadId).toBe('th-live-sim');
      expect(result.finalResponse).toBe('All good');
      expect(result.usage?.totalTokens).toBe(620);
      expect(seenEvents.map((e) => e.type)).toEqual([
        'thread.started',
        'thinking.delta',
        'message.completed',
        'usage.reported',
      ]);
    } finally {
      if (oldOpenAi === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = oldOpenAi;
      if (oldCodexKey === undefined) delete process.env.CODEX_API_KEY;
      else process.env.CODEX_API_KEY = oldCodexKey;
    }

    const captured = JSON.parse(fs.readFileSync(capturedMetaPath, 'utf8')) as {
      args: string[];
      stdinText: string;
      codexHome: string;
      hasOpenAiKey: boolean;
      hasCodexKey: boolean;
      mcpToken: string;
      turnId: string;
    };

    expect(captured.hasOpenAiKey).toBe(false);
    expect(captured.hasCodexKey).toBe(false);
    expect(captured.stdinText).toBe('Implement feature X');
    expect(captured.codexHome).toBe(path.join(tmpDir, 'codex-home-worker'));
    expect(captured.mcpToken).toBe(bridge.authToken);
    expect(captured.turnId).toMatch(/^codex-/);
    expect(captured.args).toContain('--json');
    expect(captured.args).not.toContain('--experimental-json');
    expect(captured.args).toContain('--dangerously-bypass-hook-trust');
    expect(captured.args).toContain('--sandbox');
    expect(captured.args).toContain('workspace-write');
    expect(captured.args).toContain('mcp_servers.beeclaw.default_tools_approval_mode="approve"');
    expect(captured.args).toContain('mcp_servers.beeclaw.bearer_token_env_var="BEECLAW_MCP_TOKEN"');
    expect(captured.args).toContain('--skip-git-repo-check');
    expect(captured.args).toContain('/tmp/shot.png');

    // Router read-only check must NOT enable hook trust or workspace-write, disables built-in tools/features while keeping view_image & user config
    const routerArgs = buildCodexExecArgs(
      {
        mode: 'router',
        workingDirectory: workDir,
        accessMode: 'read-only',
        networkAccessEnabled: false,
        ephemeral: true,
      },
      { text: 'plan', images: ['/tmp/router-shot.png'] },
    );
    expect(routerArgs).toContain('read-only');
    expect(routerArgs).toContain('model_reasoning_summary="auto"');
    expect(routerArgs).toContain('--skip-git-repo-check');
    expect(routerArgs).toContain('--ephemeral');
    expect(routerArgs).toContain('/tmp/router-shot.png');
    expect(routerArgs).not.toContain('--dangerously-bypass-hook-trust');
    expect(routerArgs).not.toContain('workspace-write');
    expect(routerArgs).not.toContain('--ignore-user-config');
    for (const feature of ROUTER_DISABLED_CODEX_FEATURES) {
      const idx = routerArgs.indexOf(feature);
      expect(idx).toBeGreaterThan(0);
      expect(routerArgs[idx - 1]).toBe('--disable');
    }
    expect(routerArgs).not.toContain('view_image');

    const resumedRouterArgs = buildCodexExecArgs(
      {
        mode: 'router',
        workingDirectory: workDir,
        accessMode: 'read-only',
        networkAccessEnabled: false,
        ephemeral: true,
      },
      { text: 'continue', resumeThreadId: 'th-router-1' },
    );
    expect(resumedRouterArgs).toContain('--skip-git-repo-check');
    expect(resumedRouterArgs).not.toContain('--ephemeral');
    expect(captured.args).not.toContain('--ephemeral');
    expect(captured.args).not.toContain('shell_tool');

    // Incremental item.updated reasoning summaries & reasoning_content_delta parsing
    const updatedSummary = parseCodexJsonlLine(
      JSON.stringify({
        type: 'item.updated',
        item: { id: 'rs-1', type: 'reasoning', summary: [{ text: 'Step 1' }, { text: 'Step 2' }] },
      }),
    );
    expect(updatedSummary?.events).toEqual([{ type: 'thinking.delta', text: 'Step 1\nStep 2' }]);
    expect(updatedSummary?.reasoningItem).toEqual({
      itemId: 'rs-1',
      text: 'Step 1\nStep 2',
      isCompleted: false,
    });

    const contentDelta = parseCodexJsonlLine(
      JSON.stringify({ type: 'reasoning_content_delta', delta: 'Evaluating roles' }),
    );
    expect(contentDelta?.events).toEqual([{ type: 'thinking.delta', text: 'Evaluating roles' }]);

    // Assert source ~/.codex config.toml & auth.json are completely untouched
    expect(createHash('sha256').update(fs.readFileSync(configPath)).digest('hex')).toBe(configShaBefore);
    expect(createHash('sha256').update(fs.readFileSync(authPath)).digest('hex')).toBe(authShaBefore);
    expect(fs.statSync(configPath).mtimeMs).toBe(configMtimeBefore);
    expect(fs.statSync(authPath).mtimeMs).toBe(authMtimeBefore);

    // Unified turnId from config.meta.executionId & host env var sanitization
    const sanitized = buildSanitizedCodexEnv({
      baseEnv: {
        PATH: '/usr/bin',
        OPENAI_API_KEY: 'sk-leak',
        CODEX_API_KEY: 'sk-leak2',
        npm_package_name: 'beeclaw',
        npm_config_local_prefix: '/Users/demo/BeeClaw',
        INIT_CWD: '/Users/demo/BeeClaw',
        ELECTRON_EXEC_PATH: '/Applications/Electron',
        ELECTRON_RUN_AS_NODE: '1',
      },
      managedCodexHome: '/tmp/codex-worker',
      turnId: 'exec-unified-123',
    });
    expect(sanitized.OPENAI_API_KEY).toBeUndefined();
    expect(sanitized.CODEX_API_KEY).toBeUndefined();
    expect(sanitized.npm_package_name).toBeUndefined();
    expect(sanitized.npm_config_local_prefix).toBeUndefined();
    expect(sanitized.INIT_CWD).toBeUndefined();
    expect(sanitized.ELECTRON_EXEC_PATH).toBeUndefined();
    expect(sanitized.ELECTRON_RUN_AS_NODE).toBeUndefined();
    expect(sanitized.BEECLAW_TURN_ID).toBe('exec-unified-123');

    const unifiedHandle = adapter.runTurn(
      {
        mode: 'worker',
        workingDirectory: workDir,
        accessMode: 'write',
        networkAccessEnabled: false,
        meta: { executionId: 'exec-unified-123' },
      },
      { text: 'Unified turnId check' },
      () => undefined,
    );
    await unifiedHandle.completion;
    const unifiedCaptured = JSON.parse(fs.readFileSync(capturedMetaPath, 'utf8')) as {
      turnId: string;
    };
    expect(unifiedCaptured.turnId).toBe('exec-unified-123');

    // Streaming router deduplication across item.updated -> item.completed -> next reasoning item
    fs.writeFileSync(
      fakeCli,
      `#!${process.execPath}
'use strict';
let stdin = '';
process.stdin.on('data', (d) => { stdin += String(d); });
process.stdin.on('end', () => {
  process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'th-router-stream' }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'item.updated', item: { id: 'r1', type: 'reasoning', text: 'Inspecting ' } }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'item.updated', item: { id: 'r1', type: 'reasoning', text: 'Inspecting roles' } }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'r1', type: 'reasoning', text: 'Inspecting roles' } }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'r2', type: 'reasoning', summary: [{ text: 'Sending confirm card' }] } }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'Planned' } }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 20 } }) + '\\n');
});
`,
      { mode: 0o755 },
    );
    const routerEvents: AgentEvent[] = [];
    const routerHandle = adapter.runTurn(
      {
        mode: 'router',
        workingDirectory: workDir,
        accessMode: 'read-only',
        networkAccessEnabled: false,
      },
      { text: 'Plan workflow' },
      (ev) => routerEvents.push(ev),
    );
    await routerHandle.completion;
    const thinkingTexts = routerEvents
      .filter((e): e is Extract<AgentEvent, { type: 'thinking.delta' }> => e.type === 'thinking.delta')
      .map((e) => e.text);
    expect(thinkingTexts.join('')).toBe('Inspecting roles\nSending confirm card');

    db.close();
  });
});
