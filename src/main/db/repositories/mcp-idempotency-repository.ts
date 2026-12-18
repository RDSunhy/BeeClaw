import { MCP_IDEMPOTENCY_TTL_DAYS } from '@shared/constants';
import type { McpToolName } from '@shared/mcp';
import type { SqliteDatabase } from '../database';

export interface McpIdempotencyRecord {
  scopeType: 'session' | 'stage';
  scopeId: string;
  toolName: McpToolName;
  idempotencyKey: string;
  payloadSha256: string;
  status: 'completed' | 'failed';
  responseJson: string;
  createdAt: string;
  expiresAt: string;
}

interface McpIdempotencyRow {
  scope_type: 'session' | 'stage';
  scope_id: string;
  tool_name: McpToolName;
  idempotency_key: string;
  payload_sha256: string;
  status: 'completed' | 'failed';
  response_json: string;
  created_at: string;
  expires_at: string;
}

export class McpIdempotencyRepository {
  constructor(private readonly db: SqliteDatabase) {}

  find(
    scopeType: 'session' | 'stage',
    scopeId: string,
    toolName: McpToolName,
    idempotencyKey: string,
  ): McpIdempotencyRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM mcp_idempotency_records
         WHERE scope_type = ? AND scope_id = ? AND tool_name = ? AND idempotency_key = ?`,
      )
      .get(scopeType, scopeId, toolName, idempotencyKey) as McpIdempotencyRow | undefined;

    if (!row) return null;
    return {
      scopeType: row.scope_type,
      scopeId: row.scope_id,
      toolName: row.tool_name,
      idempotencyKey: row.idempotency_key,
      payloadSha256: row.payload_sha256,
      status: row.status,
      responseJson: row.response_json,
      createdAt: row.created_at,
      expiresAt: row.expires_at,
    };
  }

  record(input: {
    scopeType: 'session' | 'stage';
    scopeId: string;
    toolName: McpToolName;
    idempotencyKey: string;
    payloadSha256: string;
    status: 'completed' | 'failed';
    responseJson: string;
    ttlDays?: number;
  }): void {
    const nowMs = Date.now();
    const createdAt = new Date(nowMs).toISOString();
    const ttlDays = input.ttlDays ?? MCP_IDEMPOTENCY_TTL_DAYS;
    const expiresAt = new Date(nowMs + ttlDays * 24 * 60 * 60 * 1000).toISOString();

    this.db
      .prepare(
        `INSERT INTO mcp_idempotency_records (
          scope_type, scope_id, tool_name, idempotency_key, payload_sha256,
          status, response_json, created_at, expires_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.scopeType,
        input.scopeId,
        input.toolName,
        input.idempotencyKey,
        input.payloadSha256,
        input.status,
        input.responseJson,
        createdAt,
        expiresAt,
      );
  }

  deleteExpired(nowIso = new Date().toISOString()): number {
    const res = this.db
      .prepare('DELETE FROM mcp_idempotency_records WHERE expires_at < ?')
      .run(nowIso);
    return res.changes;
  }
}
