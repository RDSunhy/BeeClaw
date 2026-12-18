import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AppLogger, resolvePlatformLogsDir } from '@main/logging/app-logger';
import { redactText, redactValue, summarizeAllowedEnvKeys } from '@main/logging/redaction';

describe('Phase 3 AppLogger & Redaction (REL-06 / D71)', () => {
  const cleanupDirs: string[] = [];

  afterEach(() => {
    for (const dir of cleanupDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('redacts sk- keys, Bearer tokens, env assignments, and secret JSON properties while preserving token counters', () => {
    const raw =
      'OPENAI_API_KEY=sk-proj-abc123456789 Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig {"password":"pw-secret","apiKey":"secret-val"}';
    const cleaned = redactText(raw);

    expect(cleaned).not.toContain('sk-proj-abc123456789');
    expect(cleaned).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(cleaned).not.toContain('pw-secret');
    expect(cleaned).not.toContain('secret-val');
    expect(cleaned).toContain('OPENAI_API_KEY=[REDACTED]');
    expect(cleaned).toContain('Bearer [REDACTED]');

    const obj: Record<string, unknown> = {
      apiKey: 'secret-123',
      accessToken: 'tok-xyz',
      sessionTotalTokens: 4200,
      nested: { msg: 'token sk-live-9876543210 failed' },
    };
    obj.self = obj;

    const redacted = redactValue(obj) as Record<string, unknown>;
    expect(redacted.apiKey).toBe('[REDACTED]');
    expect(redacted.accessToken).toBe('[REDACTED]');
    expect(redacted.sessionTotalTokens).toBe(4200);
    expect((redacted.nested as { msg: string }).msg).toBe('token sk-[REDACTED] failed');
    expect(redacted.self).toBe('[Circular]');
  });

  it('summarizeAllowedEnvKeys returns only safe key names without secrets or values', () => {
    const keys = summarizeAllowedEnvKeys({
      PATH: '/usr/bin',
      CODEX_HOME: '/tmp/codex',
      OPENAI_API_KEY: 'sk-should-never-appear',
      CODEX_API_KEY: 'sk-also-hidden',
      BEECLAW_MCP_TOKEN: 'mcp-secret',
      CUSTOM_SECRET_VALUE: 'nope',
    });

    expect(keys).toEqual(['CODEX_HOME', 'PATH']);
    expect(keys.join(',')).not.toContain('API_KEY');
    expect(keys.join(',')).not.toContain('TOKEN');
    expect(keys.join(',')).not.toContain('SECRET');
  });

  it('resolves platform logs directories correctly for macOS, Windows, and custom userData overrides', () => {
    expect(
      resolvePlatformLogsDir({
        platform: 'darwin',
        userDataDir: '/Users/demo/Library/Application Support/BeeClaw',
        electronLogsDir: '/Users/demo/Library/Logs/BeeClaw',
        hasCustomUserDataDir: false,
      }),
    ).toBe('/Users/demo/Library/Logs/BeeClaw');

    expect(
      resolvePlatformLogsDir({
        platform: 'win32',
        userDataDir: 'C:\\Users\\demo\\AppData\\Roaming\\BeeClaw',
        electronLogsDir: 'C:\\Users\\demo\\AppData\\Roaming\\BeeClaw\\logs',
        hasCustomUserDataDir: false,
      }),
    ).toBe(path.join('C:\\Users\\demo\\AppData\\Roaming\\BeeClaw', 'logs'));

    expect(
      resolvePlatformLogsDir({
        platform: 'darwin',
        userDataDir: '/tmp/test-user-data',
        electronLogsDir: '/Users/demo/Library/Logs/BeeClaw',
        hasCustomUserDataDir: true,
      }),
    ).toBe(path.join('/tmp/test-user-data', 'logs'));
  });

  it('writes 3-channel JSONL files, toggles INFO/DEBUG dynamically, rotates oversized files, and prunes expired logs', () => {
    const logsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beeclaw-logs-test-'));
    cleanupDirs.push(logsDir);

    const logger = new AppLogger({
      logsDir,
      level: 'INFO',
      maxFileBytes: 420,
      maxBackups: 2,
    });

    logger.debug('app', 'debug.skipped', 'should not appear at INFO');
    logger.logApp('app.boot', 'Started app with key sk-secret-123456789');
    logger.logRouter('router.done', 'Completed turn with Bearer abc.def.ghi', {
      sessionId: 'sess-1',
    });
    logger.logWorker({
      reqId: 7,
      stageId: 'stg-1',
      roleSlug: 'role-dev',
      event: 'hook.pre_tool_use',
      msg: 'Command env OPENAI_API_KEY=sk-top-secret-9999 blocked',
      meta: { secretToken: 'hidden-secret', command: 'git push' },
    });

    const appFile = logger.resolveLogFilePath({ channel: 'app' });
    const routerFile = logger.resolveLogFilePath({ channel: 'router' });
    const workerFile = logger.resolveLogFilePath({
      channel: 'worker',
      reqId: 7,
      roleSlug: 'role-dev',
    });

    expect(fs.existsSync(appFile)).toBe(true);
    expect(fs.existsSync(routerFile)).toBe(true);
    expect(fs.existsSync(workerFile)).toBe(true);

    const appLines = fs
      .readFileSync(appFile, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(appLines).toHaveLength(1);
    expect(appLines[0].msg).toContain('sk-[REDACTED]');

    // Toggle to DEBUG dynamically
    logger.setLevel('DEBUG');
    logger.debug('app', 'debug.visible', 'visible after DEBUG enabled');
    expect(fs.readFileSync(appFile, 'utf8')).toContain('debug.visible');

    // Trigger rotation on app channel (> 420 bytes)
    for (let i = 0; i < 6; i += 1) {
      logger.logApp('app.bulk', `rotation-line-${i}-${'x'.repeat(80)}`);
    }
    expect(fs.existsSync(`${appFile}.1`)).toBe(true);
    expect(fs.existsSync(`${appFile}.2`)).toBe(true);

    // Retention cleanup deletes logs older than retentionDays
    const staleFile = path.join(logsDir, 'app-2020-01-01.log');
    const staleWorkerFile = path.join(logsDir, 'workers', 'req-1-role-dev.log');
    fs.writeFileSync(staleFile, '{"old":true}\n', 'utf8');
    fs.writeFileSync(staleWorkerFile, '{"oldWorker":true}\n', 'utf8');
    const oldTime = new Date(Date.now() - 40 * 86_400_000);
    fs.utimesSync(staleFile, oldTime, oldTime);
    fs.utimesSync(staleWorkerFile, oldTime, oldTime);

    const deletedCount = logger.cleanupExpiredLogs(30);
    expect(deletedCount).toBe(2);
    expect(fs.existsSync(staleFile)).toBe(false);
    expect(fs.existsSync(staleWorkerFile)).toBe(false);
    expect(fs.existsSync(appFile)).toBe(true);
  });

  it('preserves multiline env output after redacted tokens and does not falsely redact filenames containing sk-', () => {
    const logsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beeclaw-logs-multiline-'));
    cleanupDirs.push(logsDir);

    const logger = new AppLogger({ logsDir, level: 'INFO' });
    logger.logWorker({
      reqId: 3,
      stageId: 'stg-1',
      roleSlug: 'role-dev',
      event: 'worker.command',
      msg: 'Worker command',
      meta: {
        command: 'npm test > /tmp/crewdesk-run.log',
        output: [
          'BEECLAW_GUARDRAIL_TOKEN=secret-guard-token',
          'BEECLAW_STAGE_ID=stg-1',
          'CODEX_HOME=/Users/demo/Library/Application Support/beeclaw/codex-home-worker',
        ].join('\n'),
      },
    });

    const workerFile = logger.resolveLogFilePath({
      channel: 'worker',
      reqId: 3,
      roleSlug: 'role-dev',
    });
    const entry = JSON.parse(fs.readFileSync(workerFile, 'utf8').trim()) as {
      meta: { command: string; output: string };
    };

    expect(entry.meta.command).toBe('npm test > /tmp/crewdesk-run.log');
    expect(entry.meta.output).toContain('BEECLAW_GUARDRAIL_TOKEN=[REDACTED]');
    expect(entry.meta.output).toContain('BEECLAW_STAGE_ID=stg-1');
    expect(entry.meta.output).toContain(
      'CODEX_HOME=/Users/demo/Library/Application Support/beeclaw/codex-home-worker',
    );
    expect(entry.meta.output).not.toContain('secret-guard-token');
    expect(redactText('sk-proj-abc123456789')).toBe('sk-[REDACTED]');
    expect(redactText('/tmp/crewdesk-test-run.log')).toBe('/tmp/crewdesk-test-run.log');
  });

  it('buffers high-frequency worker DEBUG logs and flushes in FIFO order (P3-3)', async () => {
    const logsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beeclaw-logs-buffer-'));
    cleanupDirs.push(logsDir);

    const logger = new AppLogger({ logsDir, level: 'DEBUG' });
    logger.logWorker({
      reqId: 9,
      stageId: 'stg-9',
      roleSlug: 'role-dev',
      level: 'DEBUG',
      event: 'worker.thinking',
      msg: 'step 1',
    });
    logger.logWorker({
      reqId: 9,
      stageId: 'stg-9',
      roleSlug: 'role-dev',
      level: 'DEBUG',
      event: 'worker.message',
      msg: 'step 2',
    });

    const workerFile = logger.resolveLogFilePath({
      channel: 'worker',
      reqId: 9,
      roleSlug: 'role-dev',
    });
    // Buffered in memory before batch flush
    expect(fs.existsSync(workerFile)).toBe(false);

    // Subsequent INFO event flushes pending debug entries ahead of itself synchronously
    logger.logWorker({
      reqId: 9,
      stageId: 'stg-9',
      roleSlug: 'role-dev',
      level: 'INFO',
      event: 'worker.command',
      msg: 'step 3',
    });
    logger.logWorker({
      reqId: 9,
      stageId: 'stg-9',
      roleSlug: 'role-dev',
      level: 'DEBUG',
      event: 'worker.thinking',
      msg: 'step 4',
    });
    await logger.flush();

    const lines = fs
      .readFileSync(workerFile, 'utf8')
      .trim()
      .split('\n')
      .map((line) => (JSON.parse(line) as { msg: string }).msg);
    expect(lines).toEqual(['step 1', 'step 2', 'step 3', 'step 4']);
  });
});
