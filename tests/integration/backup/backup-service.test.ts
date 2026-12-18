import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ERROR_CODES } from '@shared/constants';
import { BackupService } from '@main/backup/backup-service';
import { openDatabase, type SqliteDatabase } from '@main/db/database';
import { runMigrations } from '@main/db/migration-runner';
import { AppSettingsRepository } from '@main/db/repositories/app-settings-repository';
import { GuardrailRepository } from '@main/db/repositories/guardrail-repository';
import { MemoryRepository } from '@main/db/repositories/memory-repository';
import { ProjectRepository } from '@main/db/repositories/project-repository';
import { RequirementRepository } from '@main/db/repositories/requirement-repository';
import { RoleRepository } from '@main/db/repositories/role-repository';
import { SessionRepository } from '@main/db/repositories/session-repository';
import { AppLogger } from '@main/logging/app-logger';
import { GuardrailHookServer } from '@main/guardrail/guardrail-hook-server';
import { PendingGuardrailRegistry } from '@main/guardrail/mock-guardrail-handle';
import { ActiveProcessRegistry } from '@main/guardrail/process-tree-killer';
import { LocalHttpMcpBridge } from '@main/mcp/local-http-mcp-bridge';
import { RouterToolsService } from '@main/mcp/router-tools';
import { WorkerToolsService } from '@main/mcp/worker-tools';
import { McpIdempotencyRepository } from '@main/db/repositories/mcp-idempotency-repository';
import { StageRepository } from '@main/db/repositories/stage-repository';
import { CodexAdapter } from '@main/engine/codex-adapter';

describe('Phase 3 BackupService (D62 / P0-3 / P1-6)', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    for (const fn of cleanups.splice(0)) {
      fn();
    }
  });

  function setupEnv() {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'beeclaw-backup-test-'));
    const dbPath = path.join(tmpRoot, 'beeclaw.sqlite');
    const backupsDir = path.join(tmpRoot, 'backups');
    const logsDir = path.join(tmpRoot, 'logs');
    const db: SqliteDatabase = openDatabase(dbPath);
    runMigrations(db, { dbPath, backupsDir });

    const settingsRepo = new AppSettingsRepository(db);
    const projectRepo = new ProjectRepository(db);
    const roleRepo = new RoleRepository(db);
    const sessionRepo = new SessionRepository(db);
    const reqRepo = new RequirementRepository(db);
    const memoryRepo = new MemoryRepository(db);
    const guardrailRepo = new GuardrailRepository(db);
    const logger = new AppLogger({ logsDir, level: 'INFO' });
    const backupService = new BackupService(
      db,
      backupsDir,
      settingsRepo,
      roleRepo,
      guardrailRepo,
      projectRepo,
      reqRepo,
      logger,
    );

    cleanups.push(() => {
      db.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    });

    return {
      tmpRoot,
      backupsDir,
      settingsRepo,
      projectRepo,
      roleRepo,
      sessionRepo,
      reqRepo,
      memoryRepo,
      guardrailRepo,
      backupService,
    };
  }

  it('exports strict global-only backup without projects/memories/secrets and enforces SHA-256 + 15m TTL', async () => {
    const env = setupEnv();
    env.roleRepo.importPresets();
    const proj = env.projectRepo.create({
      name: 'SecretProj',
      rootPath: '/tmp/secret-proj',
      baseBranch: 'main',
      worktreeDir: '.beeclaw-worktrees',
      enabledRoleIds: ['role-dev'],
    });
    env.memoryRepo.upsert({
      projectId: proj.id,
      memoryType: 'must_not',
      content: 'Keep project memory out of backup',
      source: 'test',
    });

    const exportPath = path.join(env.tmpRoot, 'exported.beeclaw-backup.json');
    env.backupService.exportBackup(exportPath);
    const raw = fs.readFileSync(exportPath, 'utf8');
    const parsed = JSON.parse(raw) as Record<string, unknown>;

    expect(parsed.magic).toBe('beeclaw-backup');
    expect(parsed.redactedSecrets).toBe(true);
    expect(Object.keys(parsed)).not.toContain('projects');
    expect(Object.keys(parsed)).not.toContain('memories');
    expect(raw).not.toContain('SecretProj');
    expect(raw).not.toContain('Keep project memory out of backup');

    // Preview + SHA-256 file modification rejection
    const preview1 = env.backupService.previewImport(exportPath);
    expect(preview1.fileSha256).toMatch(/^[0-9a-f]{64}$/);
    fs.appendFileSync(exportPath, '\n');

    await expect(
      env.backupService.applyImport({
        previewToken: preview1.previewToken,
        filePath: exportPath,
        mode: 'merge',
      }),
    ).rejects.toMatchObject({ code: ERROR_CODES.ERR_BACKUP_FILE_CHANGED });

    // 15-minute TTL expiration rejection + lazy cleanup on next preview (P3-2)
    const preview2 = env.backupService.previewImport(exportPath);
    env.backupService.expirePreviewTokenForTest(preview2.previewToken);
    env.backupService.expirePreviewTokenForTest(preview1.previewToken);
    expect(env.backupService.getPreviewTokenCountForTest()).toBe(2);
    const preview3 = env.backupService.previewImport(exportPath);
    expect(env.backupService.getPreviewTokenCountForTest()).toBe(1);
    expect(preview3.previewToken).not.toBe(preview2.previewToken);

    await expect(
      env.backupService.applyImport({
        previewToken: preview2.previewToken,
        filePath: exportPath,
        mode: 'merge',
      }),
    ).rejects.toMatchObject({ code: ERROR_CODES.ERR_BACKUP_FILE_CHANGED });
  });

  it('blocks overwrite when ANY project has running/queued/H1 guardrail tasks, preserves overrides & project history on overwrite, and warns on missing codexPathOverride', async () => {
    const env = setupEnv();
    env.roleRepo.importPresets();
    env.settingsRepo.updatePartial({
      routerNickname: '原始小蜂',
      codexPathOverride: '/nonexistent/custom/codex-bin',
    });

    const backupFile = path.join(env.tmpRoot, 'source.beeclaw-backup.json');
    env.backupService.exportBackup(backupFile);

    // Local changes + 2 projects (projA active with H1 guardrail, projB is switched-to active project)
    env.settingsRepo.updatePartial({
      routerNickname: '本地修改版',
      codexPathOverride: '',
    });
    const projA = env.projectRepo.create({
      name: 'ProjA',
      rootPath: '/tmp/proj-a',
      baseBranch: 'main',
      worktreeDir: '.beeclaw-worktrees',
      enabledRoleIds: ['role-dev'],
    });
    const sessA = env.sessionRepo.create(projA.id, 'Session A');
    env.guardrailRepo.setProjectOverride(projA.id, 'g-git-push', false);

    // Extra custom guardrail in local DB that should be removed on overwrite
    const customRule = env.guardrailRepo.upsertGlobal({
      ruleName: 'Temporary Local Rule',
      patternType: 'command_regex',
      patternValue: 'rm\\s+-rf',
      enabled: true,
    });
    env.guardrailRepo.setProjectOverride(projA.id, customRule.id, true);

    const projB = env.projectRepo.create({
      name: 'ProjB',
      rootPath: '/tmp/proj-b',
      baseBranch: 'main',
      worktreeDir: '.beeclaw-worktrees',
      activate: true,
    });

    const reqA = env.reqRepo.createWithFirstStage({
      projectId: projA.id,
      sessionId: sessA.id,
      title: 'H1 Blocked Task in ProjA',
      roleSnapshot: {
        roleId: 'role-dev',
        roleName: '开发',
        assignee: '阿码',
        engine: 'mock',
        model: 'mock',
        reasoningEffort: 'medium',
        accessMode: 'write',
        guideMarkdown: '',
        flowMode: 'auto',
        concurrencyLimit: 1,
      },
      promptSummary: 'run push',
    });
    env.reqRepo.updateFields(reqA.id, {
      status: 'decision',
      pendingInteractionType: 'guardrail',
      pendingInteractionId: 'grd-1',
      activeExecutionId: 'exec-h1-1',
    });

    // Overwrite rejected because ProjA has H1 guardrail pending even though ProjB is active!
    const preview = env.backupService.previewImport(backupFile);
    expect(preview.summary.activeTasksBlockingCount).toBe(1);
    await expect(
      env.backupService.applyImport({
        previewToken: preview.previewToken,
        filePath: backupFile,
        mode: 'overwrite',
      }),
    ).rejects.toMatchObject({ code: ERROR_CODES.ERR_ACTIVE_TASKS_BLOCKING });

    // Merge mode is permitted even with active tasks and keeps local routerNickname
    env.roleRepo.delete('role-ui');
    const mergePreview = env.backupService.previewImport(backupFile);
    const mergeResult = await env.backupService.applyImport({
      previewToken: mergePreview.previewToken,
      filePath: backupFile,
      mode: 'merge',
    });
    expect(mergeResult.mode).toBe('merge');
    expect(fs.existsSync(mergeResult.rollbackSnapshotPath)).toBe(true);
    expect(env.settingsRepo.getAll().routerNickname).toBe('本地修改版');
    expect(env.roleRepo.list().some((r) => r.id === 'role-ui')).toBe(true);

    // Pause ProjA task -> overwrite succeeds
    env.reqRepo.updateFields(reqA.id, {
      status: 'paused',
      pauseReason: 'manual_global',
      pendingInteractionType: null,
      pendingInteractionId: null,
    });
    const overwritePreview = env.backupService.previewImport(backupFile);
    expect(overwritePreview.summary.activeTasksBlockingCount).toBe(0);
    const overwriteRes = await env.backupService.applyImport({
      previewToken: overwritePreview.previewToken,
      filePath: backupFile,
      mode: 'overwrite',
    });

    expect(overwriteRes.mode).toBe('overwrite');
    expect(overwriteRes.codexOverrideWarning).toContain('/nonexistent/custom/codex-bin');
    expect(env.settingsRepo.getAll().routerNickname).toBe('原始小蜂');
    // Role routing metadata (routable / scopeSummary / notScopeSummary) survives export + overwrite
    const restoredReview = env.roleRepo.getById('role-review');
    expect(restoredReview?.routable).toBe(false);
    expect(restoredReview?.scopeSummary).toBeTruthy();
    expect(restoredReview?.notScopeSummary).toBeTruthy();
    // Local project & requirement untouched, surviving guardrail override kept, removed rule deleted
    expect(env.projectRepo.getById(projA.id)).not.toBeNull();
    expect(env.projectRepo.getById(projB.id)).not.toBeNull();
    expect(env.reqRepo.getByIdUnsafe(reqA.id)).not.toBeNull();
    const overridesAfter = env.guardrailRepo.listGlobal(projA.id);
    expect(overridesAfter.find((g) => g.id === 'g-git-push')?.projectOverrideEnabled).toBe(false);
    expect(overridesAfter.find((g) => g.id === customRule.id)).toBeUndefined();

    // Pre-update snapshot helper writes file into backupsDir
    const preUpdateSnap = env.backupService.createPreUpdateSnapshot();
    expect(path.dirname(preUpdateSnap.filePath)).toBe(env.backupsDir);
    expect(path.basename(preUpdateSnap.filePath)).toMatch(/^auto-before-update-/);
    expect(fs.existsSync(preUpdateSnap.filePath)).toBe(true);
  });

  it('warns when imported codexPathOverride is below 0.172.0 and falls back CodexAdapter to bundled binary (P2-2)', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'beeclaw-backup-codexver-'));
    const dbPath = path.join(tmpRoot, 'beeclaw.sqlite');
    const backupsDir = path.join(tmpRoot, 'backups');
    const logsDir = path.join(tmpRoot, 'logs');
    const fakeCodexHome = path.join(tmpRoot, 'host-codex');
    fs.mkdirSync(fakeCodexHome, { recursive: true });
    fs.writeFileSync(path.join(fakeCodexHome, 'config.toml'), 'model = "gpt-5-codex"\n');

    const oldBin = path.join(tmpRoot, 'codex-legacy');
    fs.writeFileSync(oldBin, '#!/bin/sh\necho "codex-cli 0.160.0"\n', { mode: 0o755 });

    const db = openDatabase(dbPath);
    runMigrations(db, { dbPath, backupsDir });
    cleanups.push(() => {
      db.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    });

    const settingsRepo = new AppSettingsRepository(db);
    const projectRepo = new ProjectRepository(db);
    const roleRepo = new RoleRepository(db);
    const sessionRepo = new SessionRepository(db);
    const reqRepo = new RequirementRepository(db);
    const stageRepo = new StageRepository(db);
    const guardrailRepo = new GuardrailRepository(db);
    const idemRepo = new McpIdempotencyRepository(db);
    const logger = new AppLogger({ logsDir, level: 'INFO' });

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
    const adapter = new CodexAdapter(settingsRepo, tmpRoot, bridge, hookServer, new ActiveProcessRegistry(), {
      appRoot: process.cwd(),
      sourceCodexDir: fakeCodexHome,
    });
    const backupService = new BackupService(
      db,
      backupsDir,
      settingsRepo,
      roleRepo,
      guardrailRepo,
      projectRepo,
      reqRepo,
      logger,
      (overridePath) => adapter.setImportedOverrideFallbackPath(overridePath),
    );

    settingsRepo.updatePartial({ codexPathOverride: oldBin });
    const backupFile = path.join(tmpRoot, 'legacy-codex.beeclaw-backup.json');
    backupService.exportBackup(backupFile);
    settingsRepo.updatePartial({ codexPathOverride: '' });

    const preview = backupService.previewImport(backupFile);
    const applyRes = await backupService.applyImport({
      previewToken: preview.previewToken,
      filePath: backupFile,
      mode: 'overwrite',
    });

    expect(applyRes.codexOverrideWarning).toContain('0.172.0');
    expect(applyRes.codexOverrideWarning).toContain('0.160.0');
    expect(settingsRepo.getAll().codexPathOverride).toBe(oldBin);

    const avail = await adapter.detectAvailability();
    expect(avail.available).toBe(true);
    expect(avail.errorCode).not.toBe(ERROR_CODES.ERR_CODEX_VERSION_UNSUPPORTED);
    expect(avail.executablePath).not.toBe(oldBin);
  });
});
