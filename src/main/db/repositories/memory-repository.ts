import { randomUUID } from 'node:crypto';
import type { MemoryDto, MemoryType } from '@shared/domain';
import type { SqliteDatabase } from '../database';

interface MemoryRow {
  id: string;
  project_id: string;
  memory_type: MemoryType;
  content: string;
  source: string;
  enabled: number;
  created_at: string;
  updated_at: string;
}

function mapMemoryRow(row: MemoryRow): MemoryDto {
  return {
    id: row.id,
    projectId: row.project_id,
    memoryType: row.memory_type,
    content: row.content,
    source: row.source,
    enabled: row.enabled === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface UpsertMemoryInput {
  id?: string;
  projectId: string;
  memoryType: MemoryType;
  content: string;
  source: string;
  enabled?: boolean;
}

export class MemoryRepository {
  constructor(private readonly db: SqliteDatabase) {}

  listByProject(projectId: string): MemoryDto[] {
    const rows = this.db
      .prepare('SELECT * FROM memories WHERE project_id = ? ORDER BY created_at DESC')
      .all(projectId) as MemoryRow[];
    return rows.map(mapMemoryRow);
  }

  listEnabledByProject(projectId: string): MemoryDto[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM memories WHERE project_id = ? AND enabled = 1 ORDER BY created_at ASC',
      )
      .all(projectId) as MemoryRow[];
    return rows.map(mapMemoryRow);
  }

  getByIdScoped(projectId: string, memoryId: string): MemoryDto | null {
    const row = this.db
      .prepare('SELECT * FROM memories WHERE id = ? AND project_id = ?')
      .get(memoryId, projectId) as MemoryRow | undefined;
    return row ? mapMemoryRow(row) : null;
  }

  upsert(input: UpsertMemoryInput): MemoryDto {
    const now = new Date().toISOString();
    const id = input.id ?? `mem-${randomUUID().slice(0, 8)}`;
    const existing = this.getByIdScoped(input.projectId, id);

    this.db
      .prepare(
        `INSERT INTO memories (id, project_id, memory_type, content, source, enabled, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           memory_type = excluded.memory_type,
           content = excluded.content,
           source = excluded.source,
           enabled = excluded.enabled,
           updated_at = excluded.updated_at`,
      )
      .run(
        id,
        input.projectId,
        input.memoryType,
        input.content,
        input.source,
        (input.enabled ?? existing?.enabled ?? true) ? 1 : 0,
        existing?.createdAt ?? now,
        now,
      );

    const saved = this.getByIdScoped(input.projectId, id);
    if (!saved) {
      throw new Error(`Failed to reload memory ${id}`);
    }
    return saved;
  }

  toggleEnabled(projectId: string, memoryId: string, enabled: boolean): MemoryDto | null {
    const now = new Date().toISOString();
    const res = this.db
      .prepare('UPDATE memories SET enabled = ?, updated_at = ? WHERE id = ? AND project_id = ?')
      .run(enabled ? 1 : 0, now, memoryId, projectId);
    if (res.changes === 0) return null;
    return this.getByIdScoped(projectId, memoryId);
  }

  delete(projectId: string, memoryId: string): boolean {
    const res = this.db
      .prepare('DELETE FROM memories WHERE id = ? AND project_id = ?')
      .run(memoryId, projectId);
    return res.changes > 0;
  }
}
