import fs from 'node:fs';
import path from 'node:path';
import { BUILTIN_GUARDRAILS, DEFAULT_APP_SETTINGS } from '@shared/constants';
import { withTransaction, type SqliteDatabase } from './database';
import initSql from './migrations/0001_init.sql?raw';
import v11Sql from './migrations/0002_v1_1.sql?raw';

export interface MigrationDefinition {
  version: number;
  name: string;
  sql: string;
}

const MIGRATIONS: readonly MigrationDefinition[] = [
  {
    version: 1,
    name: '0001_init',
    sql: initSql,
  },
  {
    version: 2,
    name: '0002_v1_1',
    sql: v11Sql,
  },
];

export interface RunMigrationsOptions {
  dbPath: string;
  backupsDir?: string;
  extraMigrations?: readonly MigrationDefinition[];
}

export interface MigrationResult {
  appliedVersions: number[];
  snapshotPath: string | null;
  expiredIdempotencyDeleted: number;
}

export function runMigrations(
  db: SqliteDatabase,
  options: RunMigrationsOptions,
): MigrationResult {
  const allMigrations = [...MIGRATIONS, ...(options.extraMigrations ?? [])].sort(
    (a, b) => a.version - b.version,
  );

  const hasMigrationsTable = db
    .prepare(
      `SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'`,
    )
    .get();

  const appliedVersionsSet = new Set<number>();
  if (hasMigrationsTable) {
    const rows = db
      .prepare('SELECT version FROM schema_migrations ORDER BY version ASC')
      .all() as Array<{ version: number }>;
    for (const row of rows) {
      appliedVersionsSet.add(row.version);
    }
  }

  const pending = allMigrations.filter((m) => !appliedVersionsSet.has(m.version));
  let snapshotPath: string | null = null;

  if (
    pending.length > 0 &&
    options.dbPath !== ':memory:' &&
    options.backupsDir &&
    fs.existsSync(options.dbPath) &&
    fs.statSync(options.dbPath).size > 0
  ) {
    fs.mkdirSync(options.backupsDir, { recursive: true });
    const nextVersion = pending[0].version;
    snapshotPath = path.join(
      options.backupsDir,
      `pre-migrate-v${nextVersion}-${Date.now()}.sqlite`,
    );
    fs.copyFileSync(options.dbPath, snapshotPath);
  }

  const appliedVersions: number[] = [];
  if (pending.length > 0) {
    withTransaction(db, () => {
      for (const migration of pending) {
        db.exec(migration.sql);
        db.prepare(
          `INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)`,
        ).run(migration.version, migration.name, new Date().toISOString());
        appliedVersions.push(migration.version);
      }
    });
  }

  seedDatabaseIfNeeded(db);
  const expiredResult = db
    .prepare(`DELETE FROM mcp_idempotency_records WHERE expires_at < ?`)
    .run(new Date().toISOString());

  return {
    appliedVersions,
    snapshotPath,
    expiredIdempotencyDeleted: expiredResult.changes,
  };
}

/** Idempotently seeds default app_settings and the 10 built-in guardrails. Roles start empty per D50. */
export function seedDatabaseIfNeeded(db: SqliteDatabase): void {
  const now = new Date().toISOString();
  withTransaction(db, () => {
    const insertSetting = db.prepare(
      `INSERT OR IGNORE INTO app_settings (key, value_json, updated_at) VALUES (?, ?, ?)`,
    );
    for (const [key, value] of Object.entries(DEFAULT_APP_SETTINGS)) {
      if (key === 'routerSystemPrompt') continue;
      insertSetting.run(key, JSON.stringify(value), now);
    }

    const insertGuardrail = db.prepare(
      `INSERT OR IGNORE INTO guardrails (id, rule_name, pattern_type, pattern_value, enabled, is_builtin, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const rule of BUILTIN_GUARDRAILS) {
      insertGuardrail.run(
        rule.id,
        rule.ruleName,
        rule.patternType,
        rule.patternValue,
        rule.enabled ? 1 : 0,
        rule.isBuiltin ? 1 : 0,
        now,
      );
    }
  });
}
