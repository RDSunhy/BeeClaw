import { randomUUID } from 'node:crypto';
import { formatRoleWithAssignee } from '@shared/constants';
import type {
  DraftFile,
  DraftImage,
  DraftPaste,
  MessageAttachments,
  MessageDto,
  MessageKind,
  RequirementChip,
  RouterThoughtPayload,
  SessionDraft,
  SessionDto,
} from '@shared/domain';
import { withTransaction, type SqliteDatabase } from '../database';

interface SessionRow {
  id: string;
  project_id: string;
  title: string;
  router_thread_id: string | null;
  last_active_at: string;
  created_at: string;
  updated_at: string;
  need_you_count?: number;
  has_abnormal?: number;
  running_count?: number;
  queued_count?: number;
  review_count?: number;
  total_requirements?: number;
  completed_requirements?: number;
  active_role_snapshot_json?: string | null;
  last_message_preview?: string | null;
}

const SESSION_AGGREGATE_COLUMNS = `s.*,
  (SELECT COUNT(*) FROM requirements r
   WHERE r.session_id = s.id
     AND r.status IN ('blocked','failed','interrupted','decision','review')) AS need_you_count,
  (SELECT COUNT(*) FROM requirements r
   WHERE r.session_id = s.id
     AND r.status IN ('blocked','failed','interrupted')) AS has_abnormal,
  (SELECT COUNT(*) FROM requirements r
   WHERE r.session_id = s.id
     AND (r.status = 'running' OR (r.status = 'decision' AND r.pending_interaction_type = 'guardrail' AND r.active_execution_id IS NOT NULL))) AS running_count,
  (SELECT COUNT(*) FROM requirements r
   WHERE r.session_id = s.id
     AND r.status = 'queued') AS queued_count,
  (SELECT COUNT(*) FROM requirements r
   WHERE r.session_id = s.id
     AND r.status = 'review') AS review_count,
  (SELECT COUNT(*) FROM requirements r
   WHERE r.session_id = s.id) AS total_requirements,
  (SELECT COUNT(*) FROM requirements r
   WHERE r.session_id = s.id
     AND r.status = 'completed') AS completed_requirements,
  (SELECT rs.role_snapshot_json
   FROM requirements r
   JOIN requirement_stages rs ON rs.id = r.current_stage_id
   WHERE r.session_id = s.id AND r.status = 'running'
   ORDER BY r.updated_at DESC, r.id DESC LIMIT 1) AS active_role_snapshot_json,
  (SELECT m.content_text FROM messages m
   WHERE m.session_id = s.id AND LENGTH(TRIM(m.content_text)) > 0
   ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1) AS last_message_preview`;

interface DraftRow {
  session_id: string;
  text_content: string;
  images_json: string;
  files_json: string;
  pastes_json: string;
  updated_at: string;
}

interface MessageRow {
  id: string;
  session_id: string;
  kind: MessageKind;
  content_text: string;
  attachments_json: string | null;
  thought_json: string | null;
  card_payload_json: string | null;
  chips_json: string | null;
  requirement_id?: number | null;
  stage_id?: string | null;
  interaction_id?: string | null;
  created_at: string;
}

function safeParseJson<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function compactPreview(raw: string | null | undefined, maxLen = 60): string | null {
  if (!raw) return null;
  const normalized = raw.replace(/\s+/g, ' ').trim();
  if (!normalized) return null;
  if (normalized.length <= maxLen) return normalized;
  return `${normalized.slice(0, maxLen - 1)}…`;
}

function mapSessionRow(row: SessionRow): SessionDto {
  const activeSnapshot = safeParseJson<{ roleName?: string; assignee?: string } | null>(
    row.active_role_snapshot_json ?? null,
    null,
  );
  const activeRoleName = activeSnapshot?.roleName?.trim() || '';
  return {
    id: row.id,
    projectId: row.project_id,
    title: row.title,
    routerThreadId: row.router_thread_id,
    lastActiveAt: row.last_active_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    needYouCount: row.need_you_count ?? 0,
    hasAbnormal: (row.has_abnormal ?? 0) > 0,
    runningCount: row.running_count ?? 0,
    queuedCount: row.queued_count ?? 0,
    reviewCount: row.review_count ?? 0,
    totalRequirements: row.total_requirements ?? 0,
    completedRequirements: row.completed_requirements ?? 0,
    activeRoleLabel: activeRoleName
      ? formatRoleWithAssignee(activeRoleName, activeSnapshot?.assignee ?? '')
      : null,
    lastMessagePreview: compactPreview(row.last_message_preview),
  };
}

function mapMessageRow(row: MessageRow): MessageDto {
  return {
    id: row.id,
    sessionId: row.session_id,
    kind: row.kind,
    contentText: row.content_text,
    attachments: safeParseJson<MessageAttachments | null>(row.attachments_json, null),
    thought: safeParseJson<RouterThoughtPayload | null>(row.thought_json, null),
    cardPayload: safeParseJson<Record<string, unknown> | null>(row.card_payload_json, null),
    chips: safeParseJson<RequirementChip[] | null>(row.chips_json, null),
    requirementId: row.requirement_id ?? null,
    stageId: row.stage_id ?? null,
    interactionId: row.interaction_id ?? null,
    createdAt: row.created_at,
  };
}

export class SessionRepository {
  constructor(private readonly db: SqliteDatabase) {}

  listByProject(projectId: string): SessionDto[] {
    const rows = this.db
      .prepare(
        `SELECT ${SESSION_AGGREGATE_COLUMNS}
         FROM sessions s
         WHERE s.project_id = ?
         ORDER BY s.last_active_at DESC, s.created_at DESC`,
      )
      .all(projectId) as SessionRow[];
    return rows.map(mapSessionRow);
  }

  searchByProject(
    projectId: string,
    query: string,
  ): Array<SessionDto & { snippet?: string; matchedMessageId?: string }> {
    const trimmed = query.trim();
    if (!trimmed) {
      return this.listByProject(projectId);
    }

    const pattern = `%${trimmed}%`;
    const sessions = this.listByProject(projectId);
    const matchingMsgStmt = this.db.prepare(
      `SELECT id, content_text FROM messages
       WHERE session_id = ? AND content_text LIKE ?
       ORDER BY created_at DESC, rowid DESC LIMIT 1`,
    );

    const results: Array<SessionDto & { snippet?: string; matchedMessageId?: string }> = [];
    const lowerQuery = trimmed.toLowerCase();

    for (const session of sessions) {
      const titleMatch = session.title.toLowerCase().includes(lowerQuery);
      const msgRow = matchingMsgStmt.get(session.id, pattern) as
        | { id: string; content_text: string }
        | undefined;
      if (titleMatch || msgRow) {
        results.push({
          ...session,
          snippet: msgRow?.content_text.slice(0, 120),
          matchedMessageId: msgRow?.id,
        });
      }
    }

    return results;
  }

  getByIdScoped(projectId: string, sessionId: string): SessionDto | null {
    const row = this.db
      .prepare(
        `SELECT ${SESSION_AGGREGATE_COLUMNS}
         FROM sessions s
         WHERE s.id = ? AND s.project_id = ?`,
      )
      .get(sessionId, projectId) as SessionRow | undefined;
    return row ? mapSessionRow(row) : null;
  }

  getByIdUnsafe(sessionId: string): SessionDto | null {
    const row = this.db
      .prepare('SELECT * FROM sessions WHERE id = ?')
      .get(sessionId) as SessionRow | undefined;
    return row ? mapSessionRow(row) : null;
  }

  create(projectId: string, title = '新会话'): SessionDto {
    const now = new Date().toISOString();
    const id = `sess-${randomUUID().slice(0, 8)}`;

    withTransaction(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO sessions (id, project_id, title, router_thread_id, last_active_at, created_at, updated_at)
           VALUES (?, ?, ?, NULL, ?, ?, ?)`,
        )
        .run(id, projectId, title, now, now, now);

      this.db
        .prepare(
          `INSERT INTO session_drafts (session_id, text_content, images_json, files_json, pastes_json, updated_at)
           VALUES (?, '', '[]', '[]', '[]', ?)`,
        )
        .run(id, now);
    });

    const created = this.getByIdScoped(projectId, id);
    if (!created) {
      throw new Error(`Failed to reload session ${id}`);
    }
    return created;
  }

  rename(projectId: string, sessionId: string, title: string): SessionDto | null {
    const now = new Date().toISOString();
    const res = this.db
      .prepare('UPDATE sessions SET title = ?, updated_at = ? WHERE id = ? AND project_id = ?')
      .run(title, now, sessionId, projectId);
    if (res.changes === 0) return null;
    return this.getByIdScoped(projectId, sessionId);
  }

  delete(projectId: string, sessionId: string): boolean {
    const res = this.db
      .prepare('DELETE FROM sessions WHERE id = ? AND project_id = ?')
      .run(sessionId, projectId);
    return res.changes > 0;
  }

  touch(sessionId: string, atIso = new Date().toISOString()): void {
    this.db
      .prepare('UPDATE sessions SET last_active_at = ?, updated_at = ? WHERE id = ?')
      .run(atIso, atIso, sessionId);
  }

  updateRouterThreadId(sessionId: string, threadId: string | null): void {
    const now = new Date().toISOString();
    this.db
      .prepare('UPDATE sessions SET router_thread_id = ?, updated_at = ? WHERE id = ?')
      .run(threadId, now, sessionId);
  }

  getDraft(projectId: string, sessionId: string): SessionDraft | null {
    const session = this.getByIdScoped(projectId, sessionId);
    if (!session) return null;

    const row = this.db
      .prepare('SELECT * FROM session_drafts WHERE session_id = ?')
      .get(sessionId) as DraftRow | undefined;

    if (!row) {
      return {
        sessionId,
        textContent: '',
        images: [],
        files: [],
        pastes: [],
        updatedAt: session.updatedAt,
      };
    }

    return {
      sessionId: row.session_id,
      textContent: row.text_content,
      images: safeParseJson<DraftImage[]>(row.images_json, []),
      files: safeParseJson<DraftFile[]>(row.files_json, []),
      pastes: safeParseJson<DraftPaste[]>(row.pastes_json, []),
      updatedAt: row.updated_at,
    };
  }

  saveDraft(
    projectId: string,
    sessionId: string,
    draft: {
      textContent: string;
      images: DraftImage[];
      files: DraftFile[];
      pastes: DraftPaste[];
    },
  ): SessionDraft | null {
    const session = this.getByIdScoped(projectId, sessionId);
    if (!session) return null;
    const now = new Date().toISOString();

    this.db
      .prepare(
        `INSERT INTO session_drafts (session_id, text_content, images_json, files_json, pastes_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           text_content = excluded.text_content,
           images_json = excluded.images_json,
           files_json = excluded.files_json,
           pastes_json = excluded.pastes_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        sessionId,
        draft.textContent,
        JSON.stringify(draft.images),
        JSON.stringify(draft.files),
        JSON.stringify(draft.pastes),
        now,
      );

    return this.getDraft(projectId, sessionId);
  }

  listMessages(projectId: string, sessionId: string): MessageDto[] | null {
    const session = this.getByIdScoped(projectId, sessionId);
    if (!session) return null;
    const rows = this.db
      .prepare('SELECT * FROM messages WHERE session_id = ? ORDER BY created_at ASC, rowid ASC')
      .all(sessionId) as MessageRow[];
    return rows.map(mapMessageRow);
  }

  listMessagesPage(
    projectId: string,
    sessionId: string,
    options: { limit?: number; beforeMessageId?: string } = {},
  ): { messages: MessageDto[]; hasMore: boolean; totalCount: number } | null {
    const session = this.getByIdScoped(projectId, sessionId);
    if (!session) return null;
    const limit = Math.max(1, Math.min(200, options.limit ?? 50));

    const totalRow = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM messages WHERE session_id = ?')
      .get(sessionId) as { cnt: number };
    const totalCount = totalRow.cnt;

    let cursorRowId: number | null = null;
    if (options.beforeMessageId) {
      const cursorRow = this.db
        .prepare('SELECT rowid FROM messages WHERE id = ? AND session_id = ?')
        .get(options.beforeMessageId, sessionId) as { rowid: number } | undefined;
      cursorRowId = cursorRow?.rowid ?? null;
    }

    const rows =
      cursorRowId !== null
        ? (this.db
            .prepare(
              `SELECT * FROM messages
               WHERE session_id = ? AND rowid < ?
               ORDER BY rowid DESC LIMIT ?`,
            )
            .all(sessionId, cursorRowId, limit + 1) as MessageRow[])
        : (this.db
            .prepare(
              `SELECT * FROM messages
               WHERE session_id = ?
               ORDER BY rowid DESC LIMIT ?`,
            )
            .all(sessionId, limit + 1) as MessageRow[]);

    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    pageRows.reverse();
    return {
      messages: pageRows.map(mapMessageRow),
      hasMore,
      totalCount,
    };
  }

  getLatestUserMessage(sessionId: string): MessageDto | null {
    const row = this.db
      .prepare(
        `SELECT * FROM messages
         WHERE session_id = ? AND kind = 'user'
         ORDER BY rowid DESC LIMIT 1`,
      )
      .get(sessionId) as MessageRow | undefined;
    return row ? mapMessageRow(row) : null;
  }

  getMessageByIdUnsafe(messageId: string): MessageDto | null {
    const row = this.db
      .prepare('SELECT * FROM messages WHERE id = ?')
      .get(messageId) as MessageRow | undefined;
    return row ? mapMessageRow(row) : null;
  }

  getRollingSummary(sessionId: string): string {
    const row = this.db
      .prepare('SELECT rolling_summary FROM sessions WHERE id = ?')
      .get(sessionId) as { rolling_summary?: string } | undefined;
    return row?.rolling_summary ?? '';
  }

  updateRollingSummary(sessionId: string, summary: string): void {
    this.db
      .prepare('UPDATE sessions SET rolling_summary = ? WHERE id = ?')
      .run(summary, sessionId);
  }

  getRouterTokens(sessionId: string): number {
    const row = this.db
      .prepare('SELECT router_tokens FROM sessions WHERE id = ?')
      .get(sessionId) as { router_tokens?: number } | undefined;
    return row?.router_tokens ?? 0;
  }

  addRouterTokens(sessionId: string, deltaTokens: number): number {
    if (!Number.isFinite(deltaTokens) || deltaTokens <= 0) {
      return this.getRouterTokens(sessionId);
    }
    this.db
      .prepare('UPDATE sessions SET router_tokens = COALESCE(router_tokens, 0) + ? WHERE id = ?')
      .run(Math.round(deltaTokens), sessionId);
    return this.getRouterTokens(sessionId);
  }

  listMessagesUnsafe(sessionId: string, limit = 30): MessageDto[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM (
           SELECT * FROM messages WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?
         ) ORDER BY created_at ASC`,
      )
      .all(sessionId, limit) as MessageRow[];
    return rows.map(mapMessageRow);
  }

  getMessageScoped(projectId: string, sessionId: string, messageId: string): MessageDto | null {
    const row = this.db
      .prepare(
        `SELECT m.* FROM messages m
         JOIN sessions s ON s.id = m.session_id
         WHERE m.id = ? AND m.session_id = ? AND s.project_id = ?`,
      )
      .get(messageId, sessionId, projectId) as MessageRow | undefined;
    return row ? mapMessageRow(row) : null;
  }

  insertMessage(input: {
    id?: string;
    sessionId: string;
    kind: MessageKind;
    contentText: string;
    attachments?: MessageAttachments | null;
    thought?: RouterThoughtPayload | null;
    cardPayload?: Record<string, unknown> | null;
    chips?: RequirementChip[] | null;
    requirementId?: number | null;
    stageId?: string | null;
    interactionId?: string | null;
    createdAt?: string;
  }): MessageDto {
    const now = input.createdAt ?? new Date().toISOString();
    const id = input.id ?? `msg-${randomUUID().slice(0, 10)}`;

    withTransaction(this.db, () => {
      this.db
        .prepare(
          `INSERT INTO messages (
            id, session_id, kind, content_text, attachments_json,
            thought_json, card_payload_json, chips_json,
            requirement_id, stage_id, interaction_id, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.sessionId,
          input.kind,
          input.contentText,
          input.attachments ? JSON.stringify(input.attachments) : null,
          input.thought ? JSON.stringify(input.thought) : null,
          input.cardPayload ? JSON.stringify(input.cardPayload) : null,
          input.chips ? JSON.stringify(input.chips) : null,
          input.requirementId ?? null,
          input.stageId ?? null,
          input.interactionId ?? null,
          now,
        );
      this.touch(input.sessionId, now);
    });

    const row = this.db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as MessageRow;
    return mapMessageRow(row);
  }

  findLatestRequirementMessage(
    sessionId: string,
    requirementId: number,
    kind: MessageKind,
    options?: { stageId?: string | null; interactionId?: string | null },
  ): MessageDto | null {
    let sql = `SELECT * FROM messages WHERE session_id = ? AND requirement_id = ? AND kind = ?`;
    const params: Array<string | number> = [sessionId, requirementId, kind];
    if (options?.stageId) {
      sql += ` AND stage_id = ?`;
      params.push(options.stageId);
    }
    if (options?.interactionId) {
      sql += ` AND interaction_id = ?`;
      params.push(options.interactionId);
    }
    sql += ` ORDER BY created_at DESC, rowid DESC LIMIT 1`;
    const row = this.db.prepare(sql).get(...params) as MessageRow | undefined;
    return row ? mapMessageRow(row) : null;
  }

  listRequirementMessagesByKind(
    sessionId: string,
    requirementId: number,
    kind: MessageKind,
  ): MessageDto[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM messages
         WHERE session_id = ? AND requirement_id = ? AND kind = ?
         ORDER BY created_at DESC, rowid DESC`,
      )
      .all(sessionId, requirementId, kind) as MessageRow[];
    return rows.map(mapMessageRow);
  }

  updateMessage(
    messageId: string,
    patch: {
      contentText?: string;
      thought?: RouterThoughtPayload | null;
      cardPayload?: Record<string, unknown> | null;
      chips?: RequirementChip[] | null;
    },
  ): MessageDto | null {
    const row = this.db.prepare('SELECT * FROM messages WHERE id = ?').get(messageId) as
      | MessageRow
      | undefined;
    if (!row) return null;

    const current = mapMessageRow(row);
    const nextContent = patch.contentText ?? current.contentText;
    const nextThought = patch.thought === undefined ? current.thought : patch.thought;
    const nextCard = patch.cardPayload === undefined ? current.cardPayload : patch.cardPayload;
    const nextChips = patch.chips === undefined ? current.chips : patch.chips;

    this.db
      .prepare(
        `UPDATE messages SET
           content_text = ?,
           thought_json = ?,
           card_payload_json = ?,
           chips_json = ?
         WHERE id = ?`,
      )
      .run(
        nextContent,
        nextThought ? JSON.stringify(nextThought) : null,
        nextCard ? JSON.stringify(nextCard) : null,
        nextChips ? JSON.stringify(nextChips) : null,
        messageId,
      );

    const updated = this.db.prepare('SELECT * FROM messages WHERE id = ?').get(messageId) as MessageRow;
    return mapMessageRow(updated);
  }

  markStaleConfirmCards(sessionId: string, excludeMessageId?: string): MessageDto[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM messages
         WHERE session_id = ? AND kind = 'confirm'`,
      )
      .all(sessionId) as MessageRow[];

    const updated: MessageDto[] = [];
    withTransaction(this.db, () => {
      for (const row of rows) {
        if (excludeMessageId && row.id === excludeMessageId) continue;
        const payload = safeParseJson<Record<string, unknown> | null>(row.card_payload_json, null);
        if (payload && payload.status === 'pending') {
          const nextPayload = {
            ...payload,
            status: 'stale',
            cardVersion: Number(payload.cardVersion ?? 1) + 1,
          };
          this.db
            .prepare('UPDATE messages SET card_payload_json = ? WHERE id = ?')
            .run(JSON.stringify(nextPayload), row.id);
          const refreshed = this.db
            .prepare('SELECT * FROM messages WHERE id = ?')
            .get(row.id) as MessageRow;
          updated.push(mapMessageRow(refreshed));
        }
      }
    });
    return updated;
  }
}
