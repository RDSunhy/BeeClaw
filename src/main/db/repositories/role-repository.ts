import { randomUUID } from 'node:crypto';
import type { RoleBackup } from '@shared/backup';
import { BUILTIN_PRESET_ROLES, ENGINE_LABELS } from '@shared/constants';
import {
  RoleUpsertSchema,
  type DeliverableFormat,
  type RoleDto,
  type RoleUpsertInput,
} from '@shared/domain';
import { withTransaction, type SqliteDatabase } from '../database';

interface RoleRow {
  id: string;
  name: string;
  enabled: number;
  nicknames_json: string;
  description: string;
  engine: 'codex' | 'mock';
  model: string;
  reasoning_effort: string;
  access_mode: 'write' | 'read-only';
  concurrency_limit: number;
  flow_mode: 'auto' | 'review';
  deliverable_format?: DeliverableFormat;
  guide_markdown: string;
  routable?: number;
  scope_summary?: string;
  not_scope_summary?: string;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

function mapRoleRow(row: RoleRow): RoleDto {
  let nicknames: string[] = [];
  try {
    const parsed = JSON.parse(row.nicknames_json);
    if (Array.isArray(parsed)) {
      nicknames = parsed.filter((v): v is string => typeof v === 'string');
    }
  } catch {
    nicknames = [];
  }

  return {
    id: row.id,
    name: row.name,
    enabled: row.enabled === 1,
    nicknames,
    description: row.description,
    engine: row.engine,
    engineLabel: ENGINE_LABELS[row.engine],
    model: row.model,
    reasoningEffort: row.reasoning_effort,
    accessMode: row.access_mode,
    concurrencyLimit: row.concurrency_limit,
    flowMode: row.flow_mode,
    deliverableFormat: row.deliverable_format ?? 'structured_markdown',
    guideMarkdown: row.guide_markdown,
    routable: (row.routable ?? 1) === 1,
    scopeSummary: row.scope_summary ?? '',
    notScopeSummary: row.not_scope_summary ?? '',
    sortOrder: row.sort_order,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class RoleRepository {
  constructor(private readonly db: SqliteDatabase) {}

  list(): RoleDto[] {
    const rows = this.db
      .prepare('SELECT * FROM roles ORDER BY sort_order ASC, created_at ASC')
      .all() as RoleRow[];
    return rows.map(mapRoleRow);
  }

  getById(roleId: string): RoleDto | null {
    const row = this.db
      .prepare('SELECT * FROM roles WHERE id = ?')
      .get(roleId) as RoleRow | undefined;
    return row ? mapRoleRow(row) : null;
  }

  listByIds(roleIds: string[]): RoleDto[] {
    if (roleIds.length === 0) return [];
    const placeholders = roleIds.map(() => '?').join(',');
    const rows = this.db
      .prepare(
        `SELECT * FROM roles WHERE id IN (${placeholders}) ORDER BY sort_order ASC, created_at ASC`,
      )
      .all(...roleIds) as RoleRow[];
    return rows.map(mapRoleRow);
  }

  upsert(input: RoleUpsertInput): RoleDto {
    const parsed = RoleUpsertSchema.parse(input);
    const now = new Date().toISOString();
    const id = parsed.id ?? `role-${randomUUID().slice(0, 8)}`;
    const existing = this.getById(id);

    withTransaction(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO roles (
            id, name, enabled, nicknames_json, description, engine, model,
            reasoning_effort, access_mode, concurrency_limit, flow_mode, deliverable_format,
            guide_markdown, routable, scope_summary, not_scope_summary, sort_order, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            name = excluded.name,
            enabled = excluded.enabled,
            nicknames_json = excluded.nicknames_json,
            description = excluded.description,
            engine = excluded.engine,
            model = excluded.model,
            reasoning_effort = excluded.reasoning_effort,
            access_mode = excluded.access_mode,
            concurrency_limit = excluded.concurrency_limit,
            flow_mode = excluded.flow_mode,
            deliverable_format = excluded.deliverable_format,
            guide_markdown = excluded.guide_markdown,
            routable = excluded.routable,
            scope_summary = excluded.scope_summary,
            not_scope_summary = excluded.not_scope_summary,
            sort_order = excluded.sort_order,
            updated_at = excluded.updated_at`,
        )
        .run(
          id,
          parsed.name,
          parsed.enabled ? 1 : 0,
          JSON.stringify(parsed.nicknames),
          parsed.description,
          parsed.engine,
          parsed.model,
          parsed.reasoningEffort,
          parsed.accessMode,
          parsed.concurrencyLimit,
          parsed.flowMode,
          parsed.deliverableFormat,
          parsed.guideMarkdown,
          parsed.routable ? 1 : 0,
          parsed.scopeSummary,
          parsed.notScopeSummary,
          parsed.sortOrder,
          existing?.createdAt ?? now,
          now,
        );
    });

    const saved = this.getById(id);
    if (!saved) {
      throw new Error(`Failed to reload upserted role ${id}`);
    }
    return saved;
  }

  toggleEnabled(roleId: string, enabled: boolean): RoleDto | null {
    const now = new Date().toISOString();
    const result = this.db
      .prepare('UPDATE roles SET enabled = ?, updated_at = ? WHERE id = ?')
      .run(enabled ? 1 : 0, now, roleId);
    if (result.changes === 0) return null;
    return this.getById(roleId);
  }

  delete(roleId: string): boolean {
    const result = this.db.prepare('DELETE FROM roles WHERE id = ?').run(roleId);
    return result.changes > 0;
  }

  importPresets(roleIds?: string[]): RoleDto[] {
    const now = new Date().toISOString();
    const idFilter = roleIds ? new Set(roleIds) : null;
    const targets = idFilter
      ? BUILTIN_PRESET_ROLES.filter((preset) => idFilter.has(preset.id))
      : BUILTIN_PRESET_ROLES;

    if (targets.length === 0) {
      return this.list();
    }

    withTransaction(this.db, () => {
      const stmt = this.db.prepare(
        `INSERT OR IGNORE INTO roles (
          id, name, enabled, nicknames_json, description, engine, model,
          reasoning_effort, access_mode, concurrency_limit, flow_mode, deliverable_format,
          guide_markdown, routable, scope_summary, not_scope_summary, sort_order, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const preset of targets) {
        stmt.run(
          preset.id,
          preset.name,
          preset.enabled ? 1 : 0,
          JSON.stringify(preset.nicknames),
          preset.description,
          preset.engine,
          preset.model,
          preset.reasoningEffort,
          preset.accessMode,
          preset.concurrencyLimit,
          preset.flowMode,
          preset.deliverableFormat,
          preset.guideMarkdown,
          preset.routable ? 1 : 0,
          preset.scopeSummary,
          preset.notScopeSummary,
          preset.sortOrder,
          now,
          now,
        );
      }
    });
    return this.list();
  }

  insertOrIgnoreMany(roles: readonly RoleBackup[]): void {
    const now = new Date().toISOString();
    withTransaction(this.db, () => {
      const stmt = this.db.prepare(
        `INSERT OR IGNORE INTO roles (
          id, name, enabled, nicknames_json, description, engine, model,
          reasoning_effort, access_mode, concurrency_limit, flow_mode, deliverable_format,
          guide_markdown, routable, scope_summary, not_scope_summary, sort_order, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const role of roles) {
        stmt.run(
          role.id,
          role.name,
          role.enabled ? 1 : 0,
          JSON.stringify(role.nicknames),
          role.description,
          role.engine,
          role.model,
          role.reasoningEffort,
          role.accessMode,
          role.concurrencyLimit,
          role.flowMode,
          role.deliverableFormat ?? 'structured_markdown',
          role.guideMarkdown,
          (role.routable ?? true) ? 1 : 0,
          role.scopeSummary ?? '',
          role.notScopeSummary ?? '',
          role.sortOrder,
          now,
          now,
        );
      }
    });
  }

  replaceAll(roles: readonly RoleBackup[]): void {
    const now = new Date().toISOString();
    withTransaction(this.db, () => {
      this.db.prepare('DELETE FROM roles').run();
      const stmt = this.db.prepare(
        `INSERT INTO roles (
          id, name, enabled, nicknames_json, description, engine, model,
          reasoning_effort, access_mode, concurrency_limit, flow_mode, deliverable_format,
          guide_markdown, routable, scope_summary, not_scope_summary, sort_order, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const role of roles) {
        stmt.run(
          role.id,
          role.name,
          role.enabled ? 1 : 0,
          JSON.stringify(role.nicknames),
          role.description,
          role.engine,
          role.model,
          role.reasoningEffort,
          role.accessMode,
          role.concurrencyLimit,
          role.flowMode,
          role.deliverableFormat ?? 'structured_markdown',
          role.guideMarkdown,
          (role.routable ?? true) ? 1 : 0,
          role.scopeSummary ?? '',
          role.notScopeSummary ?? '',
          role.sortOrder,
          now,
          now,
        );
      }
    });
  }
}
