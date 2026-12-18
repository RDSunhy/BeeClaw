import { randomUUID } from 'node:crypto';
import type { ProjectDto, WorkspaceMode } from '@shared/domain';
import { withTransaction, type SqliteDatabase } from '../database';

interface ProjectRow {
  id: string;
  name: string;
  root_path: string;
  path_missing: number;
  base_branch: string;
  branch_template: string;
  worktree_dir: string;
  init_script: string;
  router_note: string;
  allow_worker_network: number;
  guardrail_override: number;
  default_workspace_mode?: WorkspaceMode;
  enabled_role_ids_json: string;
  writable_roots_json?: string;
  is_active: number;
  created_at: string;
  updated_at: string;
  paused_count?: number;
}

function parseEnabledRoleIds(jsonText: string): string[] {
  try {
    const parsed = JSON.parse(jsonText);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string')
      : [];
  } catch {
    return [];
  }
}

function mapProjectRow(row: ProjectRow): ProjectDto {
  return {
    id: row.id,
    name: row.name,
    rootPath: row.root_path,
    pathMissing: row.path_missing === 1,
    baseBranch: row.base_branch,
    branchTemplate: row.branch_template,
    worktreeDir: row.worktree_dir,
    initScript: row.init_script,
    routerNote: row.router_note,
    allowWorkerNetwork: row.allow_worker_network === 1,
    guardrailOverride: row.guardrail_override === 1,
    defaultWorkspaceMode: row.default_workspace_mode ?? 'direct',
    enabledRoleIds: parseEnabledRoleIds(row.enabled_role_ids_json),
    writableRoots: parseEnabledRoleIds(row.writable_roots_json ?? '[]'),
    isActive: row.is_active === 1,
    pausedCount: row.paused_count ?? 0,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface CreateProjectInput {
  id?: string;
  name: string;
  rootPath: string;
  baseBranch: string;
  worktreeDir: string;
  branchTemplate?: string;
  initScript?: string;
  routerNote?: string;
  allowWorkerNetwork?: boolean;
  defaultWorkspaceMode?: WorkspaceMode;
  enabledRoleIds?: string[];
  activate?: boolean;
}

export interface UpdateProjectInput {
  name?: string;
  baseBranch?: string;
  pathMissing?: boolean;
  branchTemplate?: string;
  worktreeDir?: string;
  initScript?: string;
  routerNote?: string;
  allowWorkerNetwork?: boolean;
  guardrailOverride?: boolean;
  defaultWorkspaceMode?: WorkspaceMode;
  enabledRoleIds?: string[];
  writableRoots?: string[];
}

export class ProjectRepository {
  constructor(private readonly db: SqliteDatabase) {}

  list(): ProjectDto[] {
    const rows = this.db
      .prepare(
        `SELECT p.*,
          (SELECT COUNT(*) FROM requirements r WHERE r.project_id = p.id AND r.status = 'paused') AS paused_count
         FROM projects p
         ORDER BY p.is_active DESC, p.created_at ASC`,
      )
      .all() as ProjectRow[];
    return rows.map(mapProjectRow);
  }

  getById(projectId: string): ProjectDto | null {
    const row = this.db
      .prepare(
        `SELECT p.*,
          (SELECT COUNT(*) FROM requirements r WHERE r.project_id = p.id AND r.status = 'paused') AS paused_count
         FROM projects p WHERE p.id = ?`,
      )
      .get(projectId) as ProjectRow | undefined;
    return row ? mapProjectRow(row) : null;
  }

  getByRootPath(rootPath: string): ProjectDto | null {
    const row = this.db
      .prepare(
        `SELECT p.*,
          (SELECT COUNT(*) FROM requirements r WHERE r.project_id = p.id AND r.status = 'paused') AS paused_count
         FROM projects p WHERE p.root_path = ?`,
      )
      .get(rootPath) as ProjectRow | undefined;
    return row ? mapProjectRow(row) : null;
  }

  getActive(): ProjectDto | null {
    const row = this.db
      .prepare(
        `SELECT p.*,
          (SELECT COUNT(*) FROM requirements r WHERE r.project_id = p.id AND r.status = 'paused') AS paused_count
         FROM projects p WHERE p.is_active = 1 LIMIT 1`,
      )
      .get() as ProjectRow | undefined;
    return row ? mapProjectRow(row) : null;
  }

  create(input: CreateProjectInput): ProjectDto {
    const now = new Date().toISOString();
    const id = input.id ?? `proj-${randomUUID().slice(0, 8)}`;

    withTransaction(this.db, () => {
      if (input.activate) {
        this.db.prepare('UPDATE projects SET is_active = 0').run();
      }
      this.db
        .prepare(
          `INSERT INTO projects (
            id, name, root_path, path_missing, base_branch, branch_template,
            worktree_dir, init_script, router_note, allow_worker_network,
            guardrail_override, default_workspace_mode, enabled_role_ids_json, is_active, created_at, updated_at
          ) VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.name,
          input.rootPath,
          input.baseBranch,
          input.branchTemplate ?? 'sa/{id}-{slug}',
          input.worktreeDir,
          input.initScript ?? '',
          input.routerNote ?? '',
          (input.allowWorkerNetwork ?? true) ? 1 : 0,
          input.defaultWorkspaceMode ?? 'direct',
          JSON.stringify(input.enabledRoleIds ?? []),
          input.activate ? 1 : 0,
          now,
          now,
        );
    });

    const created = this.getById(id);
    if (!created) {
      throw new Error(`Failed to reload project ${id}`);
    }
    return created;
  }

  setActive(projectId: string): ProjectDto | null {
    const now = new Date().toISOString();
    let updated = false;
    withTransaction(this.db, () => {
      const target = this.db
        .prepare('SELECT id FROM projects WHERE id = ?')
        .get(projectId) as { id: string } | undefined;
      if (!target) return;
      this.db.prepare('UPDATE projects SET is_active = 0, updated_at = ?').run(now);
      this.db
        .prepare('UPDATE projects SET is_active = 1, updated_at = ? WHERE id = ?')
        .run(now, projectId);
      updated = true;
    });
    return updated ? this.getById(projectId) : null;
  }

  update(projectId: string, patch: UpdateProjectInput): ProjectDto | null {
    const existing = this.getById(projectId);
    if (!existing) return null;
    const now = new Date().toISOString();

    this.db
      .prepare(
        `UPDATE projects SET
          name = ?,
          base_branch = ?,
          path_missing = ?,
          branch_template = ?,
          worktree_dir = ?,
          init_script = ?,
          router_note = ?,
          allow_worker_network = ?,
          guardrail_override = ?,
          default_workspace_mode = ?,
          enabled_role_ids_json = ?,
          writable_roots_json = ?,
          updated_at = ?
        WHERE id = ?`,
      )
      .run(
        patch.name ?? existing.name,
        patch.baseBranch ?? existing.baseBranch,
        (patch.pathMissing ?? existing.pathMissing) ? 1 : 0,
        patch.branchTemplate ?? existing.branchTemplate,
        patch.worktreeDir ?? existing.worktreeDir,
        patch.initScript ?? existing.initScript,
        patch.routerNote ?? existing.routerNote,
        (patch.allowWorkerNetwork ?? existing.allowWorkerNetwork) ? 1 : 0,
        (patch.guardrailOverride ?? existing.guardrailOverride) ? 1 : 0,
        patch.defaultWorkspaceMode ?? existing.defaultWorkspaceMode,
        JSON.stringify(patch.enabledRoleIds ?? existing.enabledRoleIds),
        JSON.stringify(patch.writableRoots ?? existing.writableRoots),
        now,
        projectId,
      );

    return this.getById(projectId);
  }

  delete(projectId: string): boolean {
    const result = this.db.prepare('DELETE FROM projects WHERE id = ?').run(projectId);
    return result.changes > 0;
  }

  listAffectedByRole(roleId: string): Array<{ id: string; name: string }> {
    const projects = this.list();
    return projects
      .filter((p) => p.enabledRoleIds.includes(roleId))
      .map((p) => ({ id: p.id, name: p.name }));
  }

  pruneMissingRoleIds(validRoleIds: Set<string>): void {
    const now = new Date().toISOString();
    withTransaction(this.db, () => {
      const rows = this.db
        .prepare('SELECT id, enabled_role_ids_json FROM projects')
        .all() as Array<{ id: string; enabled_role_ids_json: string }>;
      const updateStmt = this.db.prepare(
        'UPDATE projects SET enabled_role_ids_json = ?, updated_at = ? WHERE id = ?',
      );
      for (const row of rows) {
        const currentIds = parseEnabledRoleIds(row.enabled_role_ids_json);
        const filtered = currentIds.filter((id) => validRoleIds.has(id));
        if (filtered.length !== currentIds.length) {
          updateStmt.run(JSON.stringify(filtered), now, row.id);
        }
      }
    });
  }

  removeRoleFromAllProjects(roleId: string): void {
    const now = new Date().toISOString();
    withTransaction(this.db, () => {
      const rows = this.db
        .prepare('SELECT id, enabled_role_ids_json FROM projects')
        .all() as Array<{ id: string; enabled_role_ids_json: string }>;
      const updateStmt = this.db.prepare(
        'UPDATE projects SET enabled_role_ids_json = ?, updated_at = ? WHERE id = ?',
      );
      for (const row of rows) {
        const currentIds = parseEnabledRoleIds(row.enabled_role_ids_json);
        const filtered = currentIds.filter((id) => id !== roleId);
        if (filtered.length !== currentIds.length) {
          updateStmt.run(JSON.stringify(filtered), now, row.id);
        }
      }
    });
  }
}
