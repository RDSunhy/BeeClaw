# 03 · Codex 集成与 MCP / 护栏协议

> 相关决策：`D3` `D6` `D14` `D15` `D16` `D29` `D33` `D44` `D52` `D53` `D55` `D56` `D65` `D66` `D72`  
> 技术验证依据：已通过仓内集成探针测试（`tests/integration/codex/version-probe.test.ts`、`jsonl-probe.test.ts`、`resume-probe.test.ts`、`packaging-probe.test.ts`）对随包 `@openai/codex@0.172.0` 原生二进制、JSONL 事件流、`resume` 与 `asarUnpack` 路径完成实测固化。

---

## 1. 统一适配器抽象（`AgentAdapter` / `AgentSession`）

v1 按 `D72` 仅实现 **`CodexAdapter`** 与 **`MockAdapter`**，接口仍保持完全可插拔（`D56`），便于后续扩展其他 CLI / API 适配器。

```ts
export type AgentMode = "router" | "worker";

export interface AgentLaunchConfig {
  mode: AgentMode;
  workingDirectory: string;
  model?: string;
  reasoningEffort?: string;             // 动态推理强度；模型不支持或留空 "" 时省略 -c model_reasoning_effort
  accessMode: "write" | "read-only";
  networkAccessEnabled: boolean;        // Router=false; Worker 默认跟随项目 allowWorkerNetwork=true（可设 false 禁用）
  ephemeral?: boolean;                  // Router 无状态单轮分诊置 true（--ephemeral）
  writableRoots?: string[];             // Worker 额外可写目录白名单（预设/项目自定义/阶段授权）
  scratchTempDir?: string;              // 只读角色独立临时目录（<userData>/stage-scratch/req-<id>/<stageId>）
  disabledMcpServers?: string[];        // Router 启动时自动禁用的外部用户 MCP 名称列表
  repoReadOnlyTarget?: string;          // 只读角色只读访问的仓库/worktree 路径
  mcpServerUrl?: string;                // LocalHttpMcpBridge URL
  guardrailSocketUrl?: string;          // GuardrailHookServer URL (Worker 写保护与高危命令拦截)
  envTags?: Record<string, string>;     // 如 BEECLAW_REQ_ID, BEECLAW_STAGE_ID
  meta?: Record<string, unknown>;
}

export interface AgentTurnInput {
  text: string;
  images?: string[];                    // 本地缓存 PNG/JPG/WebP 绝对路径 (D66)
  resumeThreadId?: string;              // 用于多轮对话或中断/暂停恢复
}

export type AgentEvent =
  | { type: "thread.started"; threadId: string }
  | { type: "thinking.delta"; text: string }
  | { type: "message.completed"; text: string }
  | { type: "command.started"; itemId: string; command: string }
  | { type: "command.completed"; itemId: string; command: string; exitCode: number; output: string }
  | { type: "file.changed"; changes: Array<{ path: string; kind: "add" | "update" | "delete" }> }
  | { type: "mcp.called"; server: string; tool: string; status: "in_progress" | "completed" | "failed"; error?: string }
  | { type: "usage.reported"; usage: TokenUsageSnapshot }
  | { type: "turn.failed"; message: string };

export interface AgentAdapter {
  readonly id: "codex" | "mock";
  detectAvailability(): Promise<EngineAvailability>;
  listModels(): Promise<EngineModelCatalogDto>;
  runTurn(config: AgentLaunchConfig, input: AgentTurnInput, onEvent: (ev: AgentEvent) => void): AgentTurnHandle;
}

export interface AgentTurnHandle {
  abort(reason: "pause" | "stop" | "timeout" | "user_interrupt"): Promise<void>;
  completion: Promise<{ threadId: string | null; finalResponse: string; usage: TokenUsageSnapshot | null }>;
}
```

---

## 2. `CodexProcessRunner`（基于 P0 探针定案）

### 2.1 包分发边界与自控 `spawn`（P1-4 & P0-7 定案）
P0 探针使用 `@openai/codex-sdk 0.172.0` 验证时发现了两个限制：
1. SDK 未透传 `--dangerously-bypass-hook-trust`，导致托管 `CODEX_HOME` 中的 `hooks.json` 无法触发 `PreToolUse`；
2. SDK 中止仅调用 `child.kill()`，未递归清理 Codex 沙箱派生的独立进程组子进程（`sleep`/构建/测试进程会残留为孤儿进程）。

因此：**v1 生产运行时不依赖 `@openai/codex-sdk`**，`package.json` 直接锁定安装 **`@openai/codex@0.172.0`**（自动随平台拉取 `@openai/codex-darwin-arm64`、`@openai/codex-darwin-x64` 或 `@openai/codex-win32-x64` 原生二进制，并配 `asarUnpack` 解包）。当用户设置自定义路径 `codexPathOverride` 时，必须先执行 `<path> --version` 校验 `>= 0.172.0`。

**安全参数强制生成边界（P0-7）**：v1 移除设置页自由「额外启动参数」输入（`SET-03`），以下全部安全参数**一律由 Main 进程强制拼装**，严禁任何用户输入覆盖或追加 `-c`、`--sandbox`、`--cd`、`--model`、`--profile`、`--dangerously-bypass-approvals-and-sandbox`、`--ignore-user-config` 等参数：

```text
codex exec --json
  --dangerously-bypass-hook-trust               # 仅 Worker 挂载护栏 Hook 时传递
  --sandbox <read-only | workspace-write>       # Router=read-only; Worker 全员采用 workspace-write
  --cd <routerWorkspace | worktreePath | stageScratchDir>
  --model <model>
  -c approval_policy="never"
  -c model_reasoning_summary="auto"
  -c sandbox_workspace_write.network_access=<true|false>
  [-c sandbox_workspace_write.writable_roots=["..."]]  # Worker 额外可写目录白名单（只读角色不含仓库根目录）
  [-c model_reasoning_effort="<effort>"]        # 仅当模型支持且非空时传入
  [-c mcp_servers.<ext>.enabled=false ...]      # Router 自动禁用检测到的外部用户 MCP Server
  -c mcp_servers.beeclaw.url="<http://127.0.0.1:port/mcp>"
  -c mcp_servers.beeclaw.enabled=true
  -c mcp_servers.beeclaw.default_tools_approval_mode="approve"   # P0 Follow-up A 实测关键项
  -c mcp_servers.beeclaw.bearer_token_env_var="BEECLAW_MCP_TOKEN"
  [--ephemeral]                                 # Router 无状态单轮分诊固定开启
  [--skip-git-repo-check]                       # Router 或非 git 工作目录（如 stageScratchDir）
  [--image <path> ...]
  [resume ...]
```

### 2.2 订阅鉴权、环境隔离与 `app-server` 能力探测（`D52` / `D72`）
- 子进程启动时构造全新 `env`：复制宿主必要环境变量（`PATH`、`HOME`、`USERPROFILE` 等），**强制删除 `OPENAI_API_KEY` 与 `CODEX_API_KEY`**，确保 100% 复用 `~/.codex` 个人订阅或已配置 Provider、绝不误走环境变量按量计费。
- 注入隔离标记：`CODEX_HOME=<userData>/codex-home-<variant>`（按 `router` / `worker` / `probe` / `auth-probe` 分目录隔离，避免并发探测与运行互删软链，见第 5 节）、`BEECLAW_REQ_ID=<id>`、`BEECLAW_TURN_ID=<turnId>`。
- **动态模型目录探测（`probeCodexModels`）**：通过 `codex app-server --listen stdio://` 发送 JSON-RPC `initialize` → `initialized` → 分页 `model/list`，拉取真实可用模型清单及每模型的 `supportedReasoningEfforts` 与 `defaultReasoningEffort`；若 `~/.codex` 尚不存在则使用空探测目录 `codex-home-probe-empty` 列出内置目录，结束后经 `killProcessTree` 回收子进程。
- **就绪态探测回退（`detectAvailability` + `probeCodexAccount`）**：先在隔离 `codex-home-auth-probe` 下运行 `codex login status`；若返回 `Not logged in` 或非零退出码，回退调用 `codex app-server` 的 `account/read`（`{ refreshToken: false }`），当 `account != null` 或 `requiresOpenaiAuth === false`（例如用户通过 Codex App 配置了免 OpenAI 登录的自定义 Provider）时判定已就绪，全程不读取或复制 `~/.codex/config.toml` 或 `auth.json`。

### 2.3 递归后代进程树清理（解决 P0 Follow-up C 孤儿进程问题）
因为 Codex 沙箱执行 shell 时可能创建独立进程组/会话（仅杀 `-pgid` 无法触达孙进程），`abort()` 必须执行**先收集后代、自底向上强杀**：
1. **杀前快照树（macOS / Linux）**：
   - 在给 `codex` 主进程发送信号**之前**，读取 `ps -eo pid,ppid` 做 BFS 收集 `codex.pid` 的全部后代 PID 列表（反序排列：孙进程在前、父进程在后）。
   - 同时可按进程启动环境或命令行（包含唯一 `BEECLAW_TURN_ID` 标记）做二次兜底匹配，捕获脱离 `PPID` 链的进程。
2. **分阶段终止**：
   - 先对所有目标 PID 发 `SIGTERM`，等待最多 `1500ms` 观察 `close` 事件；
   - 仍存活者逐一发 `SIGKILL` 强制回收。
3. **Windows 实现**：调用 `taskkill /PID <pid> /T /F`，并在异常场景按 `BEECLAW_TURN_ID` / worktree 路径兜底扫描 WMI/PowerShell 进程。
4. **应用退出兜底**：Electron `before-quit` 事件同步清扫所有仍注册在 `ActiveProcessRegistry` 中的句柄。

---

## 3. 事件映射、Token 用量（`D53`）与 Router 精简模式

### 3.1 Codex JSONL → `AgentEvent` 映射
- 启动参数固定附带 `-c model_reasoning_summary="auto"` 以保证 Codex 推理摘要持续产出。
- `thread.started` → 提取并立即持久化 `thread_id`（保证中途中断也能 `resume`）。
- `item.started` / `item.updated` / `item.completed` 与增量事件：
  - `reasoning`（含 `item.updated`、`item.summary` / `item.content` 及 `reasoning_content_delta`，按 `itemId` 去重） → `thinking.delta`
  - `agent_message` → `message.completed`
  - `command_execution` → `command.started` / `command.completed`（含 `command`、`exit_code`、`aggregated_output`）
  - `file_change` → `file.changed`
  - `mcp_tool_call` → `mcp.called`
- `turn.completed` → 提取 `usage` 对象（P0 实测字段：`input_tokens`、`cached_input_tokens`、`cache_write_input_tokens`、`output_tokens`、`reasoning_output_tokens`）。

### 3.2 可插拔 `UsageReader`（`D53`）
1. **回合实时统计**：直接读取 Codex JSONL `turn.completed.usage`，汇总至会话累计消耗与单阶段统计。
2. **上下文占比估算**：按所选模型上下文窗口（从本地内置/探测目录读取，缺失则降级仅显 Token 总数不显百分比）计算 `pct = min(100, round((input_tokens + output_tokens) / contextWindow * 100))`。
3. **CLI 账户额度展示**：独立 `CodexUsageProbe` 读取 `~/.codex` 会话/限额缓存或 `codex` 状态信息；读不到时返回 `{ readable: false, reason: "当前账号未返回窗口额度" }`，前端优雅降级展示，**绝不报错阻塞主流程**。

### 3.3 无状态分诊 Router 精简模式（`D6` / `D59` / `D66` / `D72`）
- Router 采用**无状态单轮入口分诊**（`--ephemeral`，默认推理强度 `low`，单轮 `90s` 硬超时 `ERR_ROUTER_TIMEOUT`），不再常驻无限 `resume` 线程，也不再承担阶段完成后的 LLM 接力猜测（阶段推进与审查打回全部由 `PipelineEngine` 确定性驱动）。
- 启动参数固定为：`sandboxMode = "read-only"`、`networkAccessEnabled = false`、`approvalPolicy = "never"`，`--cd` 指向受管空目录 `<userData>/router-workspace/`（附 `--skip-git-repo-check`，与 `CODEX_HOME` `<userData>/codex-home-router/` 物理隔离）。
- 禁用内置工具与冗余扩展（`--disable` 关闭 `shell_tool` / `unified_exec` / `shell_snapshot` / `sleep_tool` / `multi_agent` / `memories` / `apps` / `plugins` / `browser_use` / `computer_use` / `skill_search`），并自动屏蔽外部用户 MCP（`-c mcp_servers.<name>.enabled=false`），仅保留 `view_image` 与 Router 专属 5 个 Local HTTP MCP 工具（见 4.1）。
- 上下文内联注入当前会话任务看板（含 `reusable` 硬闸标记）、最近 `project_worklogs` 与轻量 `codemap` 摘要；支持 `--image <cachedImagePath>` 透传主输入框截图；单轮可中断（点 `⏹ 停止` 调用 `abort("user_interrupt")` 并保留草稿）。

---

## 4. Local HTTP MCP Bridge（`127.0.0.1:0`）

应用启动后在 Main 进程监听 `127.0.0.1` 随机端口（仅本机回环，带每次启动随机生成的 Bearer / Path Token 防本机其他进程误调），为 Router 与 Worker 提供各自独立的 MCP 端点：`/mcp/router/:sessionId` 与 `/mcp/worker/:stageId`。

- **P0 实测免审批与逐工具真实注解（`src/shared/mcp.ts` 唯一来源，P0-3 定案）**：
  1. CLI `--config` 必须传 `mcp_servers.beeclaw.default_tools_approval_mode="approve"`，确保在 `approval_policy="never"` 下放行工具调用；
  2. **严禁统一标记 `readOnlyHint: true`**，必须按工具真实副作用在 `tools/list` 返回精确注解：

| 工具名 | `readOnlyHint` | `destructiveHint` | `idempotentHint` | 幂等键、重放返回与业务错误码（P0-4） |
| :--- | :---: | :---: | :---: | :--- |
| `query_session_tasks` | **`true`** | `false` | `true` | 仅只读查询当前 `sessionId` 任务（无写入）；跨会话传参报 `ERR_CROSS_SESSION_FORBIDDEN`；**同回合已完成派单/流转/发卡后禁止循环轮询**（抛 `ERR_INVALID_STATE_TRANSITION`） |
| `create_requirement` | **`false`** | `false` | `false` | **幂等键 `{sessionId, requestId}`**：同键同载荷重放返回 `{ requirementId, branchName, ..., duplicate: true }`（附带 `nextStep` 收口提示）；同键不同载荷报 `ERR_DUPLICATE_REQUEST`；无角色报 `ERR_NO_ENABLED_ROLES` |
| `send_to_requirement` | **`false`** | `false` | `false` | **幂等键 `{sessionId, requirementId, requestId}`**：校验 `req.session_id === sessionId`；运行中禁止 `handoff` / `deliver_final`（报 `ERR_EXECUTION_LOCKED`）；同键重放返回既有结果 + `duplicate: true`（**不重复投递也不叠加 `autoRelayHops`**）；冲突报 `ERR_DUPLICATE_REQUEST`，越界/超限报 `ERR_CROSS_SESSION_FORBIDDEN` / `ERR_AUTO_RELAY_LIMIT` |
| `ask_user_confirm` | **`false`** | `false` | `false` | **幂等键 `{sessionId, requestId}`**：生成 `CARD-02`（自动置灰同会话旧卡）；同键重放返回 `{ cardMessageId, duplicate: true }` 不重复发卡；冲突报 `ERR_DUPLICATE_REQUEST` / `ERR_SESSION_NOT_FOUND` |
| `suggest_memory` | **`false`** | `false` | `false` | **幂等键 `{sessionId, requestId}`**：生成 `CARD-03`（不直接落库记忆）；同键重放返回 `{ cardMessageId, duplicate: true }` 不重复发卡；冲突报 `ERR_DUPLICATE_REQUEST` / `ERR_SESSION_NOT_FOUND` |
| `ask_decision` | **`false`** | `false` | `false` | **幂等键 `{stageId, turnId, requestId}`**：校验 `stageId` 运行中；同键重放返回 `{ status: "suspended_for_user_input", interactionId, duplicate: true }`；若当前阶段已有其他未决交互报 `ERR_INTERACTION_ALREADY_PENDING`；已结案交互重放不同新请求或二次提交报 `ERR_INTERACTION_ALREADY_RESOLVED`；非运行中报 `ERR_STAGE_NOT_RUNNING` |
| `report_stage` | **`false`** | `false` | `false` | **幂等键 `{stageId, turnId}`**：写入 `TurnIntentBuffer` 并在进程退出后原子结算；支持 `outcome`、`verdict`、`findings`、`documentTitle`、`testCommand`、`testSuggestion` 与 `blocked`，交付 Markdown 落盘至 `<userData>/artifacts/req-<id>/`；同键重放返回 `duplicate: true` 或 `ERR_STAGE_ALREADY_REPORTED` |
| `read_stage_document` | **`true`** | `false` | `true` | 仅只读列出或分页读取**同一需求且更早阶段**（`stageIndex < currentStageIndex`）已落盘的交付文档，跨需求/同阶段或未来阶段越界读取报 `ERR_CROSS_SESSION_FORBIDDEN` |
| `request_write_access` | **`false`** | `false` | `false` | **幂等键 `{stageId, turnId, requestId}`**：Worker 遇外部缓存/工具目录写权限受限时向用户发起授权申请（`scope: 'stage' | 'project'`）；经 `TurnIntentBuffer` 暂存并于进程退出后转 `decision` 复用 `CARD-06` 审批 |
| `checkpoint_diagnosis` | **`false`** | `false` | `false` | **幂等键 `{stageId, turnId, requestId}`**：Worker 排查复杂问题定位根因后存档 `rootCause` / `targetFiles` / `fixPlan` 到 `diagnosis_json`，经 `TurnIntentBuffer` 暂存并于进程退出后由 `ShiftService` 开启干净会话直奔改码 |

*(注：全部 **10 个 MCP 工具** `openWorldHint: false`（2 个只读 + 8 个写工具）。**Bridge 幂等落盘与退出原子结算（P0-4 / P1-4 方案 M1）**：`LocalHttpMcpBridge` 借助 SQLite 第 14 张表 `mcp_idempotency_records`（全库共 16 张表，主键 `(scope_type, scope_id, tool_name, idempotency_key)`，存 `payload_sha256`、`response_json`、`expires_at`，启动清理 7 天过期记录）维护写工具幂等结果；对于全部 `readOnlyHint: false` 写工具，MCP Bridge **严禁在服务端对异常执行自动隐式重发**，仅同键同载荷重放命中账本返回 `response_json`（载荷不同报 `ERR_DUPLICATE_REQUEST`）。Worker 端 4 个终结类工具（`ask_decision`、`request_write_access`、`checkpoint_diagnosis`、`report_stage`）一律写入 `TurnIntentBuffer` 暂存，待子进程退出后由 `Scheduler` 原子落库并释放槽位。)*

### 4.1 Router 端 MCP 工具集（`/mcp/router/:sessionId`，5 个）

| 工具名 | 核心参数（Zod 校验，`src/shared/mcp.ts`） | 作用与约束 |
| :--- | :--- | :--- |
| `create_requirement` | `{ requestId, title, targetRoleId, prompt, summary, attachments?, templateId?, roleIds?, acceptanceCriteria? }` | 按 `{sessionId, requestId}` 幂等创建 1 个独立需求与持久化流水线（worktree 延迟至首个 `write` 阶段创建），按 `D60` 抽花名入队；返回 `#id` 与流水线摘要 |
| `send_to_requirement` | `{ requestId, requirementId, action: "followup" \| "handoff" \| "deliver_final" \| "block", targetRoleId?, message }` | 按 `{sessionId, requirementId, requestId}` 幂等防重，仅限当前 `sessionId` 且 `reusable=true` 的未结束需求（`completed`/`stopped` 禁 `followup`）；运行中禁强行 `handoff`/`deliver_final`（`ERR_EXECUTION_LOCKED`） |
| `ask_user_confirm` | `{ requestId, confirmType: "intent" \| "role_gap" \| "scope_split", summary, rationale?, plannedRequirements: Array<{ title, templateId, roleIds?, initialBrief, acceptanceCriteria?, targetRequirementId? }> }` | 按 `{sessionId, requestId}` 幂等生成结构化计划确认卡 `CARD-02`（1~5 个拟建需求 + 可勾选流水线阶段节点，支持「确认执行」与「带意见重规划」） |
| `suggest_memory` | `{ requestId, memoryType: "must_do" \| "must_not", ruleText }` | 按 `{sessionId, requestId}` 幂等生成决策记忆确认卡片 `CARD-03` 供用户微调并写入当前项目（`D27`） |
| `query_session_tasks` | `{}` | 仅返回当前 `sessionId` 内所有需求的一行状态、当前角色、`reusable` 标记与最近汇报摘要；看板已默认内联，同回合派单/发卡后禁止循环轮询 |

### 4.2 Worker 端 MCP 工具集（`/mcp/worker/:stageId`，5 个）

| 工具名 | 核心参数（Zod 校验，`src/shared/mcp.ts`） | 作用与约束 |
| :--- | :--- | :--- |
| `ask_decision` | `{ requestId, turnId, question, context, options: Array<{ label, description?, recommended?: boolean }> }` | 按 `{stageId, turnId, requestId}` 幂等防重；写入 `TurnIntentBuffer` 并返回 `suspended_for_user_input` 指示结束本轮，进程退出后原子转 `decision` 释槽并推 `CARD-05` |
| `report_stage` | `{ turnId, summary, outcome?, verdict?, findings?, filesTouched?, testsPassed?, testCommand?, testSuggestion?, blocked?, notes?, documentTitle? }` | 按 `{stageId, turnId}` 幂等防重；写入 `TurnIntentBuffer`，将 `documentTitle` + `notes` 落盘至 `<userData>/artifacts/req-<id>/`，进程退出后由 `PipelineEngine` 按 `outcome`/`verdict` 确定性流转 |
| `read_stage_document` | `{ stageId?, offset?, limit? }` | 只读查询当前需求前置阶段交付文档清单（省略 `stageId`）或按 `stageId` 分页读取完整 Markdown 正文（严格隔离同需求且更早阶段） |
| `request_write_access` | `{ requestId, turnId, paths: string[], reason, scope: "stage" \| "project" }` | 向开发者申请外部工具或构建缓存目录（经 `sandbox-roots.ts` 系统敏感路径黑名单校验）的阶段级或项目级写权限；写入 `TurnIntentBuffer`，进程退出后复用 `CARD-06` 审批 |
| `checkpoint_diagnosis` | `{ requestId, turnId, rootCause, targetFiles?, fixPlan }` | 存档复杂问题排查的根因与修改计划至 `diagnosis_json`，写入 `TurnIntentBuffer`，进程退出后由 `ShiftService` 开启干净新会话（`shift_resume`）直接实施修改 |

---

## 5. 双保险高危拦截与越界扫描（`D29` / `D33`）

### 5.1 托管 `CODEX_HOME` 与 `PreToolUse` Hook（P0-6 凭据零读取封口方案）
1. **构建托管目录（零内容读取、零文件复制、纯 OS 链接）**：
   - 应用启动或唤醒 Codex 前按用途准备隔离目录 `<userData>/codex-home-{router|worker|probe|auth-probe}/`（防止并发运行、模型探测与登录态探测互相清理软链），**严禁读取、解析、复制或打印用户 `~/.codex/config.toml` 与 `~/.codex/auth.json` 的任何内容**：
   - 仅使用文件系统元信息枚举 `~/.codex/` 条目（排除 `hooks.json`）：
     - **macOS / Linux**：为每个条目建立符号链接 `fs.symlinkSync(srcEntry, destEntry)`；
     - **Windows**：目录条目建立 NTFS Junction（`fs.symlinkSync(src, dest, 'junction')`，无需管理员提权），文件条目建立 NTFS 同卷硬链或目录级映射；**绝不执行文件内容拷贝同步**。
   - 若因权限不足、跨磁盘卷或目录不存在导致链接失败：直接返回错误码 **`ERR_CODEX_HOME_UNAVAILABLE`** 并引导用户在设置检查 Codex 安装与权限，**禁止任何降级复制文件或直读凭据路径**。
   - **隔离校验测试要求**：Phase 1 集成测试必须分别在 macOS / Windows 验证运行前后 `~/.codex/` 目录原文件 mtime/SHA-256 零变化，且运行日志、错误输出与备份文件中零凭据泄露。
   - 在 `<userData>/codex-home/hooks.json` 写入 BeeClaw 受控配置：
     ```json
     {
       "hooks": {
         "PreToolUse": [
           {
             "matcher": ".*",
             "hooks": [
               {
                 "type": "command",
                 "command": "\"<node-or-electron-helper>\" \"<appResources>/hook-guard.cjs\"",
                 "timeout": 1800
               }
             ]
           }
         ]
       }
     }
     ```
2. **Hook 安全令牌、断链与 `CARD-06` 挂起流（方案 H1：原地挂起保持槽位）**：
   - `BEECLAW_GUARDRAIL_TOKEN` 在每次 Main 进程启动时通过 `crypto.randomBytes(32).toString('hex')` 生成，仅存于内存并按需通过子进程环境传入；`GuardrailHookServer`（仅监听 `127.0.0.1:0`）校验请求头 `Authorization: Bearer <token>` 与 `executionId` 绑定关系，拒绝无权/过期调用。
   - `hook-guard.cjs` 读取 Codex `stdin` JSON（含 `tool_name`、`tool_input`、`cwd`，以及环境中的 `BEECLAW_STAGE_ID`、`BEECLAW_EXECUTION_ID`、`BEECLAW_GUARDRAIL_URL`、`BEECLAW_GUARDRAIL_TOKEN`），向 `POST /guardrail/pre-tool-use` 发起请求；若请求遇 `ECONNREFUSED`/套接字提前断开则报 **`ERR_HOOK_DISCONNECTED`**，触发递归清树并转 `blocked`。
   - 向 Main 进程的 `GuardrailHookServer` 发送 `POST /guardrail/pre-tool-use`。
   - `GuardrailHookServer` 根据当前项目有效 `guardrails` 清单校验：
     - **未命中**：毫秒级返回 `{ "hookSpecificOutput": { "hookEventName": "PreToolUse", "permissionDecision": "allow" } }`。
     - **命中高危规则**（如改锁文件、安装依赖、写 worktree 外部路径、只读角色写命令，或在开启沙箱联网时的 `git push`/`curl`）：
       1. 在 Main 挂起该 HTTP 响应 Promise（最长 **30 分钟 / `1800s`**），置 `status = 'decision'`、`pending_interaction_type = 'guardrail'`，**保持 `active_execution_id` 锁定与并发槽位占用（禁止并发重试/入队）**，推送 `CARD-06` 与系统通知；
       2. 用户点 **`[允许本次执行]`** → Hook 原地返回 `permissionDecision: "allow"`，需求恢复 `running` 原地直接执行该命令；
       3. 用户点 **`[拒绝并告知 Worker]`** → 返回 `permissionDecision: "deny"` + `permissionDecisionReason: <用户填写的原因/替代方案>`，Codex 收到拦截提示并调整实现；
       4. 用户点 **`[停止任务]`** / 触发「全局暂停」/ 切换项目 / `before-quit` → 立即给挂起 Hook 返回 `deny` 并执行递归后代进程树清理（彻底清除内存驻留进程与槽位）；
       5. **挂起超时（30 分钟）或 Hook 断链** → 自动返回 `deny`、递归强杀该执行实例进程树、释放槽位并转 `blocked`。
       6. **应用非正常退出 / 重启恢复**：启动扫描遇到残留 `status = 'decision' AND pending_interaction_type = 'guardrail'` 时，因旧挂起进程已随重启消失，统一转为 `interrupted`（进入重启恢复横幅）。

### 5.2 Worker 统一沙箱、网络权限与外部可写目录授权（`sandbox-roots.ts`）
- **Worker 全员 `--sandbox workspace-write` 分层隔离**：
  - **可写角色（`write`）**：`--cd <worktreePath>`，允许写 worktree 及已授权的额外 `writableRoots`；
  - **只读角色（`read-only`）**：`--cd <userData>/stage-scratch/req-<id>/<stageId>`，**`writable_roots` 绝不包含 `project.rootPath` 与 `worktreePath`**，并在 `GuardrailHookServer` 层强拦截任何指向仓库根目录或 worktree 的写命令与重定向（同时放行 `.beeclaw-inputs/` 只读读取，并在 `TurnIntentBuffer.hasTerminalIntent` 为真时阻断交卷后多余写操作）。该设计使只读角色在保持仓库绝对只读的前提下，仍能使用独立临时目录并随项目 `allow_worker_network` 进行受控联网（例如调用飞书 CLI 拉取需求文档）。
- **网络默认开关**：项目默认开启「允许 Worker 沙箱联网（`allow_worker_network = 1`）」，用户可在项目设置随时关闭（置 `0`，由 OS 沙箱物理断网且 Hook `allow` 无法突破离线沙箱）；开启联网且启用对应护栏时，`PreToolUse` Hook 对命中联网规则的命令弹出 `CARD-06` 审批放行。
- **外部可写目录白名单（`SANDBOX_WRITABLE_PRESETS` + `request_write_access`）**：
  - 项目支持勾选 4 套内置预设（`preset:lark-cli` 飞书 CLI、`preset:gradle` Gradle/Maven、`preset:xcode` Xcode/SwiftPM、`preset:node` Node/前端缓存）或配置自定义路径（存入 `projects.writable_roots_json`）；
  - `validateWritableRootPath` 严格拒绝系统与凭据敏感目录（如 `~/.ssh`、`~/.aws`、`~/.gnupg`、`~/.kube`、`~/.codex`、`~/.config`、`~/.beeclaw`、`Library/Keychains`、`/System`、`/etc`、Windows 系统目录及应用 `userDataDir`）；
  - 运行期若 Worker 遇未授权外部目录写失败，可调用 MCP 工具 `request_write_access` 复用 `CARD-06` 向开发者申请阶段级（`requirement_stages.granted_writable_roots_json`）或项目级（`projects.writable_roots_json`）授权。

### 5.3 轮次结束二次越界扫描（`D33`）
作为 Hook 的第二道兜底防线，每轮 Worker 结束后，`PostTurnDiffScanner`：
1. 扫描本轮所有 `command_execution` 命令行文本；
2. 扫描 `git status --porcelain` 与 `git diff --name-only <baseCommitSha>` 变更文件路径；
3. 对照当前项目生效的 `guardrails` 规则匹配；命中则写入 `requirements.diff_violations_json`，并在验收抽屉 Diff 页签顶部渲染红色 `CARD-09` 提醒条，支持一键定位。

### 5.4 MCP、Hook 与异常恢复核心时序图

```mermaid
sequenceDiagram
    participant Sch as Scheduler & CodexRunner
    participant CLI as Codex CLI (Worktree)
    participant MCP as LocalHttpMcpBridge
    participant Hook as GuardrailHookServer
    participant UI as Renderer (CARD-05 / CARD-06)

    Note over Sch,CLI: 场景 1：ask_decision (结束本轮释放槽位)
    CLI->>MCP: tools/call ask_decision(question, options)
    MCP-->>CLI: suspended_for_user_input (指示结束本轮)
    CLI-->>Sch: turn 退出 (释放槽位, 0 存活进程)
    Sch->>UI: 推送 CARD-05 (status=decision)
    UI->>Sch: 用户选择选项 -> 插队首 resumeThread(threadId)

    Note over Sch,CLI: 场景 2：PreToolUse Hook 方案 H1 (原地挂起保留槽位)
    CLI->>Hook: POST /pre-tool-use (npm install dayjs)
    Hook->>UI: 挂起 HTTP 并推送 CARD-06 (active_execution_id 锁定槽位)
    alt 用户点 [允许本次执行]
        UI->>Hook: card:resolve-guardrail (allow)
        Hook-->>CLI: permissionDecision = "allow" (原地立即执行)
    else 用户点 [拒绝并告知 Worker]
        UI->>Hook: card:resolve-guardrail (deny + reason)
        Hook-->>CLI: permissionDecision = "deny" + reason
    else 用户点 [停止] / 全局暂停 / 30min 超时
        UI->>Hook: stop / pause / timeout
        Hook-->>CLI: permissionDecision = "deny"
        Hook->>Sch: 递归终止 CLI 与全部孙进程树并释放槽位
    end

    Note over Sch,CLI: 场景 3：CLI 异常退出 / 应用重启恢复
    CLI-->>Sch: 非 0 退出 (auto_retry_count = 0)
    Sch->>CLI: 自动 resumeThread(threadId) 1 次
    CLI-->>Sch: 再次非 0 -> 转 failed (释放槽位)
```

---

## 6. `MockAdapter` 确定性测试矩阵（Phase 0 端到端链路底座）

`MockAdapter` 实现完全相同的 `AgentAdapter` 接口（其中 `listModels()` 返回 `mock-router`、`mock-worker` 与无推理强度选项的 `mock-fast` 供 UI 联调与回归测试），通过内置 6 套确定性剧本驱动 Phase 0 全链路集成与 UI E2E 测试：

| 测试剧本 ID | 模拟行为 | 预期状态迁移 | 预期 DB / IPC / UI 验收结果 |
| :--- | :--- | :--- | :--- |
| **`happy_relay`** | Router 拆出 1 个需求 → 开发改文件 `report_stage` → 自动转测试 → 交付验收 | `queued -> running(开发) -> queued(测试) -> review(final) -> completed` | 阶段表 2 条 `done`，`auto_relay_hops = 1`，花名防重不撞车，Diff 视图可查改动并本地 commit |
| **`router_confirm`** | Router 拿不准触发 `ask_user_confirm` 弹 `CARD-02`；并发第二条消息后旧卡失效 | 对话消息卡 `CARD-02` 状态迁移 `pending -> confirmed / revised / stale` | `CARD-02` 支持勾选阶段步骤、内嵌自定义输入、`[确认执行]` 与 `[带意见重规划]`；输入新消息自动置灰旧卡 |
| **`worker_decision`** | Worker 调 `ask_decision` 后退出 → 用户选带「记住」的选项 → 插队首 `resume` | `running -> decision(decision) -> queued(priorityTier=0) -> running` | 过程中 0 存活进程且槽位释放；勾选记住后写入 `memories` 并在下一单生效 |
| **`guardrail_block_h1`** | 模拟命中 `PreToolUse` (`CARD-06`)，分别测试允许、拒绝改写方案、暂停/停止强杀 | `running -> decision(guardrail) -> running \| stopped \| paused` | 挂起期 `active_execution_id` 锁槽位；点停止立即清树解锁并释放槽位 |
| **`commit_hook_fail`** | 最终验收触发 `pre-commit` 失败，测试直达返工与 `--no-verify` | `review(final) -> (commit failed) -> direct_rework -> queued(开发)` | 弹窗展示完整 `stderr`；点 `[交给 Worker 自动修复]` 写入主对话系统条并插队首 |
| **`stuck_and_crash_resume`** | 模拟静默超时（`blocked`）、非 0 崩溃 2 次（`failed`）与重启扫描（`interrupted`） | `running -> blocked/failed/interrupted -> queued(插队首)` | 超时清树释放槽位；崩溃第 1 次自动 resume，第 2 次转 `failed`；重启展示 `CARD-08` |
