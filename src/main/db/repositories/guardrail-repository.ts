import { randomUUID } from 'node:crypto';
import type { GuardrailBackup } from '@shared/backup';
import { BUILTIN_GUARDRAILS } from '@shared/constants';
import type { GuardrailDto, PatternType } from '@shared/domain';
import { withTransaction, type SqliteDatabase } from '../database';

interface GuardrailRow {
  id: string;
  rule_name: string;
  pattern_type: PatternType;
  pattern_value: string;
  enabled: number;
  is_builtin: number;
  created_at: string;
  override_enabled?: number | null;
}

function mapGuardrailRow(row: GuardrailRow): GuardrailDto {
  return {
    id: row.id,
    ruleName: row.rule_name,
    patternType: row.pattern_type,
    patternValue: row.pattern_value,
    enabled: row.enabled === 1,
    isBuiltin: row.is_builtin === 1,
    projectOverrideEnabled:
      row.override_enabled === undefined || row.override_enabled === null
        ? null
        : row.override_enabled === 1,
    createdAt: row.created_at,
  };
}

export interface UpsertGuardrailInput {
  id?: string;
  ruleName: string;
  patternType: PatternType;
  patternValue: string;
  enabled?: boolean;
}

export class GuardrailRepository {
  constructor(private readonly db: SqliteDatabase) {}

  listGlobal(projectId?: string): GuardrailDto[] {
    if (projectId) {
      const rows = this.db
        .prepare(
          `SELECT g.*, pgo.enabled AS override_enabled
           FROM guardrails g
           LEFT JOIN project_guardrail_overrides pgo
             ON pgo.guardrail_id = g.id AND pgo.project_id = ?
           ORDER BY g.is_builtin DESC, g.created_at ASC`,
        )
        .all(projectId) as GuardrailRow[];
      return rows.map(mapGuardrailRow);
    }

    const rows = this.db
      .prepare('SELECT * FROM guardrails ORDER BY is_builtin DESC, created_at ASC')
      .all() as GuardrailRow[];
    return rows.map(mapGuardrailRow);
  }

  getById(id: string): GuardrailDto | null {
    const row = this.db
      .prepare('SELECT * FROM guardrails WHERE id = ?')
      .get(id) as GuardrailRow | undefined;
    return row ? mapGuardrailRow(row) : null;
  }

  upsertGlobal(input: UpsertGuardrailInput): GuardrailDto {
    const now = new Date().toISOString();
    const id = input.id ?? `g-custom-${randomUUID().slice(0, 8)}`;
    const existing = this.getById(id);

    this.db
      .prepare(
        `INSERT INTO guardrails (id, rule_name, pattern_type, pattern_value, enabled, is_builtin, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           rule_name = excluded.rule_name,
           pattern_type = excluded.pattern_type,
           pattern_value = excluded.pattern_value,
           enabled = excluded.enabled`,
      )
      .run(
        id,
        input.ruleName,
        input.patternType,
        input.patternValue,
        (input.enabled ?? true) ? 1 : 0,
        existing?.isBuiltin ? 1 : 0,
        existing?.createdAt ?? now,
      );

    const saved = this.getById(id);
    if (!saved) {
      throw new Error(`Failed to reload guardrail ${id}`);
    }
    return saved;
  }

  deleteGlobal(guardrailId: string): boolean {
    const res = this.db.prepare('DELETE FROM guardrails WHERE id = ?').run(guardrailId);
    return res.changes > 0;
  }

  resetBuiltins(): GuardrailDto[] {
    const now = new Date().toISOString();
    withTransaction(this.db, () => {
      const stmt = this.db.prepare(
        `INSERT INTO guardrails (id, rule_name, pattern_type, pattern_value, enabled, is_builtin, created_at)
         VALUES (?, ?, ?, ?, ?, 1, ?)
         ON CONFLICT(id) DO UPDATE SET
           rule_name = excluded.rule_name,
           pattern_type = excluded.pattern_type,
           pattern_value = excluded.pattern_value,
           enabled = excluded.enabled,
           is_builtin = 1`,
      );
      for (const rule of BUILTIN_GUARDRAILS) {
        stmt.run(
          rule.id,
          rule.ruleName,
          rule.patternType,
          rule.patternValue,
          rule.enabled ? 1 : 0,
          now,
        );
      }
    });
    return this.listGlobal();
  }

  setProjectOverride(projectId: string, guardrailId: string, enabled: boolean | null): void {
    if (enabled === null) {
      this.db
        .prepare(
          'DELETE FROM project_guardrail_overrides WHERE project_id = ? AND guardrail_id = ?',
        )
        .run(projectId, guardrailId);
      return;
    }

    this.db
      .prepare(
        `INSERT INTO project_guardrail_overrides (project_id, guardrail_id, enabled)
         VALUES (?, ?, ?)
         ON CONFLICT(project_id, guardrail_id) DO UPDATE SET enabled = excluded.enabled`,
      )
      .run(projectId, guardrailId, enabled ? 1 : 0);
  }

  listEffectiveForProject(projectId: string, guardrailOverrideEnabled: boolean): GuardrailDto[] {
    const rules = this.listGlobal(projectId);
    if (!guardrailOverrideEnabled) {
      return rules.filter((r) => r.enabled);
    }
    return rules.filter((r) => {
      if (r.projectOverrideEnabled !== null && r.projectOverrideEnabled !== undefined) {
        return r.projectOverrideEnabled;
      }
      return r.enabled;
    });
  }

  insertOrIgnoreMany(guardrails: readonly GuardrailBackup[]): void {
    const now = new Date().toISOString();
    withTransaction(this.db, () => {
      const stmt = this.db.prepare(
        `INSERT OR IGNORE INTO guardrails (
          id, rule_name, pattern_type, pattern_value, enabled, is_builtin, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const rule of guardrails) {
        stmt.run(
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

  replaceAllGlobal(guardrails: readonly GuardrailBackup[]): void {
    const now = new Date().toISOString();
    withTransaction(this.db, () => {
      if (guardrails.length === 0) {
        this.db.prepare('DELETE FROM guardrails').run();
        return;
      }

      const placeholders = guardrails.map(() => '?').join(', ');
      this.db
        .prepare(`DELETE FROM guardrails WHERE id NOT IN (${placeholders})`)
        .run(...guardrails.map((g) => g.id));

      const stmt = this.db.prepare(
        `INSERT INTO guardrails (
          id, rule_name, pattern_type, pattern_value, enabled, is_builtin, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          rule_name = excluded.rule_name,
          pattern_type = excluded.pattern_type,
          pattern_value = excluded.pattern_value,
          enabled = excluded.enabled,
          is_builtin = excluded.is_builtin`,
      );
      for (const rule of guardrails) {
        stmt.run(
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
}
