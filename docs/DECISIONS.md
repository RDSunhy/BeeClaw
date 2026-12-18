# BeeClaw 核心产品与架构决策基线（DECISIONS）

> 本文档锁定 BeeClaw 已敲定的产品边界与工程约束（保留原始 `D` 编号以便对照源码注释与设计文档），取代早期历史交接文档。**改动代码前严禁擅自推翻以下共识。**

---

## 一、定位、技术栈与范围边界

- **`D1 / D4 / D5 / D9`（纯本地单人桌面工具）**：聚焦个人开发者本地 Git 仓库 + 应用内对话；纯本地桌面端，不做云端 Hub、存算分离、多人协作或外部 IM。
- **`D8 / D25 / D35`（技术栈与平台）**：Electron + TypeScript (`strict: true`) + React 19 + Zustand + Tailwind CSS v4 + `better-sqlite3`（手写参数化 SQL，禁引入重型 ORM）+ Zod；支持 macOS 与 Windows。
- **`D12 / D13 / D58`（硬隔离）**：同一时间聚焦一个项目，项目间对话、需求、记忆完全隔离；切走项目先暂停活跃任务并强提醒；禁止 Router 跨会话查询或引用其他会话任务。
- **`D28 / D64`（项目接入）**：复用仓库原生 `AGENTS.md` / `GEMINI.md`，应用内只维护给 Router 看的项目说明；登记项目一律走原生目录选择器，基准分支自动实时跟随仓库 `HEAD`。
- **`D72`（引擎与编排边界）**：当前 Router 与 Worker 均仅支持 Codex 订阅 + 开发期 `MockAdapter`（预留 `AgentAdapter` 扩展位）；不做拖拽式 DAG 编辑器，由确定性 `PipelineEngine` 驱动。

---

## 二、Router、角色体系与确定性流水线

- **`D6`（无状态分诊 Router）**：`--sandbox read-only --ephemeral`、默认低推理强度、90s 硬超时、自动屏蔽外部用户 MCP；取消消息发送队列，单轮可随时点击停止；仅负责入口分诊、规划与立项，不猜阶段接力。
- **`D44 / D55 / D60`（角色体系与花名池）**：全局角色库内置 5 个可删改角色，含读写权限（`write` / `read-only`）、花名池（活跃不重名，展示统一为「角色在前、花名在后」如 `开发 · 阿码`）、流转模式与模型/推理强度；修改配置下一次对话生效，已有任务沿用快照。
- **`D45 / D46 / D69 / D79`（确定性流水线与轻量快切）**：内置 `solo_dev` / `quick_dev` / `standard_dev` / `ui_dev` / `analysis_only` / `custom`；Router 默认就轻不就重，`CARD-02` 提供 4 档 1 秒快切；节点门禁支持 `auto` / `user_approve` / `verdict_gate`（审查自动打回默认最多 3 轮，单需求最大自动接力默认 6 次防死循环）。
- **`D73`（派单前流程确认硬拦截）**：全局策略 `dispatchConfirmMode`（默认 `always`）+ 输入框快捷开关；`always` 下主进程**硬性拦截** Router 直接建单，强制转为待确认 `CARD-02`。
- **`D75`（角色交付文档格式）**：角色支持 `structured_markdown`（默认）或 `html` 原生 HTML；点击任意交付/交接文档在居中大号 `DocumentViewerModal` 渲染（Markdown 含 TOC 与 Mermaid，HTML 走沙箱 `iframe`），均支持导出。

---

## 三、工作区、Git 安全红线与验收提交

- **`D76`（弹性工作区模式）**：项目默认 `direct`（当前工作区直改，不建 worktree），可切 `worktree`（延迟到首个可写阶段按需创建，纯调研不建）；同项目同时最多 1 个活跃可写需求占用 `direct`，并行第 2 个自动分流至 `worktree`。
- **`D47 / D68 / D77`（Git 白名单与提交解耦）**：
  - **绝对禁止**产品运行期执行 `git push`、`git merge`、`git rebase`、`git pull`、`git reset --hard` 或 `--force`；所有 Git 命令收口在 `GitService` 并用 `execFile("git", args)`。
  - 阶段验收与返工期零提交；仅 `direct` 模式最终验收允许「仅标记完成（暂不提交）」；`worktree` 有改动须执行本地 `git commit`；本需求已有未推送本地提交时可白名单放行 `git commit --amend` 合并提交；`pre-commit` 失败完整闭环三出口（Worker 修复 / `--no-verify` / 编辑器打开）。
- **`D26 / D34 / D57`（Worktree 管理）**：默认位于仓库同级 `../<repo>.sa-worktrees/<branch>`；提供项目级管理面板查看占用并安全清理已结束 worktree，不自动删除。

---

## 四、Codex 集成、护栏安全与可靠性

- **`D52`（Codex 隔离与 Local HTTP MCP）**：绑定 `@openai/codex@0.172.0`（自定义路径需 `>= 0.172.0`）；严禁读取/复制/改写用户 `~/.codex/config.toml` 或 `auth.json`，托管 `CODEX_HOME` 仅用 OS 级链接隔离；拉起子进程强制剥离 `OPENAI_API_KEY` / `CODEX_API_KEY`；Local HTTP MCP 必配 `default_tools_approval_mode="approve"`；禁止透传自由 CLI 参数覆盖安全参数。
- **`D29 / D33`（双层护栏）**：`PreToolUse` Hook 原地硬拦截（H1 留槽挂起）+ 事后 Diff 越界扫描标红，不自动回滚。
- **`D11 / D14 / D30 / D31 / D32 / D67`（并发与容错）**：全局 + 角色双并发上限，FIFO 排队支持置顶；中止/暂停采用**递归后代进程树清理**（`before-quit` 兜底）；卡死超时自动终止并转受阻；重启后原运行中任务标「已中断」供手动恢复；支持一键暂停/恢复全部活跃任务。
- **`D53 / D54 / D62 / D63 / D71`（可观测性与运维）**：可插拔 `UsageReader` 用量展示；关闭窗口默认最小化到托盘；全局配置单文件备份 `.beeclaw-backup.json` 严禁含明文密钥；三通道脱敏运行日志（`app` / `router` / `workers`）；GitHub Releases 应用内更新。

---

## 五、UI 规范与 Chat-First 交互边界

- **`D15 / D17 / D65 / D74`（Chat-First 与受控直达）**：所有阻断与流转卡片由主进程直发主对话流（不经 Router LLM），与右侧工作台双端同步、推进刷新旧卡状态；禁止与 Worker 自由多轮直聊，仅待验收/受阻/失败支持单次就地表单直达（含最终验收只读角色防误发保护）。
- **`D48 / D49 / D78`（主题、配色、缩放与排版）**：内置 6 套双主题配色（默认 `cobalt` 极光雾蓝），严禁在 TSX/CSS 中写死 Hex 或非 1px 边框的 `px`；字体缩放支持 `80%–150%` 连续滑块（`⌘+`/`⌘-`/`⌘0`）；按钮/徽标/Select 一律 `whitespace-nowrap shrink-0`，Flex 文本容器配 `min-w-0`。
- **`D50 / D59 / D61 / D66 / D70`（交互细节）**：零引导直进主界面并保留顶栏未配置门禁；仅 `CARD-02/03/05/06` 常驻卡片内输入框，`CARD-11/13` 按需展开单次表单；支持默认外部编辑器与终端直达。
