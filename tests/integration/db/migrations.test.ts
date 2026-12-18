import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import initSql from '../../../src/main/db/migrations/0001_init.sql?raw';
import { openDatabase } from '../../../src/main/db/database';
import { runMigrations } from '../../../src/main/db/migration-runner';
import { AppSettingsRepository } from '../../../src/main/db/repositories/app-settings-repository';
import { GuardrailRepository } from '../../../src/main/db/repositories/guardrail-repository';
import { McpIdempotencyRepository } from '../../../src/main/db/repositories/mcp-idempotency-repository';
import { RoleRepository } from '../../../src/main/db/repositories/role-repository';
import { ProjectRepository } from '../../../src/main/db/repositories/project-repository';
import { DEFAULT_ROUTER_SYSTEM_PROMPT } from '../../../src/shared/constants';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'beeclaw-db-mig-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('db migrations & seeding', () => {
  it('creates all 16 tables in a single baseline migration, enables WAL + foreign keys, seeds settings and 10 guardrails, leaves roles empty', () => {
    const tmpDir = createTempDir();
    const dbPath = path.join(tmpDir, 'beeclaw.sqlite');
    const backupsDir = path.join(tmpDir, 'backups');
    const db = openDatabase(dbPath);

    try {
      const result = runMigrations(db, { dbPath, backupsDir });
      expect(result.appliedVersions).toEqual([1, 2]);

      const projectRepo = new ProjectRepository(db);
      const defaultNetProj = projectRepo.create({
        name: 'net-default',
        rootPath: path.join(tmpDir, 'repo-default'),
        baseBranch: 'main',
        worktreeDir: '../repo-default.sa-worktrees',
      });
      expect(defaultNetProj.allowWorkerNetwork).toBe(true);

      const optedOutProj = projectRepo.create({
        name: 'net-optout',
        rootPath: path.join(tmpDir, 'repo-optout'),
        baseBranch: 'main',
        worktreeDir: '../repo-optout.sa-worktrees',
        allowWorkerNetwork: false,
      });
      expect(optedOutProj.allowWorkerNetwork).toBe(false);

      const reqCols = db.pragma('table_info(requirements)') as Array<{ name: string }>;
      const reqColNames = reqCols.map((c) => c.name);
      expect(reqColNames).toContain('source_message_id');
      expect(reqColNames).toContain('source_user_text');
      expect(reqColNames).toContain('pipeline_json');
      expect(reqColNames).toContain('next_owner');

      const sessCols = db.pragma('table_info(sessions)') as Array<{ name: string }>;
      const sessColNames = sessCols.map((c) => c.name);
      expect(sessColNames).toContain('rolling_summary');
      expect(sessColNames).toContain('router_tokens');

      const weventIndexes = db.pragma('index_list(worker_events)') as Array<{ name: string }>;
      expect(weventIndexes.map((idx) => idx.name)).toContain('idx_wevents_req_type_id');

      const tables = db
        .prepare(
          `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC`,
        )
        .all() as Array<{ name: string }>;
      const tableNames = tables.map((t) => t.name);

      expect(tableNames).toHaveLength(16);
      expect(tableNames).toEqual([
        'app_settings',
        'guardrails',
        'mcp_idempotency_records',
        'memories',
        'messages',
        'project_guardrail_overrides',
        'project_worklogs',
        'projects',
        'requirement_stages',
        'requirements',
        'roles',
        'schema_migrations',
        'session_drafts',
        'sessions',
        'stage_outbox',
        'worker_events',
      ]);

      const journalMode = db.pragma('journal_mode', { simple: true });
      const foreignKeys = db.pragma('foreign_keys', { simple: true });
      expect(String(journalMode).toLowerCase()).toBe('wal');
      expect(foreignKeys).toBe(1);

      const settingsRepo = new AppSettingsRepository(db);
      expect(settingsRepo.getAll().maxConcurrency).toBe(3);
      expect(settingsRepo.getAll().dispatchConfirmMode).toBe('always');
      expect(settingsRepo.getAll().routerNickname).toBe('小蜂');
      expect(settingsRepo.getAll().routerSystemPrompt).toBe(DEFAULT_ROUTER_SYSTEM_PROMPT);

      // Updating unrelated settings must NOT freeze default routerSystemPrompt into app_settings
      settingsRepo.updatePartial({ logLevel: 'DEBUG' });
      const promptRowAfterPartial = db
        .prepare(`SELECT value_json FROM app_settings WHERE key = 'routerSystemPrompt'`)
        .get() as { value_json: string } | undefined;
      expect(promptRowAfterPartial).toBeUndefined();

      // Custom prompt persists properly
      const customPrompt = '我的自定义 Router 规则';
      settingsRepo.updatePartial({ routerSystemPrompt: customPrompt });
      expect(settingsRepo.getAll().routerSystemPrompt).toBe(customPrompt);

      const guardrailRepo = new GuardrailRepository(db);
      expect(guardrailRepo.listGlobal()).toHaveLength(10);

      const roleRepo = new RoleRepository(db);
      expect(roleRepo.list()).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it('creates a pre-migrate snapshot before applying newer migrations and cleans expired idempotency rows', () => {
    const tmpDir = createTempDir();
    const dbPath = path.join(tmpDir, 'beeclaw.sqlite');
    const backupsDir = path.join(tmpDir, 'backups');
    const db = openDatabase(dbPath);

    try {
      runMigrations(db, { dbPath, backupsDir });

      const idemRepo = new McpIdempotencyRepository(db);
      idemRepo.record({
        scopeType: 'session',
        scopeId: 'sess-1',
        toolName: 'create_requirement',
        idempotencyKey: 'expired-key',
        payloadSha256: 'abc',
        status: 'completed',
        responseJson: '{}',
        ttlDays: -1,
      });
      idemRepo.record({
        scopeType: 'session',
        scopeId: 'sess-1',
        toolName: 'create_requirement',
        idempotencyKey: 'fresh-key',
        payloadSha256: 'def',
        status: 'completed',
        responseJson: '{}',
        ttlDays: 7,
      });

      const upgradeResult = runMigrations(db, {
        dbPath,
        backupsDir,
        extraMigrations: [
          {
            version: 99,
            name: '0099_test_noop',
            sql: 'CREATE TABLE IF NOT EXISTS _noop_check (id INTEGER PRIMARY KEY); DROP TABLE _noop_check;',
          },
        ],
      });

      expect(upgradeResult.appliedVersions).toEqual([99]);

      // Verify baseline schema supports dynamic and empty reasoning_effort values
      db.prepare(
        `INSERT INTO roles (id, name, enabled, nicknames_json, description, engine, model, reasoning_effort, access_mode, concurrency_limit, flow_mode, guide_markdown, sort_order, created_at, updated_at)
         VALUES (?, ?, 1, '[]', 'desc', 'codex', 'gpt-6.2-sol', ?, 'write', 2, 'auto', '', 1, datetime('now'), datetime('now'))`,
      ).run('role-dyn', '动态推理角色', 'ultra');
      db.prepare(
        `INSERT INTO roles (id, name, enabled, nicknames_json, description, engine, model, reasoning_effort, access_mode, concurrency_limit, flow_mode, guide_markdown, sort_order, created_at, updated_at)
         VALUES (?, ?, 1, '[]', 'desc', 'mock', 'mock-fast', ?, 'write', 2, 'auto', '', 2, datetime('now'), datetime('now'))`,
      ).run('role-empty', '无推理角色', '');
      expect(upgradeResult.snapshotPath).toBeTruthy();
      expect(fs.existsSync(upgradeResult.snapshotPath!)).toBe(true);
      expect(upgradeResult.expiredIdempotencyDeleted).toBe(1);
      expect(
        idemRepo.find('session', 'sess-1', 'create_requirement', 'expired-key'),
      ).toBeNull();
      expect(
        idemRepo.find('session', 'sess-1', 'create_requirement', 'fresh-key'),
      ).not.toBeNull();
    } finally {
      db.close();
    }
  });

  it('upgrades a v1 database cleanly to v2, preserving messages and backfilling worktree requirements', () => {
    const tmpDir = createTempDir();
    const dbPath = path.join(tmpDir, 'v1-upgrade.sqlite');
    const backupsDir = path.join(tmpDir, 'backups');
    const db = openDatabase(dbPath);

    try {
      db.exec(initSql);
      const now = new Date().toISOString();
      db.prepare(`INSERT INTO schema_migrations (version, name, applied_at) VALUES (1, '0001_init', ?)`).run(now);
      db.prepare(
        `INSERT INTO projects (id, name, root_path, worktree_dir, created_at, updated_at)
         VALUES ('p1', 'demo', '/tmp/demo', '../demo.sa-worktrees', ?, ?)`,
      ).run(now, now);
      db.prepare(
        `INSERT INTO sessions (id, project_id, title, last_active_at, created_at, updated_at)
         VALUES ('s1', 'p1', 'chat 1', ?, ?, ?)`,
      ).run(now, now, now);
      db.prepare(
        `INSERT INTO messages (id, session_id, kind, content_text, created_at)
         VALUES ('m1', 's1', 'user', 'hello v1', ?)`,
      ).run(now);
      db.prepare(
        `INSERT INTO requirements (project_id, session_id, title, status, current_role_id, worktree_path, created_at, updated_at)
         VALUES ('p1', 's1', 'wt req', 'completed', 'role-dev', '/tmp/demo-wt-1', ?, ?)`,
      ).run(now, now);
      db.prepare(
        `INSERT INTO requirements (project_id, session_id, title, status, current_role_id, worktree_path, created_at, updated_at)
         VALUES ('p1', 's1', 'ro req', 'completed', 'role-analyst', NULL, ?, ?)`,
      ).run(now, now);

      const res = runMigrations(db, { dbPath, backupsDir });
      expect(res.appliedVersions).toEqual([2]);
      expect(res.snapshotPath).toBeTruthy();

      const msgRow = db
        .prepare('SELECT id, content_text, requirement_id FROM messages WHERE id = ?')
        .get('m1') as { id: string; content_text: string; requirement_id: number | null };
      expect(msgRow.content_text).toBe('hello v1');
      expect(msgRow.requirement_id).toBeNull();

      const reqRows = db
        .prepare('SELECT title, workspace_mode FROM requirements ORDER BY id ASC')
        .all() as Array<{ title: string; workspace_mode: string }>;
      expect(reqRows).toEqual([
        { title: 'wt req', workspace_mode: 'worktree' },
        { title: 'ro req', workspace_mode: 'direct' },
      ]);
    } finally {
      db.close();
    }
  });
});
