-- BeeClaw v1.1 增量迁移（D73–D76）

ALTER TABLE roles ADD COLUMN deliverable_format TEXT NOT NULL DEFAULT 'structured_markdown'
  CHECK (deliverable_format IN ('structured_markdown', 'html'));

ALTER TABLE projects ADD COLUMN default_workspace_mode TEXT NOT NULL DEFAULT 'direct'
  CHECK (default_workspace_mode IN ('direct', 'worktree'));

ALTER TABLE requirements ADD COLUMN workspace_mode TEXT NOT NULL DEFAULT 'direct'
  CHECK (workspace_mode IN ('direct', 'worktree'));

UPDATE requirements SET workspace_mode = 'worktree'
WHERE worktree_path IS NOT NULL AND worktree_path != '';

CREATE TABLE messages_v2 (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (
    kind IN (
      'user','router','confirm','memory','error','system_notice',
      'stage_delivery','stage_handoff','worker_decision','guardrail_block','blocked_alert'
    )
  ),
  content_text TEXT NOT NULL DEFAULT '',
  attachments_json TEXT,
  thought_json TEXT,
  card_payload_json TEXT,
  chips_json TEXT,
  requirement_id INTEGER,
  stage_id TEXT,
  interaction_id TEXT,
  created_at TEXT NOT NULL
);

INSERT INTO messages_v2 (
  id, session_id, kind, content_text, attachments_json, thought_json, card_payload_json, chips_json, created_at
)
SELECT
  id, session_id, kind, content_text, attachments_json, thought_json, card_payload_json, chips_json, created_at
FROM messages;

DROP TABLE messages;
ALTER TABLE messages_v2 RENAME TO messages;

CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_messages_req_kind ON messages(session_id, requirement_id, kind, created_at DESC);
