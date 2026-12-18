# 05 · IPC 契约、可观测性与打包发布

> 相关决策：`D16` `D23` `D30` `D53` `D54` `D62` `D63` `D65` `D66` `D67` `D70` `D71` `D73` `D74` `D75` `D76` `D77`

---

## 1. 类型化 IPC 协议（Main ↔ Preload ↔ Renderer）

Electron 启用 `contextIsolation: true`、`nodeIntegration: false`，Preload 仅暴露类型安全的 `window.beeclaw` 命名空间；Main 端所有 `ipcMain.handle` 均用 `zod` 校验入参并返回统一 `Result<T>` 包装。

### 1.1 唯一权威 Request / Invoke 通道总表（`src/shared/ipc-channels.ts` & `src/shared/ipc.ts` 唯一命名来源）

> **跨项目 / 跨会话硬隔离契约（P0-5）**：所有带业务作用域的 IPC 通道必须在前端显式传入最小隔离键，**并在 Main 进程同一 SQLite 事务内校验资源链归属**（`project.id` → `session.project_id` → `requirement.session_id` → `stage.requirement_id`），任何越界访问立即抛 **`ERR_CROSS_SESSION_FORBIDDEN`**。  
> **通用业务错误码**：`ERR_NOT_GIT_REPO`、`ERR_ACTIVE_TASKS_BLOCKING`、`ERR_READONLY_ROLE_REWORK`、`ERR_EXECUTION_LOCKED`、`ERR_CODEX_AUTH_INVALID`、`ERR_CODEX_HOME_UNAVAILABLE`、`ERR_CODEX_NOT_FOUND`、`ERR_CODEX_VERSION_UNSUPPORTED`、`ERR_HOOK_DISCONNECTED`、`ERR_COMMIT_HOOK_FAILED`、`ERR_CROSS_SESSION_FORBIDDEN`、`ERR_PATH_OUTSIDE_WORKTREE`、`ERR_BACKUP_FILE_CHANGED`、`ERR_BACKUP_INVALID_SCHEMA`、`ERR_DUPLICATE_REQUEST`、`ERR_INTERACTION_ALREADY_PENDING`、`ERR_INTERACTION_ALREADY_RESOLVED`、`ERR_NO_ENABLED_ROLES`、`ERR_AUTO_RELAY_LIMIT`、`ERR_WORKTREE_DELETE_FORBIDDEN`、`ERR_ROUTER_BUSY`、`ERR_ROUTER_TIMEOUT`、`ERR_UPDATE_NOT_READY`。

| 领域 | 唯一通道名 | 最小隔离键 + 请求核心参数（Zod 校验） | 返回值核心结构 | Main 事务校验与说明 |
| :--- | :--- | :--- | :--- | :--- |
| **应用引导** | `app:bootstrap`、`app:get-health` | `{}` | `{ projects, activeProject, roles, guardrails, settings, engineHealth }` | 先预热 `@openai/codex@0.172.0` 与 `~/.codex` 链接/登录态探测缓存再快照 `settings`，防止启动竞态返回过期设置 |
| **项目** | `project:pick-folder`、`project:register-path`、`project:switch`、`project:update`、`project:remove` | `register-path: { rootPath }`、`switch: { targetProjectId, confirmPause }`、`update/remove: { projectId, ... }` | `ProjectDto`（含 `pathMissing`、`allowWorkerNetwork`、`writableRoots`） | 切出先暂停原项目（含对 H1 挂起 Hook 返回 `deny` 并清树），再切入仅自动恢复 `project_switch` |
| **角色** | `role:list`、`role:upsert`、`role:toggle-enabled`、`role:delete`、`role:import-presets` | `upsert: RoleUpsertSchema`（含 `routable`/`scopeSummary`/`notScopeSummary`，仅 `codex \| mock`）、`delete: { roleId, confirm? }` | `RoleDto[]` / `{ affectedProjectIds }` | 全局角色库修改下一次对话生效 |
| **记忆与护栏** | `memory:list`、`memory:upsert`、`memory:toggle`、`memory:delete`、`guardrail:list`、`guardrail:upsert`、`guardrail:delete`、`guardrail:reset`、`guardrail:set-project-override` | 记忆与项目护栏覆盖必带 `{ projectId, ... }` | `MemoryDto[]` / `GuardrailDto[]` | 记忆严格按 `projectId` 隔离；项目级护栏覆盖支持开关切换 |
| **会话与草稿** | `session:list`、`session:search`、`session:create`、`session:rename`、`session:delete`、`session:list-messages`、`session:list-messages-page`、`session:get-draft`、`session:save-draft`、`session:attach-files`、`session:cache-image` | `{ projectId, sessionId?, beforeMessageId?, limit?, ... }` | `SessionDto` / `MessageDto[]` / 分页消息 / `SessionDraft` | 强校验 `session.project_id === projectId`；支持按游标分页加载历史消息与图片本地缓存 |
| **对话** | `chat:send`、`chat:stop-router`、`chat:retry` | `{ projectId, sessionId, requestId, text?, attachments? }` | `{ messageId, status }` | 校验归属与 `requestId` 幂等；Router 无状态单轮处理中禁并发入队（`D6`） |
| **卡片决策** | `card:resolve-confirm`、`card:resolve-memory`、`card:submit-decision`、`card:resolve-guardrail` | `confirm: { projectId, sessionId, msgId, cardVersion, requestId, action: 'confirm'\|'revise', customNote?, stepToggles? }`；`memory/decision/guardrail` 带完整隔离键与交互 ID | `{ ok: true, alreadyResolved?: boolean }` | 事务内校验 `reqId -> sessionId -> projectId`、`cardVersion` 乐观锁与交互/执行绑定；`resolve-guardrail` 同时承接 H1 拦截与 `request_write_access` 目录写授权 |
| **需求与直达** | `req:list`、`req:list-project`、`req:get-detail`、`req:get-diff-summary`、`req:get-diff-file`、`req:pin`、`req:stop`、`req:retry`、`req:approve-stage`、`req:send-direct`、`req:interrupt-and-deliver`、`req:commit-final`、`req:archive-final`、`req:pause-all`、`req:pause-all-projects`、`req:resume-all`、`req:recover-interrupted`、`ui:set-active-drawer` | 单需求动作必带 `{ projectId, sessionId, reqId, ... }`；`pause-all/resume-all/recover`: `{ projectId }`；`pause-all-projects`: `{}` | `RequirementCardDto` / `RequirementDetailDto`（含 `documents`、`pipeline`） / Diff 摘要与单文件 Diff / `req:commit-final` 失败返回 `ERR_COMMIT_HOOK_FAILED` + `stderr` | 事务内校验归属；`interrupt-and-deliver` 中止当前轮并立即投递待投递追问；`archive-final` 归档纯调研/无改动需求并写入 `project_worklogs`；`pause-all-projects` 供跨项目备份/更新门禁使用 |
| **Worktree** | `worktree:list`、`worktree:remove` | `list: { projectId }`、`remove: { projectId, reqId, deleteBranch? }` | `WorktreeSummaryDto[]` | 事务内按 `projectId` 校验 `req.project_id === projectId` 且 `req.status IN ('completed','stopped')` |
| **外部工具** | `ext:open` | `{ projectId, reqId, kind: 'finder'\|'editor'\|'terminal'\|'stage_doc', stageId? }` | `{ ok: true }` | 事务内校验 `req.project_id === projectId`；`finder`/`editor`/`terminal` 打开对应 `worktree_path`，`stage_doc` 打开关联阶段的受管 `.md` 交付文档 |
| **设置 / 备份 / 更新 / 日志** | `settings:update`、`engine:recheck`、`engine:list-models`、`usage:refresh`、`backup:export`、`backup:preview-import`、`backup:apply-import`、`updater:check`、`updater:download`、`updater:install`、`logs:open-dir` | `engine:list-models: { engine, forceRefresh? }`、`preview-import: { filePath }`、`apply-import: { previewToken, filePath, mode: 'merge'\|'overwrite' }` | `list-models` 返回 `EngineModelCatalogDto`（30s 可用缓存）；`preview` 返回 `{ previewToken, fileSha256, summary }` | `engine:recheck` 与 `codexPathOverride` 变更均失效模型缓存；`apply-import` 校验 `fileSha256`（`ERR_BACKUP_FILE_CHANGED`）且仅读写全局设置/角色/护栏（不删项目历史）；`overwrite`/`updater:install` 按**跨全部项目**查询拦截活跃（含 H1）任务 |

#### 1.1.0 v1.1 通道与参数增量（`D73`–`D77`，唯一命名来源仍为 `ipc-channels.ts` / `ipc.ts`）

**既有通道参数扩展（均为可选字段，向后兼容）**：

| 通道 | 新增参数 | 说明 |
| :--- | :--- | :--- |
| `project:update` | `defaultWorkspaceMode?: 'direct' \| 'worktree'` | 项目默认工作区模式（`D76`），仅影响新立项需求 |
| `role:upsert` | `deliverableFormat?: 'structured_markdown' \| 'html'` | 角色交付文档格式（`D75`），对新派发需求生效（`D44` 快照） |
| `settings:update` | `dispatchConfirmMode?: 'always' \| 'smart' \| 'auto'` | 派单前流程确认策略（`D73`），主输入框快捷开关复用此通道 |
| `card:resolve-confirm` | `workspaceModes?: Record<draftKey, 'direct' \| 'worktree'>` | `CARD-02` 单次覆盖每个拟建需求的工作区模式；服务端确认落库事务内按主工作区互斥规则二次校验并自动降级为 `worktree` 或入队等待 |
| `req:commit-final` | `amend?: boolean` | `true` 仅在 `req:get-commit-context.canAmend` 为真时被接受，否则报 `ERR_VALIDATION_FAILED`（`D77`） |
| `req:archive-final` | `allowDirtyDirect?: boolean` | 仅 `direct` 模式允许在有代码改动时「仅标记完成」；`worktree` 模式有改动时服务端强制拒绝（`D77`） |

**新增通道**（均在 Main 事务内校验 `project → session → requirement → stage` 归属链，越界报 `ERR_CROSS_SESSION_FORBIDDEN`）：

| 通道 | 请求 | 返回 | 说明 |
| :--- | :--- | :--- | :--- |
| `req:get-commit-context` | `{ projectId, sessionId, reqId }` | `{ canAmend, lastCommitMessage, workspaceMode, hasChanges, branchName }` | 只读 Git 查询（`D77`），驱动 `CommitModal` 与验收按钮组 |
| `doc:get-handoff` | `{ projectId, sessionId, reqId, stageId }` | `{ title, markdown, generatedAt }` | 返回主进程组装给该 Worker 的完整交接 Brief（任务目标、上游摘要、命中决策记忆、约束条件），用于 `CARD-12` 模态窗（`D74`/`D75`） |
| `doc:export` | `{ projectId, sessionId, reqId, stageId, source: 'deliverable' \| 'handoff', exportFormat: 'md' \| 'html' }` | `{ savedPath: string \| null }` | Main 调用系统原生保存对话框（`dialog.showSaveDialog`），`null` 表示用户取消；Markdown 可导 `.md` 或带内置样式与目录的单文件 `.html`，HTML 交付仅导 `.html`（`D75`） |
| `doc:open-in-browser` | `{ projectId, sessionId, reqId, stageId }` | `{ ok: true }` | 仅允许打开该阶段受管 `.html` 交付产物（`shell.openPath`），绝不透传渲染进程任意路径 |

> 文档内容读取复用既有 `req:get-detail.documents`（新增 `format: 'md' \| 'html'` 与 `rawContent` 字段），不单独新增 `doc:get-deliverable`。受管文件路径仍位于 `<userData>/artifacts/req-<id>/`（HTML 交付落盘为 `.html`）。

#### 1.1.1 写通道事务归属校验、卡片幂等与共享 DTO 口径（P1-2 / P1-5）

1. **共享 DTO 字段唯一映射（P1-2，与原型统一）**：
   - `RoleDto` 与 `RequirementCardDto` 统一使用 `engine: "codex" | "mock"` 与只读展示文案字段 **`engineLabel: string`**（例如 `"Codex CLI"` / `"MockAdapter"`）；**禁止再使用旧 `cli` 字段或 `t.engine || t.cli` 双字段回退**。
   - `RequirementCardDto` 必带 `{ id, projectId, sessionId, title, currentRoleId, roleName, assignee, engine, engineLabel, model, status, pauseReason, pausedFromStatus, pendingInteractionId, pendingInteractionType, activeExecutionId, priorityTier, queueOrder, branchName, worktreePath }`。
2. **逐写通道事务归属与重复提交语义表（P1-5）**：

| 写通道名 | Zod 核心校验 Schema | SQLite 事务内归属查询（禁止仅按单 ID 更新） | 重复提交 / 竞态处理 |
| :--- | :--- | :--- | :--- |
| `project:switch` | `{ targetProjectId: z.string(), confirmPause: z.boolean() }` | 查询 `projects WHERE id = targetProjectId`；校验当前激活项目是否存在活跃任务（含 H1） | 并发重复切换按全局切项目互斥锁拒绝并返回当前状态 |
| `project:update` / `project:remove` | `{ projectId: z.string(), ... }` | 查询 `projects WHERE id = projectId`；`remove` 校验无活跃任务（含 H1） | 重复删除报 `ERR_PROJECT_NOT_FOUND` |
| `session:rename` / `delete` / `save-draft` | `{ projectId, sessionId, ... }` | `SELECT 1 FROM sessions WHERE id = ? AND project_id = ?` | 越权/不匹配直接抛 `ERR_CROSS_SESSION_FORBIDDEN` |
| `chat:send` | `{ projectId, sessionId, requestId, text?, attachments? }` | 校验 `session.project_id === projectId` 且当前会话 Router 空闲 | 同一 `{sessionId, requestId}` 幂等返回既有 `{ messageId }` |
| `card:resolve-confirm` | `{ projectId, sessionId, msgId, cardVersion, requestId, action: 'confirm'\|'revise', customNote?, stepToggles? }` | `JOIN sessions` 校验 `m.id = msgId AND m.session_id = sessionId AND s.project_id = projectId AND m.kind = 'confirm'` | 比对 `cardVersion` 与 `resolved`：同 `requestId` 幂等返回 `{ ok: true, alreadyResolved: true }`；不同 `requestId` 且已处理/已过期（stale）报 **`ERR_INTERACTION_ALREADY_RESOLVED`** |
| `card:resolve-memory` | `{ projectId, sessionId, msgId, cardVersion, requestId, action, editedContent? }` | 校验 `m.id = msgId AND m.session_id = sessionId AND s.project_id = projectId AND m.kind = 'memory'` | 同 `requestId` 幂等返回 `{ ok: true, alreadyResolved: true }`；已提交/已忽略后再提交新 `requestId` 报 **`ERR_INTERACTION_ALREADY_RESOLVED`** |
| `card:submit-decision` | `{ projectId, sessionId, reqId, stageId, interactionId, requestId, answer, remember }` | 校验 `req.session_id = sessionId AND req.project_id = projectId AND req.current_stage_id = stageId AND req.pending_interaction_id = interactionId AND req.pending_interaction_type = 'decision'` | 同 `requestId` 幂等返回；已解决/已被停止报 **`ERR_INTERACTION_ALREADY_RESOLVED`**；成功后置 `queued(tier=0)` 并调 `scheduleNext()` |
| `card:resolve-guardrail` | `{ projectId, sessionId, reqId, stageId, executionId, interactionId, requestId, decision, reason? }` | 校验归属链 + `active_execution_id = executionId AND pending_interaction_id = interactionId AND pending_interaction_type = 'guardrail'` | 必须匹配内存挂起 Hook 句柄；重复/过期或句柄已销毁报 **`ERR_INTERACTION_ALREADY_RESOLVED`** 或 **`ERR_EXECUTION_LOCKED`** |
| `req:pin` / `stop` / `retry` / `approve-stage` / `send-direct` / `commit-final` | `{ projectId, sessionId, reqId, ... }` | `SELECT * FROM requirements WHERE id = ? AND session_id = ? AND project_id = ?` | 事务内前置状态守卫检查；H1/运行锁定态禁止 `retry`/`send-direct`（报 `ERR_EXECUTION_LOCKED`） |
| `worktree:remove` / `ext:open` | `{ projectId, reqId, kind?, stageId?, ... }` | `SELECT worktree_path, status FROM requirements WHERE id = ? AND project_id = ?` | 仅限目标 `projectId` 下存在记录的 `worktree_path` 或同需求阶段受管 `stage_doc` 文档路径，绝不透传渲染进程任意路径 |
| `backup:apply-import` / `updater:install` | `apply: { previewToken, filePath, mode }`; `install: { confirm? }` | 校验 `previewToken` + `fileSha256`，并查**全部已登记项目**活跃任务表（不限于当前项目，含 H1） | 任意项目有活跃/H1 任务即报 `ERR_ACTIVE_TASKS_BLOCKING`；文件变更报 `ERR_BACKUP_FILE_CHANGED`；`overwrite` 仅替换全局配置不删项目/会话历史 |

### 1.2 Main → Renderer 增量推送与流式节流

| 事件通道 | 推送内容与背压保护 |
| :--- | :--- |
| `event:router-stream` | Router 思考块、工具调用、正文文本与最终卡片；文本增量做 `50ms` 节流打包，防止高频重渲染 |
| `event:requirement-updated` | 需求状态变更、队列顺序、花名与阶段进度条增量更新（用于刷新右侧任务区与顶栏全局胶囊） |
| `event:worker-events-batch` | Worker `thinking` / `command` / `file_change` / `message` 事件按 `50ms` 或每 20 条合批推送给当前已打开的抽屉订阅者 |
| `event:guardrail-pending` | `PreToolUse` Hook 触发 `CARD-06` 阻塞提示（携带待审批命令/路径、规则名与唯一拦截 ID） |
| `event:project-branch-changed` | `HeadWatcher` 检测到外部切分支后的新分支名 |
| `event:updater-state` | 检查更新进度、新版本说明、下载百分比与就绪通知 |
| `event:navigate-to-requirement` | 用户点击系统通知横幅后通知前端切换至对应会话并展开详情抽屉 |
| `event:system-banner-changed` | 系统级横幅状态变更（如重启恢复横幅、全局暂停/更新拦截提示等） |
| `event:message-upserted`（v1.1，`D74`） | 主进程向主对话流插入新卡片（`CARD-05`/`06`/`11`/`12`/`13`）或更新旧卡片处理状态时实时推送，负载 `{ sessionId, message: MessageDto, mode: 'insert' \| 'update' }`；与 `event:requirement-updated` 在同一事务后成对广播，保证双端同步 |

---

## 2. 结构化运行日志管线（`REL-06` / `D71`）

### 2.1 三通道隔离与 JSONL 格式
日志服务 `AppLogger` 在 Main 进程统一托管，按平台标准目录输出单行 JSONL：
- **目录**：macOS `~/Library/Logs/BeeClaw/`；Windows `%APPDATA%\BeeClaw\logs\`。
- **文件通道**：
  1. `app-YYYY-MM-DD.log`：Electron 启停、SQLite 迁移、IPC 异常、托盘/休眠、备份恢复、GitHub Releases 更新日志。
  2. `router-YYYY-MM-DD.log`：Router 模型、单轮耗时、Token 用量、MCP 调度工具摘要、退避重试与用户手动停止记录。
  3. `workers/req-<id>-<role>.log`：按需求与角色阶段隔离，记录脱敏后 CLI 启动命令行、环境变量键清单（不含值）、`stdout`/`stderr` 关键事件、MCP 工具调用、`PreToolUse` Hook 命中与决策结果、`git worktree` / `git commit` 错误。
- **结构化字段**：
  ```json
  { "ts": "2026-11-30T10:30:12.345+08:00", "level": "INFO", "channel": "worker", "reqId": 12, "stageId": "stg-1", "event": "hook.pre_tool_use", "msg": "Blocked git push", "meta": { "rule": "禁止 git push" } }
  ```

### 2.2 级别、分级降噪、轮转、保留期与强制脱敏
1. **日志级别与精细分层**：
   - 运行期随时在设置页切换 `INFO`（生命周期与报错） / `DEBUG`（完整 Codex JSONL 事件帧与 Prompt 摘要、MCP 载荷）。
   - Worker 事件经 `resolveWorkerEventLogLevel` 分级：`thinking`、`message` 等流式中间内容归 `DEBUG`；命令退出码非 0 归 `WARN`；`error` 归 `ERROR`；生命周期状态变迁与成功命令归 `INFO`。
   - Router 工具调用日志经 `RouterThoughtLogTracker` 仅在进入终态（`completed` / `failed`）时按 `toolCall` ID 去重写入一次，避免流式思考增量导致日志刷屏重复。
2. **轮转与清理**：单文件达 `10 MB` 自动重命名为 `.1` / `.2` 滚动切割；应用启动时根据 `logRetentionDays`（默认 `30` 天）扫描删除过期日志文件。
3. **强制脱敏过滤器（写入前统一经过）**：
   - 正则替换 `sk-[A-Za-z0-9_-]{12,}`、`Bearer\s+[A-Za-z0-9._-]+`、`password|secret|token|apiKey` JSON 字段值；
   - CLI 启动参数与环境快照仅打印允许展示的配置键名，严禁打印完整 `process.env`。
4. **一键排障入口**：设置页「通用」卡片提供 `[打开本地日志目录]`，IPC 调用 `shell.openPath(logDir)` 直接在 Finder / Explorer 打开。

---

## 3. 系统托盘、通知与退出保护（`D23` / `D54`）

1. **窗口关闭默认最小化到托盘（`D54`）**：
   - 监听主窗口 `close` 事件：当 `closeBehavior === 'tray'` 且非真退出时 `event.preventDefault(); mainWindow.hide()`。
   - 系统托盘右键菜单：`显示 BeeClaw 主窗口`、`全局暂停/恢复全部活跃任务`（实时显示运行/排队数）、`退出应用`。
2. **带任务退出强提醒**：
   - 从托盘/快捷键触发退出且存在 `running`、`queued` 或 **H1 挂起中的 `decision(guardrail)`** 任务时，弹出原生二次确认弹窗（提示强退将中断正在运行的 CLI 进程），用户确认后对所有挂起 Hook 先返回 `deny` 并调用递归进程树强杀清空全部子进程再 `app.quit()`。
3. **系统通知与点击定位（`D23`）**：
   - 仅当应用失焦/最小化到托盘（或未处于当前任务抽屉且用户未关闭通知）时，在任务进入 `blocked`、`failed`、`decision`（含 `CARD-06`）、`review` 触发原生 `Notification`；
   - 点击通知时呼起主窗口并发送 `event:navigate-to-requirement`，自动切换关联会话并滑出该需求详情抽屉。

---

## 4. 打包与 GitHub Releases 应用内更新（`D63`）

- **打包配置（`electron-builder.yml`）**：
  - macOS：`dmg` + `zip`（arm64 / x64），声明 `publish.provider = "github"`（配合后续公开 Release 仓库）。
  - Windows：`nsis` 安装包。
  - 原生模块：配置 `asarUnpack` 正确解包 `better-sqlite3`、`@openai/codex*` 原生二进制与 `hook-guard.cjs`。
- **更新安全门禁（联动 `D62` + `D67`）**：
  - 使用 `electron-updater` 执行检查与后台下载；
  - **未签名 macOS 优雅降级**：检测到当前 macOS 包未签名公证（或 `quitAndInstall` 不可原地替换）时，界面状态提示直接提供「前往 Release 下载 DMG 手动替换」；
  - **安装前必过双门禁（P0-3）**：查询**全部已登记项目**，只要任意项目存在活跃任务（`running` / `queued` / H1 挂起的 `decision(guardrail)`）即强制拦截安装并提示 `[一键暂停全部项目活跃任务]`；放行后先自动生成一份全局配置 `.beeclaw-backup.json` 升级前快照存入 `backups/`，再重启替换。

---

## 5. 分阶段开发实施路线图

| 阶段 | 核心交付内容 | 阶段完成验收标准（含自动化测试，v1 已全部验收完成） |
| :--- | :--- | :--- |
| **Phase 0：工程骨架与 Mock 全链路闭环** | `electron-vite` + React + Tailwind v4 + `tokens.css`、SQLite 16 表基线迁移、状态机与调度器、`MockAdapter`、三栏界面与基础组件库、`CARD-01`–`CARD-10` | `MockAdapter` 端到端跑通：发对话 → 确认卡 → 创建需求 → 决定卡片 → 阶段/最终验收 → 直达返工 → 切换项目暂停恢复；核心调度与 SQLite 16 表单测全绿。 |
| **Phase 1：真实 Codex 引擎与 MCP / Hook 协议** | `CodexAdapter`、`CodexProcessRunner`（含树级强杀）、`LocalHttpMcpBridge`（带 `default_tools_approval_mode`）、托管 `CODEX_HOME` + `PreToolUse` Hook、`UsageReader` | 实测真 Codex 订阅跑通：多轮接力、中途中止无残留进程 + `resume` 续接、只读角色禁写、`ask_decision` 弹卡、`CARD-06` 拦截命令行、`local_image` 识图。 |
| **Phase 2：Git Worktree、Diff 验收与本地提交闭环** | 文件夹登记与 `HEAD` 实时跟随、Worktree 管理、懒加载 Diff 与越界标红、`git commit` 与 `pre-commit` 失败三出口、外部工具唤起 | 完整仓库集成测试：外部切分支同步、worktree 隔离改代码、故意触发 `pre-commit` 失败验证 3 个恢复路径；全链路无任何 `push`/`merge` 调用。 |
| **Phase 3：可观测性、备份更新、托盘与打包验收** | 三通道脱敏日志（`REL-06`）、`.beeclaw-backup.json` 导出导入、系统托盘/通知、`electron-updater`（GitHub Releases）与 Playwright E2E 烟测 | 校验脱敏日志不含密钥、覆盖恢复门禁拦截活跃任务、`npm run build` 打包产出 macOS/Windows 安装包并完成 E2E 冒烟测试。 |

### 5.1 v1.1 迭代路线图（Phase A → D）

| 阶段 | 核心交付内容 | 对应验收 | 阶段完成验收标准 |
| :--- | :--- | :--- | :--- |
| **Phase A：文档基线与数据模型** | `docs/DECISIONS.md`（`D73–D78`）与 `docs/design/` 同步；`0002_v1_1.sql` 迁移；`domain.ts` / `backup.ts` / `ipc*.ts` Schema 与 Repository 字段扩展；`DEFAULT_APP_SETTINGS.dispatchConfirmMode` | —（基线） | `typecheck` / `lint` / `test` 全绿；迁移测试覆盖旧库升级与 `messages` 表重建后数据完整、非法枚举拒绝 |
| **Phase B：核心编排与弹性工作区** | 派单确认硬拦截；`direct` / `worktree` 双模式与主工作区互斥锁；「仅标记完成」与 `--amend` 合并提交 | `V11-01` / `V11-05` / `V11-06` | Vitest 覆盖硬拦截、互斥分流、`amend` 白名单与禁止子命令；Mock 全链路跑通 |
| **Phase C：Chat-First 主对话流与文档阅读器** | `SessionCardPublisher` + `event:message-upserted`；`CARD-05/06/11/12/13` 主对话流化与双端同步；交付文档格式注入、文档阅读器模态窗与导出 | `V11-02` / `V11-03` / `V11-04` | 双端状态同步、幂等防重、不触发 Router LLM 的单测；模态窗渲染/导出验证 |
| **Phase D：模态窗与全量 UI 打磨** | `RoleEditorModal`；「启用角色与说明」「决策记忆」两处缺陷修复；全应用双主题×四档缩放逐页巡检 | `V11-07` / `V11-08` | `npm run typecheck && npm run lint && npm test && npm run test:e2e && npm run build` 全绿 |
