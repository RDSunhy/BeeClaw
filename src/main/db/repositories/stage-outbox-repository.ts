import { randomUUID } from 'node:crypto';
import type { MessageAttachments } from '@shared/domain';
import { withTransaction, type SqliteDatabase } from '../database';

export type StageOutboxKind =
  | 'decision_reply'
  | 'guardrail_reply'
  | 'write_access_reply'
  | 'direct_rework'
  | 'direct_retry_hint'
  | 'user_followup'
  | 'nudge_reminder'
  | 'new_memory';

export interface StageOutboxItem {
  id: string;
  projectId: string;
  sessionId: string;
  requirementId: number;
  stageId: string;
  kind: StageOutboxKind;
  contentText: string;
  attachments: MessageAttachments | null;
  consumedAt: string | null;
  createdAt: string;
}

interface StageOutboxRow {
  id: string;
  project_id: string;
  session_id: string;
  requirement_id: number;
  stage_id: string;
  kind: StageOutboxKind;
  content_text: string;
  attachments_json: string | null;
  consumed_at: string | null;
  created_at: string;
}

function mapOutboxRow(row: StageOutboxRow): StageOutboxItem {
  let attachments: MessageAttachments | null = null;
  if (row.attachments_json) {
    try {
      attachments = JSON.parse(row.attachments_json) as MessageAttachments;
    } catch {
      attachments = null;
    }
  }
  return {
    id: row.id,
    projectId: row.project_id,
    sessionId: row.session_id,
    requirementId: row.requirement_id,
    stageId: row.stage_id,
    kind: row.kind,
    contentText: row.content_text,
    attachments,
    consumedAt: row.consumed_at,
    createdAt: row.created_at,
  };
}

/**
 * 阶段增量信箱仓库（带 project_id / session_id 硬隔离），
 * 仅在续跑或新开阶段时按需消费，避免重复拼接首轮全量 Prompt。
 */
export class StageOutboxRepository {
  constructor(private readonly db: SqliteDatabase) {}

  enqueue(input: {
    projectId: string;
    sessionId: string;
    requirementId: number;
    stageId: string;
    kind: StageOutboxKind;
    contentText: string;
    attachments?: MessageAttachments | null;
  }): StageOutboxItem {
    const id = `obx-${randomUUID().slice(0, 10)}`;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO stage_outbox (
          id, project_id, session_id, requirement_id, stage_id, kind,
          content_text, attachments_json, consumed_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
      )
      .run(
        id,
        input.projectId,
        input.sessionId,
        input.requirementId,
        input.stageId,
        input.kind,
        input.contentText,
        input.attachments ? JSON.stringify(input.attachments) : null,
        now,
      );
    const row = this.db
      .prepare('SELECT * FROM stage_outbox WHERE id = ?')
      .get(id) as StageOutboxRow;
    return mapOutboxRow(row);
  }

  listPendingForStage(stageId: string): StageOutboxItem[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM stage_outbox
         WHERE stage_id = ? AND consumed_at IS NULL
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(stageId) as StageOutboxRow[];
    return rows.map(mapOutboxRow);
  }

  listPendingFollowupTexts(requirementId: number): string[] {
    const rows = this.db
      .prepare(
        `SELECT content_text FROM stage_outbox
         WHERE requirement_id = ? AND kind = 'user_followup' AND consumed_at IS NULL
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(requirementId) as Array<{ content_text: string }>;
    return rows.map((r) => r.content_text);
  }

  countPendingFollowups(requirementId: number): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM stage_outbox
         WHERE requirement_id = ? AND kind = 'user_followup' AND consumed_at IS NULL`,
      )
      .get(requirementId) as { cnt: number };
    return row.cnt;
  }

  markConsumedByIds(ids: readonly string[]): number {
    if (ids.length === 0) return 0;
    const now = new Date().toISOString();
    const placeholders = ids.map(() => '?').join(',');
    const res = this.db
      .prepare(
        `UPDATE stage_outbox SET consumed_at = ?
         WHERE id IN (${placeholders}) AND consumed_at IS NULL`,
      )
      .run(now, ...ids);
    return res.changes;
  }

  consumeForStage(stageId: string): StageOutboxItem[] {
    let items: StageOutboxItem[] = [];
    const now = new Date().toISOString();
    withTransaction(this.db, () => {
      const rows = this.db
        .prepare(
          `SELECT * FROM stage_outbox
           WHERE stage_id = ? AND consumed_at IS NULL
           ORDER BY created_at ASC, rowid ASC`,
        )
        .all(stageId) as StageOutboxRow[];
      items = rows.map(mapOutboxRow);
      if (items.length > 0) {
        this.db
          .prepare(
            `UPDATE stage_outbox SET consumed_at = ?
             WHERE stage_id = ? AND consumed_at IS NULL`,
          )
          .run(now, stageId);
      }
    });
    return items;
  }

  consumePendingFollowupsForRequirement(requirementId: number): StageOutboxItem[] {
    let items: StageOutboxItem[] = [];
    const now = new Date().toISOString();
    withTransaction(this.db, () => {
      const rows = this.db
        .prepare(
          `SELECT * FROM stage_outbox
           WHERE requirement_id = ? AND kind = 'user_followup' AND consumed_at IS NULL
           ORDER BY created_at ASC, rowid ASC`,
        )
        .all(requirementId) as StageOutboxRow[];
      items = rows.map(mapOutboxRow);
      if (items.length > 0) {
        this.db
          .prepare(
            `UPDATE stage_outbox SET consumed_at = ?
             WHERE requirement_id = ? AND kind = 'user_followup' AND consumed_at IS NULL`,
          )
          .run(now, requirementId);
      }
    });
    return items;
  }
}
