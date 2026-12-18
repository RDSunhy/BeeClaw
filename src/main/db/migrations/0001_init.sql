-- BeeClaw v1 生产基线数据库 Schema（单一初始化脚本）

-- 1. 迁移版本表
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at TEXT NOT NULL
);

-- 2. 全局 KV 设置表
CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 3. 项目配置表
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  root_path TEXT NOT NULL UNIQUE,
  path_missing INTEGER NOT NULL DEFAULT 0,
  base_branch TEXT NOT NULL DEFAULT 'main',
  branch_template TEXT NOT NULL DEFAULT 'sa/{id}-{slug}',
  worktree_dir TEXT NOT NULL,
  init_script TEXT NOT NULL DEFAULT '',
  router_note TEXT NOT NULL DEFAULT '',
  allow_worker_network INTEGER NOT NULL DEFAULT 1,
  guardrail_override INTEGER NOT NULL DEFAULT 0,
  enabled_role_ids_json TEXT NOT NULL DEFAULT '[]',
  writable_roots_json TEXT NOT NULL DEFAULT '[]',
  codemap_updated_at TEXT,
  is_active INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 4. 全局角色库
CREATE TABLE IF NOT EXISTS roles (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  nicknames_json TEXT NOT NULL DEFAULT '[]',
  description TEXT NOT NULL,
  engine TEXT NOT NULL DEFAULT 'codex' CHECK (engine IN ('codex', 'mock')),
  model TEXT NOT NULL DEFAULT '',
  reasoning_effort TEXT NOT NULL DEFAULT 'medium',
  access_mode TEXT NOT NULL DEFAULT 'write' CHECK (access_mode IN ('write', 'read-only')),
  concurrency_limit INTEGER NOT NULL DEFAULT 2 CHECK (concurrency_limit >= 1),
  flow_mode TEXT NOT NULL DEFAULT 'auto' CHECK (flow_mode IN ('auto', 'review')),
  guide_markdown TEXT NOT NULL DEFAULT '',
  routable INTEGER NOT NULL DEFAULT 1,
  scope_summary TEXT NOT NULL DEFAULT '',
  not_scope_summary TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 5. 会话表
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  router_thread_id TEXT,
  rolling_summary TEXT NOT NULL DEFAULT '',
  router_tokens INTEGER NOT NULL DEFAULT 0,
  last_active_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_project ON sessions(project_id, last_active_at DESC);

-- 6. 会话草稿表
CREATE TABLE IF NOT EXISTS session_drafts (
  session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
  text_content TEXT NOT NULL DEFAULT '',
  images_json TEXT NOT NULL DEFAULT '[]',
  files_json TEXT NOT NULL DEFAULT '[]',
  pastes_json TEXT NOT NULL DEFAULT '[]',
  updated_at TEXT NOT NULL
);

-- 7. 主对话消息表
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('user','router','confirm','memory','error','system_notice')),
  content_text TEXT NOT NULL DEFAULT '',
  attachments_json TEXT,
  thought_json TEXT,
  card_payload_json TEXT,
  chips_json TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, created_at ASC);

-- 8. 需求表
CREATE TABLE IF NOT EXISTS requirements (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('queued','running','decision','review','blocked','failed','interrupted','paused','completed','stopped')),
  review_kind TEXT CHECK (review_kind IS NULL OR review_kind IN ('stage','final')),
  pause_reason TEXT CHECK (pause_reason IS NULL OR pause_reason IN ('manual_global','project_switch')),
  paused_from_status TEXT CHECK (paused_from_status IS NULL OR paused_from_status IN ('running','queued')),
  priority_tier INTEGER NOT NULL DEFAULT 1 CHECK (priority_tier IN (0, 1)),
  queue_order INTEGER NOT NULL DEFAULT 0,
  auto_relay_hops INTEGER NOT NULL DEFAULT 0,
  current_stage_id TEXT,
  current_role_id TEXT NOT NULL,
  active_execution_id TEXT,
  pending_interaction_id TEXT,
  pending_interaction_type TEXT CHECK (pending_interaction_type IS NULL OR pending_interaction_type IN ('decision','guardrail')),
  auto_retry_count INTEGER NOT NULL DEFAULT 0,
  manual_retry_count INTEGER NOT NULL DEFAULT 0,
  last_activity_at TEXT,
  worktree_path TEXT,
  branch_name TEXT,
  base_branch TEXT,
  base_commit_sha TEXT,
  final_commit_sha TEXT,
  last_report_summary TEXT NOT NULL DEFAULT '',
  status_sub_info TEXT NOT NULL DEFAULT '',
  diff_violations_json TEXT NOT NULL DEFAULT '[]',
  source_message_id TEXT,
  source_user_text TEXT NOT NULL DEFAULT '',
  pipeline_template_id TEXT,
  pipeline_json TEXT,
  current_node_id TEXT,
  rework_round INTEGER NOT NULL DEFAULT 0,
  next_owner TEXT NOT NULL DEFAULT 'worker',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_req_project_status ON requirements(project_id, status, priority_tier, queue_order);
CREATE INDEX IF NOT EXISTS idx_req_project_role_status ON requirements(project_id, current_role_id, status);
CREATE INDEX IF NOT EXISTS idx_req_session ON requirements(session_id, id DESC);

-- 9. 需求阶段表
CREATE TABLE IF NOT EXISTS requirement_stages (
  id TEXT PRIMARY KEY,
  requirement_id INTEGER NOT NULL REFERENCES requirements(id) ON DELETE CASCADE,
  stage_index INTEGER NOT NULL,
  role_id TEXT NOT NULL,
  role_snapshot_json TEXT NOT NULL,
  codex_thread_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('queued','running','done','returned','failed','stopped')),
  input_source TEXT NOT NULL DEFAULT 'router_dispatch' CHECK (
    input_source IN (
      'router_dispatch',
      'router_handoff',
      'pipeline_advance',
      'review_rework',
      'direct_rework',
      'direct_retry_hint',
      'decision_reply',
      'guardrail_reply',
      'write_access_reply',
      'nudge_reminder',
      'shift_resume',
      'recovery_resume'
    )
  ),
  prompt_summary TEXT NOT NULL DEFAULT '',
  output_summary TEXT NOT NULL DEFAULT '',
  usage_json TEXT,
  nudge_count INTEGER NOT NULL DEFAULT 0,
  granted_writable_roots_json TEXT NOT NULL DEFAULT '[]',
  diagnosis_json TEXT,
  started_at TEXT,
  ended_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_stages_req ON requirement_stages(requirement_id, stage_index ASC);

-- 10. Worker 过程事件流表
CREATE TABLE IF NOT EXISTS worker_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  requirement_id INTEGER NOT NULL REFERENCES requirements(id) ON DELETE CASCADE,
  stage_id TEXT NOT NULL REFERENCES requirement_stages(id) ON DELETE CASCADE,
  event_type TEXT NOT NULL CHECK (event_type IN ('thinking','message','command','file_change','mcp_call','decision','guardrail','direct_input','error')),
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_wevents_stage ON worker_events(stage_id, id ASC);
CREATE INDEX IF NOT EXISTS idx_wevents_req_type_id ON worker_events(requirement_id, event_type, id DESC);

-- 11. 决策记忆表
CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  memory_type TEXT NOT NULL CHECK (memory_type IN ('must_do','must_not')),
  content TEXT NOT NULL,
  source TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memories_proj ON memories(project_id, enabled);

-- 12. 必须先问我拦截清单表
CREATE TABLE IF NOT EXISTS guardrails (
  id TEXT PRIMARY KEY,
  rule_name TEXT NOT NULL,
  pattern_type TEXT NOT NULL CHECK (pattern_type IN ('command_regex','path_glob','builtin_outside_wt','builtin_prompt_rule')),
  pattern_value TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  is_builtin INTEGER NOT NULL DEFAULT 0 CHECK (is_builtin IN (0, 1)),
  created_at TEXT NOT NULL
);

-- 13. 项目级覆盖表
CREATE TABLE IF NOT EXISTS project_guardrail_overrides (
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  guardrail_id TEXT NOT NULL REFERENCES guardrails(id) ON DELETE CASCADE,
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  PRIMARY KEY (project_id, guardrail_id)
);

-- 14. MCP 写工具幂等结果账本表
CREATE TABLE IF NOT EXISTS mcp_idempotency_records (
  scope_type TEXT NOT NULL CHECK (scope_type IN ('session','stage')),
  scope_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_sha256 TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('completed','failed')),
  response_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  PRIMARY KEY (scope_type, scope_id, tool_name, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_mcp_idem_expires ON mcp_idempotency_records(expires_at);

-- 15. 阶段增量信箱表
CREATE TABLE IF NOT EXISTS stage_outbox (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  requirement_id INTEGER NOT NULL REFERENCES requirements(id) ON DELETE CASCADE,
  stage_id TEXT NOT NULL REFERENCES requirement_stages(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  content_text TEXT NOT NULL,
  attachments_json TEXT,
  consumed_at TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_stage_outbox_pending
  ON stage_outbox(stage_id, consumed_at, created_at);
CREATE INDEX IF NOT EXISTS idx_stage_outbox_req
  ON stage_outbox(requirement_id, consumed_at, created_at);

-- 16. 项目级工程工作日志表（严格绑定 project_id 隔离）
CREATE TABLE IF NOT EXISTS project_worklogs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  requirement_id INTEGER NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  touched_files_json TEXT NOT NULL DEFAULT '[]',
  final_commit_sha TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_project_worklogs_project_created
  ON project_worklogs(project_id, created_at DESC);
