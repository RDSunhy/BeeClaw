# BeeClaw 仓库开发规范（AGENTS.md）

> 本文件是 BeeClaw 仓库的最高优先级工程规范，**优先于全局默认规则**；通用 TypeScript / React 编码风格继承自 `~/.ai/standards/coding-standards.md`、`~/.ai/standards/lang/typescript.md` 与 `~/.ai/standards/project/react.md`（不在此重复，直接遵守）。

---

## 1. 项目定位与文档路由（Source of Truth）

BeeClaw 是纯本地桌面端多 Agent 编排应用（Electron，Windows / macOS）。v1 **Router 与 Worker 均仅支持 Codex 订阅 + 开发测试用 `MockAdapter`**，通过无状态分诊 Router、确定性流水线引擎（`PipelineEngine`）与按需延迟创建的独立 git worktree 并行派活调度。

**改动代码前必须先按需读取对应设计文档，严禁拍脑袋篡改既定边界（`D1–D79`）：**

| 需要开发 / 修改的模块 | 必读文档 |
| :--- | :--- |
| 产品定位、核心概念、当前能力与卡片清单 | `docs/OVERVIEW.md` |
| 全局核心决策与架构红线边界 | `docs/DECISIONS.md`（`D1–D79` 锁定结论） |
| 总体架构、目录边界与技术栈 | `docs/design/00-系统架构与工程规范.md` |
| 状态机、并发调度、流水线引擎、增量信箱、换班、花名与直达 | `docs/design/01-状态机与调度引擎.md` |
| SQLite 16 表 DDL、Repository、迁移与备份恢复 | `docs/design/02-存储模型与数据备份.md` |
| `AgentAdapter`、Codex 进程树、MCP 与 Hook | `docs/design/03-Codex集成与MCP护栏协议.md` |
| Git Worktree、Diff、本地提交与外部工具 | `docs/design/04-Git工作区与提交闭环.md` |
| 类型化 IPC、三通道日志、托盘与发布路线 | `docs/design/05-IPC契约与可观测性及发布.md` |
| Tailwind Token、Zustand 与三层基础组件 | `docs/design/06-前端架构与基础组件规范.md` |

---

## 2. 技术栈与标准命令

- **锁死技术栈**：`npm` + `electron-vite` + `electron-builder` + React 19 + TypeScript（`strict: true`）+ Zustand + Tailwind CSS v4 + `tokens.css`（22 语义变量）+ Radix UI + `lucide-react` + `better-sqlite3`（手写参数化 SQL，禁引入重型 ORM）+ `zod` + `react-markdown` / `remark-gfm` / `shiki` + `@git-diff-view/react` + Vitest + Playwright。
- **包管理器铁律**：统一使用 `npm` 与 `package-lock.json`，禁止混用 `pnpm` / `yarn`。
- **标准命令**（`predev` / `prebuild` / `pretest` / `pretest:e2e` 通过 `scripts/ensure-native-abi.mjs` 自动维护 `better-sqlite3` 在 Electron 与 Node 间的原生 ABI 切换）：
  - `npm run dev`：启动 `electron-vite` 本地调试
  - `npm run reset` / `npm run dev:reset`：清理本地开发数据（并可选立即重启调试）
  - `npm run typecheck`：运行 `tsc --noEmit` 全量类型检查（覆盖 Node 与 Web 双工程）
  - `npm run lint`：ESLint + React Hooks 与越层导入检查
  - `npm test`：Vitest 单元测试与集成测试
  - `npm run test:e2e`：Playwright Electron 端到端冒烟测试
  - `npm run build`：生产构建验证
  - `npm run dist:mac` / `npm run dist:win` / `npm run dist:all`：按平台构建安装包产物

---

## 3. 目录分层与跨进程边界

- `src/shared/`：纯类型、枚举、`zod` Schema、IPC 通道契约。**禁止导入任何 Electron、Node（`fs`/`path`/`child_process`）或 DOM API**。
- `src/main/`：核心业务编排、SQLite、`CodexProcessRunner`、Local HTTP MCP、Hook Server、Git、日志与更新。**禁止导入 React / DOM**；所有 SQL 仅限 `src/main/db/repositories/` 使用参数化绑定与 `withTransaction`，禁止业务层拼接 SQL。
- `src/preload/`：仅通过 `contextBridge` 暴露最小类型化 `window.beeclaw` API（`contextIsolation: true`、`nodeIntegration: false`、`sandbox: true`）。
- `src/renderer/`：纯沙箱 UI 与 Zustand 状态，禁止任何 Node / `fs` / `child_process` 导入；组件严格按 `ui/`（Layer 1 原子原语）→ `common/`（Layer 2 复合内容）→ `cards/` & `features/`（Layer 3 卡片与业务视图）三层封装。

---

## 4. 七条不可违背的工程红线

1. **Git 操作白名单红线（`D47`/`D68`/`D76`/`D77`）**：产品运行期代码中严禁出现任何 `git push`、`git merge`、`git rebase`、`git pull`、`git reset --hard` 或 `--force` 推送路径；所有 Git 命令统一收口在 `GitService` 并使用 `execFile("git", args)` 防注入；验收提交仅能在需求工作区（`worktree` 模式为需求 worktree，`direct` 模式为项目主工作区）执行本地 `git commit`（v1.1 `D77`：阶段验收与返工期零提交；`direct` 模式最终验收允许「仅标记完成」不提交；本需求已有未推送本地提交时可精确白名单放行 `git commit --amend`，其余 `push`/`merge`/`rebase`/`pull`/`reset --hard` 仍绝对禁止） 并完整闭环 `pre-commit` 失败三出口（动态选择可写角色直达 Worker 修复 / `--no-verify` / 外部编辑器打开），纯只读调研或无代码改动需求走 `req:archive-final` 直接归档。
2. **Codex 配置隔离与安全边界（`D52`/`D72`）**：生产运行时仅依赖 `@openai/codex@0.172.0` 原生二进制（自定义路径需校验 `>= 0.172.0`）。严禁读取、解析、复制、改写或打印用户 `~/.codex/config.toml` 或 `~/.codex/auth.json` 内容；托管 `codex-home` 仅通过 OS 级链接（macOS 软链 / Windows Junction 与硬链）映射非 `hooks.json` 条目，链接失败返回 `ERR_CODEX_HOME_UNAVAILABLE` 且禁降级复制或直读。拉起 Codex 子进程强制删除环境变量 `OPENAI_API_KEY` 与 `CODEX_API_KEY`；Router 固定采用 `--sandbox read-only` + `--ephemeral` 并自动屏蔽外部用户 MCP，Worker 全员采用 `--sandbox workspace-write`（可写角色 `--cd <worktree>`，只读角色 `--cd <stageScratchDir>` 且排除仓库可写根 + Hook 仓库写保护，支持项目/阶段级受控 `writableRoots`）；全部安全参数由 Main 强制生成，Local HTTP MCP 必配 `default_tools_approval_mode="approve"`，严禁透传自由附加 CLI 参数覆盖安全参数。
3. **递归后代进程树清理（P0 探针结论）**：暂停、停止或超时中止 Worker 时禁止仅调用 `child.kill()` 或 `-pgid`。必须先扫描收集 `codex` 主进程的全部后代孙进程（macOS/Linux 递归 `PPID` + 任务环境标签兜底，Windows `taskkill /T /F`）自底向上先 `SIGTERM` 再 `SIGKILL`，并在 Electron `before-quit` 事件兜底清扫。
4. **三通道日志脱敏与零明文密钥（`REL-06`/`D62`/`D71`）**：所有运行日志走统一 `AppLogger` 输出到平台日志目录（`app-*`、`router-*`、`workers/req-<id>-<role>.log`），写入前强制经过脱敏过滤器，严禁打印 `sk-*`、Bearer Token 或完整 `process.env`；`.beeclaw-backup.json` 导出/快照禁含明文密钥。
5. **跨项目 / 跨会话硬隔离与直达约束（`D12`/`D58`/`D65`）**：所有数据库查询、记忆注入、`query_session_tasks` 与 Router 上下文组装必须强制带 `projectId` / `sessionId` 条件。严禁做与 Worker 自由多轮直聊，详情抽屉仅限在「待验收 / 受阻 / 失败」通过 `sendDirectToRequirement` 提交单次直达表单（含只读角色防误发保护、主对话系统记录条与 Router 上下文旁路同步）。
6. **UI Token、花名顺序与卡片规范（`D48`/`D49`/`D60`/`D61`/`D74`/`D78`）**：严禁在 TSX/CSS 中写死 Hex 颜色或字号/间距 `px`（仅 1px 边框例外），全部引用 `tokens.css` 的 22 个语义变量与 `rem`；所有角色标签必须复用 `<RoleBadge />`（角色在前、花名在后，如 `开发 · 阿码`）；仅 `CARD-02`/`03`/`05`/`06` 允许卡片内嵌常驻输入框，`CARD-11`/`CARD-13` 仅在点「要求返工」/「补充提示并重试」时就地展开单次输入框，其余卡片严禁塞输入框；按钮/徽标/Select 触发器一律 `whitespace-nowrap shrink-0`、Flex 文本容器配 `min-w-0`，防止竖排折行。
7. **仓库 Git 提交纪律**：未经用户明确允许，编码 Agent 不得擅自对 BeeClaw 仓库执行 `git commit` 或 `git push`；如获准提交，提交信息默认使用中文。

---

## 5. 日常开发约定

- **文件命名**：非组件 TS 模块使用 `kebab-case.ts`（如 `worktree-manager.ts`）；React 组件使用 `PascalCase.tsx`（如 `RoleBadge.tsx`）。
- **数据库迁移**：`0001_init.sql` 已合并收敛为 16 张表的 v1 生产基线；后续表结构变更必须在 `src/main/db/migrations/` 追加新递增 `.sql` 文件（如 `0002_xxx.sql`），严禁修改已落库的旧迁移文件。
- **IPC 同步更新**：新增或变更任一 IPC 能力时，必须同步更新 `src/shared/ipc-channels.ts`、`src/shared/ipc.ts`（含 `zod` 校验 Schema）、`src/preload/index.ts` 与 `src/main/ipc/` 处理器。
- **测试策略**：编排状态机、`PipelineEngine`、`StageOutboxService`、`ShiftService`、`TurnIntentBuffer`、并发队列、花名防重、直达服务、`MockAdapter` 与 SQLite Repository 优先用 Vitest 覆写测试；核心逻辑改动后需补充/更新对应断言。

---

## 6. v1 范围护栏（严禁范围蔓延）

严格按 `docs/design/05-IPC契约与可观测性及发布.md` 的 **Phase 0 → Phase 3** 推进。以下能力在 v1 **明确不做**，开发时不得自行加戏引入：
- OpenAI 兼容 API（Router 与 Worker 均暂不支持）、Gemini CLI / Claude Code 接入（仅保留 `AgentAdapter` 扩展位）；
- 独立拖拽式图形化 DAG 工作流编排器（v1 靠 `D9` 全局提示词 + `D28` 项目说明 + 内置 4 套标准流水线模板 `quick_dev` / `standard_dev` / `ui_dev` / `analysis_only` + `custom` 与 `PipelineEngine` 结构化 `verdict` 确定性驱动）；
- 仓库 `git push` / PR / 合并分支自动化、云端 Hub / 多人协作 / 外部 IM 渠道。

---

## 7. 改动前后自检清单

- **改前核对**：确认对应 `D1–D78` 决策与 `docs/design/` 契约，不破坏跨进程/项目/会话隔离边界。
- **改后必验**：每次完成代码修改后，运行 `npm run typecheck && npm run lint && npm test`（对应范围）；确认无遗留 `console.log`、临时文件、越层导入及未授权的仓库 Git 提交。
