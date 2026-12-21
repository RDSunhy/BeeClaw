import { randomUUID } from 'node:crypto';
import { ENGINE_LABELS } from '@shared/constants';
import type {
  DiffViolation,
  GlobalCapsuleSummary,
  NextOwner,
  PauseReason,
  PendingDecisionPayload,
  PendingGuardrailPayload,
  PendingInteractionType,
  PipelineTemplateId,
  RequirementCardDto,
  RequirementPipelineSpec,
  RequirementStatus,
  ReviewKind,
  RoleSnapshot,
  StageBrief,
  StageInputSource,
  StageStatus,
  TokenUsageSnapshot,
  WorkspaceMode,
} from '@shared/domain';
import { withTransaction, type SqliteDatabase } from '../database';

export function deriveNextOwner(status: RequirementStatus, reviewKind?: ReviewKind | null): NextOwner {
  if (status === 'queued' || status === 'running') {
    return 'worker';
  }
  if (status === 'completed' || status === 'stopped') {
    return 'none';
  }
  if (status === 'review' && !reviewKind) {
    return 'pipeline';
  }
  return 'user';
}

interface RequirementJoinedRow {
  id: number;
  project_id: string;
  session_id: string;
  title: string;
  status: RequirementStatus;
  review_kind: ReviewKind | null;
  pause_reason: PauseReason | null;
  paused_from_status: 'running' | 'queued' | null;
  priority_tier: 0 | 1;
  queue_order: number;
  auto_relay_hops: number;
  current_stage_id: string | null;
  current_role_id: string;
  active_execution_id: string | null;
  pending_interaction_id: string | null;
  pending_interaction_type: PendingInteractionType | null;
  auto_retry_count: number;
  manual_retry_count: number;
  last_activity_at: string | null;
  worktree_path: string | null;
  branch_name: string | null;
  workspace_mode?: WorkspaceMode;
  base_branch: string | null;
  base_commit_sha: string | null;
  final_commit_sha: string | null;
  last_report_summary: string;
  status_sub_info: string;
  diff_violations_json: string;
  created_at: string;
  updated_at: string;
  stage_role_snapshot_json: string | null;
  stage_usage_json: string | null;
  stage_started_at?: string | null;
  source_message_id?: string | null;
  source_user_text?: string | null;
  pipeline_template_id?: PipelineTemplateId | null;
  pipeline_json?: string | null;
  current_node_id?: string | null;
  rework_round?: number;
  next_owner?: NextOwner;
}

export interface RequirementInternalRecord extends RequirementCardDto {
  autoRetryCount: number;
  manualRetryCount: number;
  lastActivityAt: string | null;
}

function safeJson<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export class RequirementRepository {
  constructor(private readonly db: SqliteDatabase) {}

  private hydrateRow(row: RequirementJoinedRow): RequirementInternalRecord {
    const snapshot = safeJson<RoleSnapshot | null>(row.stage_role_snapshot_json, null);
    const usage = safeJson<TokenUsageSnapshot | null>(row.stage_usage_json, null);
    const diffViolations = safeJson<DiffViolation[]>(row.diff_violations_json, []);

    const engine = snapshot?.engine ?? 'codex';
    const roleName = snapshot?.roleName ?? row.current_role_id;
    const assignee = snapshot?.assignee ?? '';
    const model = snapshot?.model ?? '';

    let pendingDecision: PendingDecisionPayload | null = null;
    let pendingGuardrail: PendingGuardrailPayload | null = null;

    if (row.pending_interaction_id && row.pending_interaction_type === 'decision') {
      const decEvents = this.db
        .prepare(
          `SELECT payload_json FROM worker_events
           WHERE requirement_id = ? AND event_type = 'decision'
           ORDER BY id DESC LIMIT 10`,
        )
        .all(row.id) as Array<{ payload_json: string }>;
      for (const ev of decEvents) {
        const payload = safeJson<Record<string, unknown>>(ev.payload_json, {});
        if (payload.interactionId === row.pending_interaction_id) {
          pendingDecision = {
            interactionId: String(payload.interactionId),
            question: String(payload.question ?? ''),
            context: String(payload.context ?? ''),
            options: Array.isArray(payload.options)
              ? (payload.options as PendingDecisionPayload['options'])
              : [],
          };
          break;
        }
      }
    } else if (row.pending_interaction_id && row.pending_interaction_type === 'guardrail') {
      const grdEvents = this.db
        .prepare(
          `SELECT payload_json FROM worker_events
           WHERE requirement_id = ? AND event_type = 'guardrail'
           ORDER BY id DESC LIMIT 10`,
        )
        .all(row.id) as Array<{ payload_json: string }>;
      for (const ev of grdEvents) {
        const payload = safeJson<Record<string, unknown>>(ev.payload_json, {});
        if (payload.interactionId === row.pending_interaction_id) {
          pendingGuardrail = {
            interactionId: String(payload.interactionId),
            executionId: String(payload.executionId ?? row.active_execution_id ?? ''),
            ruleId: String(payload.ruleId ?? ''),
            ruleName: String(payload.ruleName ?? ''),
            toolName: String(payload.toolName ?? 'shell'),
            commandOrPath: String(payload.commandOrPath ?? ''),
            ...(payload.accessRequest
              ? {
                  accessRequest: payload.accessRequest as PendingGuardrailPayload['accessRequest'],
                }
              : {}),
          };
          break;
        }
      }
    }

    const directInputs = this.db
      .prepare(
        `SELECT payload_json FROM worker_events
         WHERE requirement_id = ? AND event_type = 'direct_input'
         ORDER BY id ASC`,
      )
      .all(row.id) as Array<{ payload_json: string }>;
    let pendingFollowupCount = 0;
    for (const ev of directInputs) {
      const payload = safeJson<Record<string, unknown>>(ev.payload_json, {});
      if (payload.source === 'router_followup' && payload.delivered === false) {
        pendingFollowupCount += 1;
      }
    }

    const outboxPendingRow = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM stage_outbox
         WHERE requirement_id = ? AND kind = 'user_followup' AND consumed_at IS NULL`,
      )
      .get(row.id) as { cnt: number };
    pendingFollowupCount += outboxPendingRow.cnt;

    const pipeline = safeJson<RequirementPipelineSpec | null>(row.pipeline_json ?? null, null);

    const fileEvents = this.db
      .prepare(
        `SELECT payload_json FROM worker_events
         WHERE requirement_id = ? AND event_type = 'file_change'`,
      )
      .all(row.id) as Array<{ payload_json: string }>;
    let diffStats: RequirementCardDto['diffStats'] = null;
    if (fileEvents.length > 0) {
      let additions = 0;
      let deletions = 0;
      const files = new Set<string>();
      for (const ev of fileEvents) {
        const payload = safeJson<Record<string, unknown>>(ev.payload_json, {});
        additions += Number(payload.additions ?? 0);
        deletions += Number(payload.deletions ?? 0);
        const changes = payload.changes;
        if (Array.isArray(changes)) {
          for (const ch of changes) {
            if (ch && typeof ch === 'object' && 'path' in ch) {
              files.add(String((ch as { path: unknown }).path));
            }
          }
        }
      }
      diffStats = {
        additions: additions || fileEvents.length * 12,
        deletions: deletions || fileEvents.length * 3,
        filesCount: files.size || fileEvents.length,
      };
    }

    const stageRows = this.db
      .prepare(
        `SELECT id, role_snapshot_json, status, started_at, ended_at FROM requirement_stages
         WHERE requirement_id = ? ORDER BY stage_index ASC`,
      )
      .all(row.id) as Array<{
      id: string;
      role_snapshot_json: string;
      status: StageStatus;
      started_at: string | null;
      ended_at: string | null;
    }>;
    const stageSummaries: StageBrief[] = stageRows.map((s) => {
      const snap = safeJson<RoleSnapshot | null>(s.role_snapshot_json, null);
      return {
        id: s.id,
        roleName: snap?.roleName ?? '',
        assignee: snap?.assignee ?? '',
        status: s.status,
        startedAt: s.started_at,
        endedAt: s.ended_at,
      };
    });

    return {
      id: row.id,
      projectId: row.project_id,
      sessionId: row.session_id,
      title: row.title,
      currentStageId: row.current_stage_id,
      currentRoleId: row.current_role_id,
      roleName,
      assignee,
      engine,
      engineLabel: ENGINE_LABELS[engine],
      model,
      status: row.status,
      reviewKind: row.review_kind,
      pauseReason: row.pause_reason,
      pausedFromStatus: row.paused_from_status,
      pendingInteractionId: row.pending_interaction_id,
      pendingInteractionType: row.pending_interaction_type,
      pendingDecision,
      pendingGuardrail,
      activeExecutionId: row.active_execution_id,
      priorityTier: row.priority_tier,
      queueOrder: row.queue_order,
      autoRelayHops: row.auto_relay_hops,
      branchName: row.branch_name,
      worktreePath: row.worktree_path,
      workspaceMode: row.workspace_mode ?? (row.worktree_path ? 'worktree' : 'direct'),
      baseBranch: row.base_branch,
      baseCommitSha: row.base_commit_sha,
      finalCommitSha: row.final_commit_sha,
      lastReportSummary: row.last_report_summary,
      statusSubInfo: row.status_sub_info,
      diffViolations,
      usage,
      pendingFollowupCount,
      diffStats,
      lastActivityAt: row.last_activity_at,
      stageStartedAt: row.stage_started_at ?? null,
      stageSummaries,
      sourceMessageId: row.source_message_id ?? null,
      sourceUserText: row.source_user_text ?? '',
      pipelineTemplateId: row.pipeline_template_id ?? pipeline?.templateId ?? null,
      pipeline,
      currentNodeId: row.current_node_id ?? null,
      reworkRound: row.rework_round ?? 0,
      nextOwner: row.next_owner ?? deriveNextOwner(row.status, row.review_kind),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      autoRetryCount: row.auto_retry_count,
      manualRetryCount: row.manual_retry_count,
    };
  }

  private baseSelectSql(): string {
    return `SELECT r.*, s.role_snapshot_json AS stage_role_snapshot_json, s.usage_json AS stage_usage_json, s.started_at AS stage_started_at
            FROM requirements r
            LEFT JOIN requirement_stages s ON s.id = r.current_stage_id`;
  }

  createWithFirstStage(input: {
    projectId: string;
    sessionId: string;
    title: string;
    roleSnapshot: RoleSnapshot;
    promptSummary: string;
    inputSource?: StageInputSource;
    baseBranch?: string | null;
    sourceMessageId?: string | null;
    sourceUserText?: string;
    pipelineTemplateId?: PipelineTemplateId | null;
    pipeline?: RequirementPipelineSpec | null;
    currentNodeId?: string | null;
    workspaceMode?: WorkspaceMode;
  }): RequirementInternalRecord {
    const now = new Date().toISOString();
    const stageId = `stg-${randomUUID().slice(0, 8)}`;

    let reqId = 0;
    withTransaction(this.db, () => {
      const nextQueueOrder = this.getMaxQueueOrder(input.projectId) + 1;

      const reqRes = this.db
        .prepare(
          `INSERT INTO requirements (
            project_id, session_id, title, status, review_kind, pause_reason, paused_from_status,
            priority_tier, queue_order, auto_relay_hops, current_stage_id, current_role_id,
            active_execution_id, pending_interaction_id, pending_interaction_type,
            auto_retry_count, manual_retry_count, last_activity_at,
            worktree_path, branch_name, workspace_mode, base_branch, base_commit_sha, final_commit_sha,
            last_report_summary, status_sub_info, diff_violations_json,
            source_message_id, source_user_text,
            pipeline_template_id, pipeline_json, current_node_id, rework_round, next_owner,
            created_at, updated_at
          ) VALUES (?, ?, ?, 'queued', NULL, NULL, NULL, 1, ?, 0, NULL, ?, NULL, NULL, NULL, 0, 0, NULL, NULL, NULL, ?, ?, NULL, NULL, '', '排队等待调度', '[]', ?, ?, ?, ?, ?, 0, 'worker', ?, ?)`,
        )
        .run(
          input.projectId,
          input.sessionId,
          input.title,
          nextQueueOrder,
          input.roleSnapshot.roleId,
          input.workspaceMode ?? 'direct',
          input.baseBranch ?? null,
          input.sourceMessageId ?? null,
          input.sourceUserText ?? '',
          input.pipelineTemplateId ?? input.pipeline?.templateId ?? null,
          input.pipeline ? JSON.stringify(input.pipeline) : null,
          input.currentNodeId ?? input.pipeline?.nodes[0]?.nodeId ?? null,
          now,
          now,
        );
      reqId = Number(reqRes.lastInsertRowid);

      this.db
        .prepare(
          `INSERT INTO requirement_stages (
            id, requirement_id, stage_index, role_id, role_snapshot_json,
            codex_thread_id, status, input_source, prompt_summary, output_summary,
            usage_json, started_at, ended_at, created_at
          ) VALUES (?, ?, 0, ?, ?, NULL, 'queued', ?, ?, '', NULL, NULL, NULL, ?)`,
        )
        .run(
          stageId,
          reqId,
          input.roleSnapshot.roleId,
          JSON.stringify(input.roleSnapshot),
          input.inputSource ?? 'router_dispatch',
          input.promptSummary,
          now,
        );

      this.db
        .prepare('UPDATE requirements SET current_stage_id = ? WHERE id = ?')
        .run(stageId, reqId);
    });

    const created = this.getByIdUnsafe(reqId);
    if (!created) {
      throw new Error(`Failed to reload requirement ${reqId}`);
    }
    return created;
  }

  getByIdUnsafe(reqId: number): RequirementInternalRecord | null {
    const row = this.db
      .prepare(`${this.baseSelectSql()} WHERE r.id = ?`)
      .get(reqId) as RequirementJoinedRow | undefined;
    return row ? this.hydrateRow(row) : null;
  }

  getByIdInProject(projectId: string, reqId: number): RequirementInternalRecord | null {
    const row = this.db
      .prepare(`${this.baseSelectSql()} WHERE r.id = ? AND r.project_id = ?`)
      .get(reqId, projectId) as RequirementJoinedRow | undefined;
    return row ? this.hydrateRow(row) : null;
  }

  getByIdScoped(
    projectId: string,
    sessionId: string,
    reqId: number,
  ): RequirementInternalRecord | null {
    const row = this.db
      .prepare(
        `${this.baseSelectSql()} WHERE r.id = ? AND r.session_id = ? AND r.project_id = ?`,
      )
      .get(reqId, sessionId, projectId) as RequirementJoinedRow | undefined;
    return row ? this.hydrateRow(row) : null;
  }

  listBySession(projectId: string, sessionId: string): RequirementInternalRecord[] {
    const rows = this.db
      .prepare(
        `${this.baseSelectSql()} WHERE r.project_id = ? AND r.session_id = ? ORDER BY r.id DESC`,
      )
      .all(projectId, sessionId) as RequirementJoinedRow[];
    return rows.map((row) => this.hydrateRow(row));
  }

  listByProject(projectId: string): RequirementInternalRecord[] {
    const rows = this.db
      .prepare(`${this.baseSelectSql()} WHERE r.project_id = ? ORDER BY r.id DESC`)
      .all(projectId) as RequirementJoinedRow[];
    return rows.map((row) => this.hydrateRow(row));
  }

  listQueuedInProject(projectId: string): RequirementInternalRecord[] {
    const rows = this.db
      .prepare(
        `${this.baseSelectSql()}
         WHERE r.project_id = ? AND r.status = 'queued'
         ORDER BY r.priority_tier ASC, r.queue_order ASC, r.id ASC`,
      )
      .all(projectId) as RequirementJoinedRow[];
    return rows.map((row) => this.hydrateRow(row));
  }

  listRunningOrH1InProject(projectId: string): RequirementInternalRecord[] {
    const rows = this.db
      .prepare(
        `${this.baseSelectSql()}
         WHERE r.project_id = ?
           AND (r.status = 'running' OR (r.status = 'decision' AND r.pending_interaction_type = 'guardrail' AND r.active_execution_id IS NOT NULL))`,
      )
      .all(projectId) as RequirementJoinedRow[];
    return rows.map((row) => this.hydrateRow(row));
  }

  listAllRunningOrH1AcrossProjects(): RequirementInternalRecord[] {
    const rows = this.db
      .prepare(
        `${this.baseSelectSql()}
         WHERE r.status = 'running'
            OR (r.status = 'decision' AND r.pending_interaction_type = 'guardrail' AND r.active_execution_id IS NOT NULL)`,
      )
      .all() as RequirementJoinedRow[];
    return rows.map((row) => this.hydrateRow(row));
  }

  listActiveForSwitchModal(projectId: string): RequirementInternalRecord[] {
    const rows = this.db
      .prepare(
        `${this.baseSelectSql()}
         WHERE r.project_id = ?
           AND (r.status IN ('running', 'queued') OR (r.status = 'decision' AND r.pending_interaction_type = 'guardrail' AND r.active_execution_id IS NOT NULL))
         ORDER BY r.id ASC`,
      )
      .all(projectId) as RequirementJoinedRow[];
    return rows.map((row) => this.hydrateRow(row));
  }

  listActiveForSessionDelete(projectId: string, sessionId: string): RequirementInternalRecord[] {
    const rows = this.db
      .prepare(
        `${this.baseSelectSql()}
         WHERE r.project_id = ? AND r.session_id = ?
           AND r.status NOT IN ('completed', 'stopped')
         ORDER BY r.id ASC`,
      )
      .all(projectId, sessionId) as RequirementJoinedRow[];
    return rows.map((row) => this.hydrateRow(row));
  }

  countActiveSlotsGlobal(projectId: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM requirements
         WHERE project_id = ?
           AND (status = 'running' OR (status = 'decision' AND pending_interaction_type = 'guardrail' AND active_execution_id IS NOT NULL))`,
      )
      .get(projectId) as { cnt: number };
    return row.cnt;
  }

  countActiveSlotsForRole(projectId: string, roleId: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM requirements
         WHERE project_id = ? AND current_role_id = ?
           AND (status = 'running' OR (status = 'decision' AND pending_interaction_type = 'guardrail' AND active_execution_id IS NOT NULL))`,
      )
      .get(projectId, roleId) as { cnt: number };
    return row.cnt;
  }

  countAllActiveAcrossAllProjects(): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM requirements
         WHERE status IN ('running', 'queued')
            OR (status = 'decision' AND pending_interaction_type = 'guardrail' AND active_execution_id IS NOT NULL)`,
      )
      .get() as { cnt: number };
    return row.cnt;
  }

  getGlobalTrayCounts(activeProjectId: string | null): {
    runningCount: number;
    queuedCount: number;
    pausedCount: number;
    activeBlockingCount: number;
    activeProjectPausedCount: number;
  } {
    const row = this.db
      .prepare(
        `SELECT
           SUM(CASE WHEN status = 'running' OR (status = 'decision' AND pending_interaction_type = 'guardrail' AND active_execution_id IS NOT NULL) THEN 1 ELSE 0 END) AS running_cnt,
           SUM(CASE WHEN status = 'queued' THEN 1 ELSE 0 END) AS queued_cnt,
           SUM(CASE WHEN status = 'paused' THEN 1 ELSE 0 END) AS paused_cnt
         FROM requirements`,
      )
      .get() as {
      running_cnt: number | null;
      queued_cnt: number | null;
      paused_cnt: number | null;
    };

    const activePausedRow = activeProjectId
      ? (this.db
          .prepare(
            `SELECT COUNT(*) AS cnt FROM requirements
             WHERE project_id = ? AND status = 'paused'`,
          )
          .get(activeProjectId) as { cnt: number })
      : { cnt: 0 };

    const runningCount = row.running_cnt ?? 0;
    const queuedCount = row.queued_cnt ?? 0;
    const pausedCount = row.paused_cnt ?? 0;
    return {
      runningCount,
      queuedCount,
      pausedCount,
      activeBlockingCount: runningCount + queuedCount,
      activeProjectPausedCount: activePausedRow.cnt,
    };
  }

  getMinQueueOrder(projectId: string): number {
    const row = this.db
      .prepare(
        'SELECT COALESCE(MIN(queue_order), 0) AS min_order FROM requirements WHERE project_id = ?',
      )
      .get(projectId) as { min_order: number };
    return row.min_order;
  }

  getMaxQueueOrder(projectId: string): number {
    const row = this.db
      .prepare(
        'SELECT COALESCE(MAX(queue_order), 0) AS max_order FROM requirements WHERE project_id = ?',
      )
      .get(projectId) as { max_order: number };
    return row.max_order;
  }

  listActiveAssigneesInProject(projectId: string): string[] {
    const rows = this.db
      .prepare(
        `SELECT json_extract(s.role_snapshot_json, '$.assignee') AS assignee
         FROM requirements r
         JOIN requirement_stages s ON s.id = r.current_stage_id
         WHERE r.project_id = ?
           AND r.status IN ('queued','running','decision','review','blocked','failed','paused','interrupted')`,
      )
      .all(projectId) as Array<{ assignee: string | null }>;
    return rows
      .map((r) => (typeof r.assignee === 'string' ? r.assignee.trim() : ''))
      .filter((name) => name.length > 0);
  }

  findActiveDirectWriteOccupant(
    projectId: string,
    options?: { excludeReqId?: number; includeQueued?: boolean },
  ): RequirementInternalRecord | null {
    const excludeReqId = options?.excludeReqId ?? -1;
    const rows = this.db
      .prepare(
        `${this.baseSelectSql()}
         WHERE r.project_id = ?
           AND r.id != ?
           AND r.workspace_mode = 'direct'
           AND r.status NOT IN ('completed', 'stopped')
         ORDER BY r.id ASC`,
      )
      .all(projectId, excludeReqId) as RequirementJoinedRow[];

    for (const row of rows) {
      const hydrated = this.hydrateRow(row);
      const snapshot = safeJson<RoleSnapshot | null>(row.stage_role_snapshot_json, null);
      const isWritableReq =
        snapshot?.accessMode === 'write' || hydrated.pipeline?.requiresCommit !== false;
      if (!isWritableReq) continue;
      if (!options?.includeQueued && hydrated.status === 'queued') {
        continue;
      }
      return hydrated;
    }
    return null;
  }

  updateFields(
    reqId: number,
    patch: {
      status?: RequirementStatus;
      reviewKind?: ReviewKind | null;
      pauseReason?: PauseReason | null;
      pausedFromStatus?: 'running' | 'queued' | null;
      priorityTier?: 0 | 1;
      queueOrder?: number;
      autoRelayHops?: number;
      currentStageId?: string | null;
      currentRoleId?: string;
      activeExecutionId?: string | null;
      pendingInteractionId?: string | null;
      pendingInteractionType?: PendingInteractionType | null;
      autoRetryCount?: number;
      manualRetryCount?: number;
      lastActivityAt?: string | null;
      worktreePath?: string | null;
      branchName?: string | null;
      baseBranch?: string | null;
      baseCommitSha?: string | null;
      finalCommitSha?: string | null;
      lastReportSummary?: string;
      statusSubInfo?: string;
      diffViolations?: DiffViolation[];
      pipelineTemplateId?: PipelineTemplateId | null;
      pipeline?: RequirementPipelineSpec | null;
      currentNodeId?: string | null;
      reworkRound?: number;
      nextOwner?: NextOwner;
    },
  ): RequirementInternalRecord | null {
    const current = this.getByIdUnsafe(reqId);
    if (!current) return null;
    const now = new Date().toISOString();
    const nextStatus = patch.status ?? current.status;
    const nextReviewKind = patch.reviewKind === undefined ? current.reviewKind : patch.reviewKind;
    const nextOwner = patch.nextOwner ?? deriveNextOwner(nextStatus, nextReviewKind);

    this.db
      .prepare(
        `UPDATE requirements SET
          status = ?,
          review_kind = ?,
          pause_reason = ?,
          paused_from_status = ?,
          priority_tier = ?,
          queue_order = ?,
          auto_relay_hops = ?,
          current_stage_id = ?,
          current_role_id = ?,
          active_execution_id = ?,
          pending_interaction_id = ?,
          pending_interaction_type = ?,
          auto_retry_count = ?,
          manual_retry_count = ?,
          last_activity_at = ?,
          worktree_path = ?,
          branch_name = ?,
          base_branch = ?,
          base_commit_sha = ?,
          final_commit_sha = ?,
          last_report_summary = ?,
          status_sub_info = ?,
          diff_violations_json = ?,
          pipeline_template_id = ?,
          pipeline_json = ?,
          current_node_id = ?,
          rework_round = ?,
          next_owner = ?,
          updated_at = ?
        WHERE id = ?`,
      )
      .run(
        nextStatus,
        nextReviewKind,
        patch.pauseReason === undefined ? current.pauseReason : patch.pauseReason,
        patch.pausedFromStatus === undefined
          ? current.pausedFromStatus
          : patch.pausedFromStatus,
        patch.priorityTier ?? current.priorityTier,
        patch.queueOrder ?? current.queueOrder,
        patch.autoRelayHops ?? current.autoRelayHops,
        patch.currentStageId === undefined ? current.currentStageId : patch.currentStageId,
        patch.currentRoleId ?? current.currentRoleId,
        patch.activeExecutionId === undefined
          ? current.activeExecutionId
          : patch.activeExecutionId,
        patch.pendingInteractionId === undefined
          ? current.pendingInteractionId
          : patch.pendingInteractionId,
        patch.pendingInteractionType === undefined
          ? current.pendingInteractionType
          : patch.pendingInteractionType,
        patch.autoRetryCount ?? current.autoRetryCount,
        patch.manualRetryCount ?? current.manualRetryCount,
        patch.lastActivityAt === undefined ? current.lastActivityAt : patch.lastActivityAt,
        patch.worktreePath === undefined ? current.worktreePath : patch.worktreePath,
        patch.branchName === undefined ? current.branchName : patch.branchName,
        patch.baseBranch === undefined ? current.baseBranch : patch.baseBranch,
        patch.baseCommitSha === undefined ? current.baseCommitSha : patch.baseCommitSha,
        patch.finalCommitSha === undefined ? current.finalCommitSha : patch.finalCommitSha,
        patch.lastReportSummary ?? current.lastReportSummary,
        patch.statusSubInfo ?? current.statusSubInfo,
        JSON.stringify(patch.diffViolations ?? current.diffViolations),
        patch.pipelineTemplateId === undefined
          ? current.pipelineTemplateId
          : patch.pipelineTemplateId,
        patch.pipeline === undefined
          ? current.pipeline
            ? JSON.stringify(current.pipeline)
            : null
          : patch.pipeline
            ? JSON.stringify(patch.pipeline)
            : null,
        patch.currentNodeId === undefined ? current.currentNodeId : patch.currentNodeId,
        patch.reworkRound ?? current.reworkRound,
        nextOwner,
        now,
        reqId,
      );

    return this.getByIdUnsafe(reqId);
  }

  /** Lightweight single-column heartbeat update avoiding full hydrateRow N+1 queries during streaming. */
  touchLastActivity(reqId: number, isoTime: string): void {
    this.db
      .prepare('UPDATE requirements SET last_activity_at = ? WHERE id = ?')
      .run(isoTime, reqId);
  }

  /** D30 / P0-5: Startup scan turns leftover running or live H1 guardrail requirements into interrupted. */
  markRestartInterrupted(): number {
    const now = new Date().toISOString();
    let changed = 0;
    withTransaction(this.db, () => {
      const res = this.db
        .prepare(
          `UPDATE requirements SET
            status = 'interrupted',
            active_execution_id = NULL,
            pending_interaction_id = NULL,
            pending_interaction_type = NULL,
            next_owner = 'user',
            status_sub_info = '应用重启前正在执行，点击恢复后将高优重排续接',
            updated_at = ?
           WHERE status = 'running'
              OR (status = 'decision' AND pending_interaction_type = 'guardrail' AND active_execution_id IS NOT NULL)`,
        )
        .run(now);
      changed = res.changes;
    });
    return changed;
  }

  countInterruptedInProject(projectId: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM requirements WHERE project_id = ? AND status = 'interrupted'`,
      )
      .get(projectId) as { cnt: number };
    return row.cnt;
  }

  countCompletedWithWorktree(projectId: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM requirements
         WHERE project_id = ? AND status IN ('completed', 'stopped') AND worktree_path IS NOT NULL`,
      )
      .get(projectId) as { cnt: number };
    return row.cnt;
  }

  getCapsuleSummary(projectId: string | null, maxConcurrency: number): GlobalCapsuleSummary {
    if (!projectId) {
      return {
        runningCount: 0,
        maxConcurrency,
        needYouCount: 0,
        queuedCount: 0,
        pausedCount: 0,
        interruptedCount: 0,
        activeTasksBlockingCount: this.countAllActiveAcrossAllProjects(),
      };
    }

    const row = this.db
      .prepare(
        `SELECT
          SUM(CASE WHEN status = 'running' OR (status = 'decision' AND pending_interaction_type = 'guardrail' AND active_execution_id IS NOT NULL) THEN 1 ELSE 0 END) AS running_cnt,
          SUM(CASE WHEN status IN ('blocked','failed','interrupted','decision','review') THEN 1 ELSE 0 END) AS need_you_cnt,
          SUM(CASE WHEN status = 'queued' THEN 1 ELSE 0 END) AS queued_cnt,
          SUM(CASE WHEN status = 'paused' THEN 1 ELSE 0 END) AS paused_cnt,
          SUM(CASE WHEN status = 'interrupted' THEN 1 ELSE 0 END) AS interrupted_cnt
         FROM requirements
         WHERE project_id = ?`,
      )
      .get(projectId) as {
      running_cnt: number | null;
      need_you_cnt: number | null;
      queued_cnt: number | null;
      paused_cnt: number | null;
      interrupted_cnt: number | null;
    };

    return {
      runningCount: row.running_cnt ?? 0,
      maxConcurrency,
      needYouCount: row.need_you_cnt ?? 0,
      queuedCount: row.queued_cnt ?? 0,
      pausedCount: row.paused_cnt ?? 0,
      interruptedCount: row.interrupted_cnt ?? 0,
      activeTasksBlockingCount: this.countAllActiveAcrossAllProjects(),
    };
  }
}
