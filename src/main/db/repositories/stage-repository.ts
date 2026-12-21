import { randomUUID } from 'node:crypto';
import type {
  EffectiveDeliveryMode,
  RequirementStageDto,
  ReviewFinding,
  ReviewVerdict,
  RoleSnapshot,
  StageDiagnosis,
  StageInputSource,
  StageOutcome,
  StageStatus,
  TokenUsageSnapshot,
  WorkerEventDto,
  WorkerEventType,
} from '@shared/domain';
import { MCP_TOOL_NAMES } from '@shared/mcp';
import type { StageReportSnapshot } from '@main/orchestrator/handoff-context';
import { withTransaction, type SqliteDatabase } from '../database';

interface StageRow {
  id: string;
  requirement_id: number;
  stage_index: number;
  role_id: string;
  role_snapshot_json: string;
  codex_thread_id: string | null;
  status: StageStatus;
  input_source: StageInputSource;
  prompt_summary: string;
  output_summary: string;
  usage_json: string | null;
  nudge_count?: number;
  granted_writable_roots_json?: string;
  diagnosis_json?: string | null;
  started_at: string | null;
  ended_at: string | null;
  created_at: string;
}

function safeParseJsonValue<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

interface WorkerEventRow {
  id: number;
  requirement_id: number;
  stage_id: string;
  event_type: WorkerEventType;
  payload_json: string;
  created_at: string;
}

function mapStageRow(row: StageRow): RequirementStageDto {
  return {
    id: row.id,
    requirementId: row.requirement_id,
    stageIndex: row.stage_index,
    roleId: row.role_id,
    roleSnapshot: JSON.parse(row.role_snapshot_json) as RoleSnapshot,
    codexThreadId: row.codex_thread_id,
    status: row.status,
    inputSource: row.input_source,
    promptSummary: row.prompt_summary,
    outputSummary: row.output_summary,
    usage: row.usage_json ? (JSON.parse(row.usage_json) as TokenUsageSnapshot) : null,
    nudgeCount: row.nudge_count ?? 0,
    grantedWritableRoots: safeParseJsonValue<string[]>(row.granted_writable_roots_json, []),
    diagnosis: safeParseJsonValue<StageDiagnosis | null>(row.diagnosis_json, null),
    startedAt: row.started_at,
    endedAt: row.ended_at,
    createdAt: row.created_at,
  };
}

function mapWorkerEventRow(row: WorkerEventRow): WorkerEventDto {
  return {
    id: row.id,
    requirementId: row.requirement_id,
    stageId: row.stage_id,
    eventType: row.event_type,
    payload: JSON.parse(row.payload_json) as Record<string, unknown>,
    createdAt: row.created_at,
  };
}

export class StageRepository {
  constructor(private readonly db: SqliteDatabase) {}

  getById(stageId: string): RequirementStageDto | null {
    const row = this.db
      .prepare('SELECT * FROM requirement_stages WHERE id = ?')
      .get(stageId) as StageRow | undefined;
    return row ? mapStageRow(row) : null;
  }

  listByRequirement(requirementId: number): RequirementStageDto[] {
    const rows = this.db
      .prepare('SELECT * FROM requirement_stages WHERE requirement_id = ? ORDER BY stage_index ASC')
      .all(requirementId) as StageRow[];
    return rows.map(mapStageRow);
  }

  createStage(input: {
    id?: string;
    requirementId: number;
    stageIndex: number;
    roleId: string;
    roleSnapshot: RoleSnapshot;
    status?: StageStatus;
    inputSource: StageInputSource;
    promptSummary: string;
  }): RequirementStageDto {
    const now = new Date().toISOString();
    const id = input.id ?? `stg-${randomUUID().slice(0, 8)}`;

    this.db
      .prepare(
        `INSERT INTO requirement_stages (
          id, requirement_id, stage_index, role_id, role_snapshot_json,
          codex_thread_id, status, input_source, prompt_summary, output_summary,
          usage_json, started_at, ended_at, created_at
        ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, '', NULL, NULL, NULL, ?)`,
      )
      .run(
        id,
        input.requirementId,
        input.stageIndex,
        input.roleId,
        JSON.stringify(input.roleSnapshot),
        input.status ?? 'queued',
        input.inputSource,
        input.promptSummary,
        now,
      );

    const saved = this.getById(id);
    if (!saved) {
      throw new Error(`Failed to reload stage ${id}`);
    }
    return saved;
  }

  updateStage(
    stageId: string,
    patch: {
      codexThreadId?: string | null;
      status?: StageStatus;
      inputSource?: StageInputSource;
      promptSummary?: string;
      outputSummary?: string;
      usage?: TokenUsageSnapshot | null;
      nudgeCount?: number;
      grantedWritableRoots?: string[];
      diagnosis?: StageDiagnosis | null;
      startedAt?: string | null;
      endedAt?: string | null;
    },
  ): RequirementStageDto | null {
    const existing = this.getById(stageId);
    if (!existing) return null;

    this.db
      .prepare(
        `UPDATE requirement_stages SET
          codex_thread_id = ?,
          status = ?,
          input_source = ?,
          prompt_summary = ?,
          output_summary = ?,
          usage_json = ?,
          nudge_count = ?,
          granted_writable_roots_json = ?,
          diagnosis_json = ?,
          started_at = ?,
          ended_at = ?
        WHERE id = ?`,
      )
      .run(
        patch.codexThreadId === undefined ? existing.codexThreadId : patch.codexThreadId,
        patch.status ?? existing.status,
        patch.inputSource ?? existing.inputSource,
        patch.promptSummary ?? existing.promptSummary,
        patch.outputSummary ?? existing.outputSummary,
        patch.usage === undefined
          ? existing.usage
            ? JSON.stringify(existing.usage)
            : null
          : patch.usage
            ? JSON.stringify(patch.usage)
            : null,
        patch.nudgeCount ?? existing.nudgeCount,
        JSON.stringify(patch.grantedWritableRoots ?? existing.grantedWritableRoots),
        patch.diagnosis === undefined
          ? existing.diagnosis
            ? JSON.stringify(existing.diagnosis)
            : null
          : patch.diagnosis
            ? JSON.stringify(patch.diagnosis)
            : null,
        patch.startedAt === undefined ? existing.startedAt : patch.startedAt,
        patch.endedAt === undefined ? existing.endedAt : patch.endedAt,
        stageId,
      );

    return this.getById(stageId);
  }

  insertWorkerEvent(input: {
    requirementId: number;
    stageId: string;
    eventType: WorkerEventType;
    payload: Record<string, unknown>;
    createdAt?: string;
  }): WorkerEventDto {
    const now = input.createdAt ?? new Date().toISOString();
    const res = this.db
      .prepare(
        `INSERT INTO worker_events (requirement_id, stage_id, event_type, payload_json, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(input.requirementId, input.stageId, input.eventType, JSON.stringify(input.payload), now);

    const row = this.db
      .prepare('SELECT * FROM worker_events WHERE id = ?')
      .get(res.lastInsertRowid) as WorkerEventRow;
    return mapWorkerEventRow(row);
  }

  listWorkerEventsByRequirement(requirementId: number): WorkerEventDto[] {
    const rows = this.db
      .prepare('SELECT * FROM worker_events WHERE requirement_id = ? ORDER BY id ASC')
      .all(requirementId) as WorkerEventRow[];
    return rows.map(mapWorkerEventRow);
  }

  listWorkerEventsByStage(stageId: string): WorkerEventDto[] {
    const rows = this.db
      .prepare('SELECT * FROM worker_events WHERE stage_id = ? ORDER BY id ASC')
      .all(stageId) as WorkerEventRow[];
    return rows.map(mapWorkerEventRow);
  }

  listPendingFollowups(requirementId: number): string[] {
    const rows = this.db
      .prepare(
        `SELECT id, payload_json FROM worker_events
         WHERE requirement_id = ? AND event_type = 'direct_input'
         ORDER BY id ASC`,
      )
      .all(requirementId) as Array<{ id: number; payload_json: string }>;

    const pending: string[] = [];
    for (const row of rows) {
      const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
      if (payload.source === 'router_followup' && payload.delivered === false) {
        pending.push(String(payload.message ?? ''));
      }
    }
    return pending;
  }

  consumePendingFollowups(requirementId: number): string[] {
    const consumed: string[] = [];
    withTransaction(this.db, () => {
      const rows = this.db
        .prepare(
          `SELECT id, payload_json FROM worker_events
           WHERE requirement_id = ? AND event_type = 'direct_input'
           ORDER BY id ASC`,
        )
        .all(requirementId) as Array<{ id: number; payload_json: string }>;

      const updateStmt = this.db.prepare(
        'UPDATE worker_events SET payload_json = ? WHERE id = ?',
      );
      for (const row of rows) {
        const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
        if (payload.source === 'router_followup' && payload.delivered === false) {
          consumed.push(String(payload.message ?? ''));
          updateStmt.run(JSON.stringify({ ...payload, delivered: true }), row.id);
        }
      }
    });
    return consumed;
  }

  /** Returns normalized latest report_stage payload per stageId for a given requirement. */
  listStageReportsByRequirement(requirementId: number): Map<string, StageReportSnapshot> {
    const rows = this.db
      .prepare(
        `SELECT stage_id, payload_json FROM worker_events
         WHERE requirement_id = ? AND event_type = 'mcp_call'
         ORDER BY id ASC`,
      )
      .all(requirementId) as Array<{ stage_id: string; payload_json: string }>;

    const reports = new Map<string, StageReportSnapshot>();
    for (const row of rows) {
      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(row.payload_json) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (payload.tool !== MCP_TOOL_NAMES.REPORT_STAGE) {
        continue;
      }
      const filesTouched = Array.isArray(payload.filesTouched)
        ? payload.filesTouched
            .filter((item): item is string => typeof item === 'string')
            .map((item) => item.trim())
            .filter(Boolean)
        : [];
      const rawNotes = typeof payload.notes === 'string' ? payload.notes.trim() : '';
      const rawTitle = typeof payload.documentTitle === 'string' ? payload.documentTitle.trim() : '';
      const rawPath = typeof payload.documentPath === 'string' ? payload.documentPath.trim() : '';
      const outcome =
        typeof payload.outcome === 'string' ? (payload.outcome as StageOutcome) : undefined;
      const verdict =
        typeof payload.verdict === 'string' ? (payload.verdict as ReviewVerdict) : null;
      const findings = Array.isArray(payload.findings)
        ? (payload.findings as ReviewFinding[])
        : [];
      const testCommand =
        typeof payload.testCommand === 'string' && payload.testCommand.trim()
          ? payload.testCommand.trim()
          : null;
      const testSuggestion =
        typeof payload.testSuggestion === 'string' && payload.testSuggestion.trim()
          ? payload.testSuggestion.trim()
          : null;
      const deliveryMode =
        payload.deliveryMode === 'none' ||
        payload.deliveryMode === 'brief' ||
        payload.deliveryMode === 'full'
          ? (payload.deliveryMode as EffectiveDeliveryMode)
          : undefined;
      const hasDocument =
        typeof payload.hasDocument === 'boolean'
          ? payload.hasDocument
          : deliveryMode !== 'none';
      reports.set(row.stage_id, {
        summary: typeof payload.summary === 'string' ? payload.summary.trim() : '',
        filesTouched,
        testsPassed: typeof payload.testsPassed === 'boolean' ? payload.testsPassed : null,
        blocked: payload.blocked === true || outcome === 'blocked',
        outcome,
        verdict,
        findings,
        testCommand,
        testSuggestion,
        synthesized: payload.synthesized === true,
        notes: rawNotes || null,
        documentTitle: rawTitle || null,
        documentPath: rawPath || null,
        deliveryMode,
        hasDocument,
      });
    }
    return reports;
  }
}
