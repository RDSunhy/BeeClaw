import { describe, expect, it } from 'vitest';
import { openDatabase } from '../../../src/main/db/database';
import { runMigrations } from '../../../src/main/db/migration-runner';
import { ProjectRepository } from '../../../src/main/db/repositories/project-repository';
import { RequirementRepository } from '../../../src/main/db/repositories/requirement-repository';
import { SessionRepository } from '../../../src/main/db/repositories/session-repository';
import type { RoleSnapshot } from '../../../src/shared/domain';

const snapshot: RoleSnapshot = {
  roleId: 'role-dev',
  roleName: '开发',
  assignee: '阿码',
  engine: 'mock',
  model: 'mock-coder',
  reasoningEffort: 'medium',
  accessMode: 'write',
  guideMarkdown: '',
  flowMode: 'auto',
  concurrencyLimit: 2,
};

describe('db SQLite CHECK & foreign key constraints (negative tests)', () => {
  it('rejects invalid enums across requirements, stages, messages, worker_events, memories, guardrails, roles, and idempotency', () => {
    const db = openDatabase(':memory:');
    try {
      runMigrations(db, { dbPath: ':memory:' });
      const projectRepo = new ProjectRepository(db);
      const sessionRepo = new SessionRepository(db);
      const reqRepo = new RequirementRepository(db);

      const proj = projectRepo.create({
        name: 'repo',
        rootPath: '/tmp/repo-constraints',
        baseBranch: 'main',
        worktreeDir: '../repo.sa-worktrees',
        activate: true,
      });
      const sess = sessionRepo.create(proj.id, 's1');
      const req = reqRepo.createWithFirstStage({
        projectId: proj.id,
        sessionId: sess.id,
        title: 't1',
        roleSnapshot: snapshot,
        promptSummary: 'p1',
      });
      const now = new Date().toISOString();

      // Invalid requirement status
      expect(() =>
        db.prepare(`UPDATE requirements SET status = 'bogus' WHERE id = ?`).run(req.id),
      ).toThrow();

      // Invalid stage status & input_source
      expect(() =>
        db
          .prepare(`UPDATE requirement_stages SET status = 'paused' WHERE id = ?`)
          .run(req.currentStageId),
      ).toThrow();
      expect(() =>
        db
          .prepare(`UPDATE requirement_stages SET input_source = 'unknown_src' WHERE id = ?`)
          .run(req.currentStageId),
      ).toThrow();

      // Invalid message kind
      expect(() =>
        db
          .prepare(
            `INSERT INTO messages (id, session_id, kind, content_text, created_at) VALUES ('m1', ?, 'worker_direct', 'hi', ?)`,
          )
          .run(sess.id, now),
      ).toThrow();

      // Invalid worker_event type
      expect(() =>
        db
          .prepare(
            `INSERT INTO worker_events (requirement_id, stage_id, event_type, payload_json, created_at) VALUES (?, ?, 'bogus_ev', '{}', ?)`,
          )
          .run(req.id, req.currentStageId, now),
      ).toThrow();

      // Invalid memory_type
      expect(() =>
        db
          .prepare(
            `INSERT INTO memories (id, project_id, memory_type, content, source, enabled, created_at, updated_at) VALUES ('mem1', ?, 'optional', 'x', 's', 1, ?, ?)`,
          )
          .run(proj.id, now, now),
      ).toThrow();

      // Invalid guardrail pattern_type
      expect(() =>
        db
          .prepare(
            `INSERT INTO guardrails (id, rule_name, pattern_type, pattern_value, enabled, is_builtin, created_at) VALUES ('g1', 'r', 'sql_regex', 'x', 1, 0, ?)`,
          )
          .run(now),
      ).toThrow();

      // Invalid role engine (e.g. legacy gemini)
      expect(() =>
        db
          .prepare(
            `INSERT INTO roles (id, name, enabled, nicknames_json, description, engine, model, reasoning_effort, access_mode, concurrency_limit, flow_mode, guide_markdown, sort_order, created_at, updated_at)
             VALUES ('r1', 'Gemini', 1, '[]', 'd', 'gemini', 'x', 'medium', 'write', 1, 'auto', '', 0, ?, ?)`,
          )
          .run(now, now),
      ).toThrow();

      // Invalid v1.1 deliverable_format, default_workspace_mode, workspace_mode
      expect(() =>
        db
          .prepare(
            `INSERT INTO roles (id, name, enabled, nicknames_json, description, engine, model, reasoning_effort, access_mode, concurrency_limit, flow_mode, deliverable_format, guide_markdown, sort_order, created_at, updated_at)
             VALUES ('r-bad-fmt', 'BadFmt', 1, '[]', 'd', 'mock', 'x', 'medium', 'write', 1, 'auto', 'pdf', '', 0, ?, ?)`,
          )
          .run(now, now),
      ).toThrow();
      expect(() =>
        db
          .prepare(`UPDATE projects SET default_workspace_mode = 'cloud' WHERE id = ?`)
          .run(proj.id),
      ).toThrow();
      expect(() =>
        db
          .prepare(`UPDATE requirements SET workspace_mode = 'cloud' WHERE id = ?`)
          .run(req.id),
      ).toThrow();

      // Valid v1.1 message kinds should succeed
      expect(() =>
        db
          .prepare(
            `INSERT INTO messages (id, session_id, kind, content_text, requirement_id, stage_id, created_at)
             VALUES ('m-v11', ?, 'stage_delivery', 'done', ?, ?, ?)`,
          )
          .run(sess.id, req.id, req.currentStageId, now),
      ).not.toThrow();

      // Tool names are extensible for new MCP capabilities, while status remains constrained.
      expect(() =>
        db
          .prepare(
            `INSERT INTO mcp_idempotency_records (scope_type, scope_id, tool_name, idempotency_key, payload_sha256, status, response_json, created_at, expires_at)
             VALUES ('session', ?, 'request_write_access', 'k1', 'sha', 'pending', '{}', ?, ?)`,
          )
          .run(sess.id, now, now),
      ).toThrow();

      // Foreign key rejection
      expect(() =>
        db
          .prepare(
            `INSERT INTO sessions (id, project_id, title, router_thread_id, last_active_at, created_at, updated_at)
             VALUES ('s-orphan', 'missing-proj', 'x', NULL, ?, ?, ?)`,
          )
          .run(now, now, now),
      ).toThrow();
    } finally {
      db.close();
    }
  });
});
