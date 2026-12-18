import { randomUUID } from 'node:crypto';
import type { SqliteDatabase } from '../database';

export interface ProjectWorklogEntry {
  id: string;
  projectId: string;
  requirementId: number;
  title: string;
  summary: string;
  touchedFiles: string[];
  finalCommitSha: string | null;
  createdAt: string;
}

interface WorklogRow {
  id: string;
  project_id: string;
  requirement_id: number;
  title: string;
  summary: string;
  touched_files_json: string;
  final_commit_sha: string | null;
  created_at: string;
}

function mapWorklogRow(row: WorklogRow): ProjectWorklogEntry {
  let touchedFiles: string[] = [];
  try {
    const parsed = JSON.parse(row.touched_files_json);
    if (Array.isArray(parsed)) {
      touchedFiles = parsed.filter((item): item is string => typeof item === 'string');
    }
  } catch {
    touchedFiles = [];
  }
  return {
    id: row.id,
    projectId: row.project_id,
    requirementId: row.requirement_id,
    title: row.title,
    summary: row.summary,
    touchedFiles,
    finalCommitSha: row.final_commit_sha,
    createdAt: row.created_at,
  };
}

/**
 * 项目级已完成工作日志仓库，严格按 project_id 隔离存储与检索（D12/D58）。
 */
export class WorklogRepository {
  constructor(private readonly db: SqliteDatabase) {}

  record(input: {
    projectId: string;
    requirementId: number;
    title: string;
    summary: string;
    touchedFiles?: string[];
    finalCommitSha?: string | null;
  }): ProjectWorklogEntry {
    const id = `wlog-${randomUUID().slice(0, 10)}`;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO project_worklogs (
          id, project_id, requirement_id, title, summary, touched_files_json, final_commit_sha, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.projectId,
        input.requirementId,
        input.title,
        input.summary,
        JSON.stringify(input.touchedFiles ?? []),
        input.finalCommitSha ?? null,
        now,
      );
    const row = this.db
      .prepare('SELECT * FROM project_worklogs WHERE id = ?')
      .get(id) as WorklogRow;
    return mapWorklogRow(row);
  }

  listRecentByProject(projectId: string, limit = 5): ProjectWorklogEntry[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM project_worklogs
         WHERE project_id = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(projectId, Math.max(1, Math.min(20, limit))) as WorklogRow[];
    return rows.map(mapWorklogRow);
  }
}
