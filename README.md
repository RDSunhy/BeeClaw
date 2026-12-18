# BeeClaw

**纯本地运行的桌面端多 Agent 并行研发编排应用（macOS / Windows）**

> **发布状态（Public Beta）**：当前版本（`v0.1.0`）处于公开测试阶段，核心编排与界面链路已可日常使用，但仍处于持续打磨期，请勿将其视为已完成正式签名公证的稳定生产发行版。

BeeClaw 让个人开发者通过一个主对话窗口指挥多个不同角色的 CLI Agent（当前支持本机 Codex 订阅与开发测试用 `MockAdapter`，架构预留 `AgentAdapter` 扩展位），按需在当前工作区直改或独立 Git worktree 并行推进需求，仅在需要人工决策、高危审批或验收时打扰你。

---

## 核心特性

- **Chat-First 主对话流指挥台**：
  - 无状态分诊 Router（`--ephemeral --sandbox read-only`）+ 确定性 `PipelineEngine`（内置 `solo_dev` / `quick_dev` / `standard_dev` / `ui_dev` / `analysis_only` + `custom`）；
  - 派单前流程确认硬拦截（`always` / `smart` / `auto`）与 `CARD-02` 4 档 1 秒快切；
  - 决策提问、高危拦截、交付摘要、交接启动、受阻纠偏统一以结构化卡片进入主对话流（不经 Router LLM），并与一体化右侧任务工作台及进度拓扑图实时联动。
- **弹性工作区与安全本地提交**：
  - 默认单需求 `direct` 主工作区直改（含并发互斥保护与「仅标记完成」出口），多需求并行自动分流至独立 Git worktree；
  - 严禁自动 `git push` / `merge` / `rebase` / `pull` / `reset --hard`，验收仅执行本地 `git commit`（支持 `--amend` 合并未推送本地提交与 `pre-commit` 失败三出口闭环）。
- **大屏审阅与现代桌面体验**：
  - 角色级 `结构化 Markdown`（左侧 TOC + Mermaid + Shiki）与沙箱 `HTML` 交付文档、`DocumentViewerModal` 与 `DiffViewerModal`；
  - 内置 6 套双主题配色（默认极光雾蓝 `cobalt`）、`80%–150%` 连续字体缩放 Seekbar、2 列角色名片墙与 3-Tab `RoleEditorModal`。
- **双保险安全护栏与可靠性**：
  - 托管 `CODEX_HOME`（纯 OS 链接隔离，绝不读取/复制 `~/.codex` 凭据）+ `PreToolUse` H1 原地高危命令硬拦截 + 轮末 Diff 越界扫描 + 递归后代进程树清理 + 三通道脱敏日志。

---

## 运行环境

- **操作系统**：macOS `13.0+`（arm64 / x64）或 Windows `10 (1903+) / 11`（x64）
- **Node.js & 包管理器**：Node.js `>= 22`（推荐 `24.x LTS`）+ `npm`（统一使用 `npm` 与 `package-lock.json`）
- **Git**：已安装并可在 `PATH` 中调用
- **Agent 引擎**：本机已完成 Codex 订阅登录（`codex login`）；本地开发与自动化测试可直接切换内置 `MockAdapter`

---

## 快速开始与常用命令

```bash
# 安装依赖
npm install

# 启动本地开发调试（自动对齐 better-sqlite3 原生 ABI）
npm run dev

# 清理本地开发数据（可选加 dev:reset 清理后立即启动）
npm run reset
npm run dev:reset

# 类型检查、代码规范检查与测试
npm run typecheck
npm run lint
npm test
npm run test:e2e

# 生产构建与安装包打包
npm run build
npm run dist:mac
npm run dist:win
npm run dist:all
```

> 如需配合本地 MCP 工具开发，可复制 `.agents/mcp_config.example.json` 为 `.agents/mcp_config.json` 并按本机环境配置（`.agents/mcp_config.json` 已加入 `.gitignore`，请勿提交）。

---

## 隐私与数据流说明

- **本地数据存储**：会话、需求、决策记忆与运行日志全部保存在本机应用数据目录（SQLite + 脱敏日志），BeeClaw 无云端后端，不上传任何代码或遥测数据。
- **凭据与隔离**：BeeClaw 从不读取、复制或打印 `~/.codex/auth.json` 与 `~/.codex/config.toml`；导出的 `.beeclaw-backup.json` 仅包含全局配置且自动脱敏，不含明文 API Key/Token。
- **网络访问边界**：
  - Router 固定以只读无网络模式调用本机 Codex CLI；
  - 可写 Worker 默认允许按项目配置访问网络以完成依赖查询/构建（可在项目设置中关闭）；
  - 应用内检查更新会请求 GitHub Releases API（`https://github.com/RDSunhy/BeeClaw`）。

---

## 已知限制

- **依赖本机环境**：必须安装 `git`；真实执行需本机完成 Codex CLI 登录并具备有效订阅额度。
- **安装包签名状态**：当前构建产物为**未签名 / macOS 临时 ad-hoc 签名测试版本**（macOS `hardenedRuntime: false`、`gatekeeperAssess: false`，Windows 未签名），首次打开可能需要通过系统安全提示放行；正式签名与公证将通过 CI Secrets 在后续稳定版接入。
- **依赖锁文件源说明**：当前 `package-lock.json` 仍包含国内 npm 镜像源解析记录，如在海外或严格合规环境构建，建议在官方 registry 下执行 `npm install --package-lock-only` 刷新锁文件。
- **本地 Git 边界**：当前版本不自动执行 `git push`、创建 PR 或自动合并分支，最终代码合并与推送完全由开发者自主掌控。

---

## 目录结构

```text
BeeClaw/
├── src/
│   ├── shared/        # 纯类型、Zod Schema、IPC/MCP 契约与内置常量（零 Node/Electron/DOM 依赖）
│   ├── main/          # Electron 主进程：RouterLoop、PipelineEngine、Scheduler、SQLite(16 表)、Codex/MCP/Hook、Git、日志与更新
│   ├── preload/       # contextBridge 最小类型化 window.beeclaw 桥接
│   └── renderer/      # React 19 + Zustand + Tailwind v4 三层组件与业务视图
├── resources/         # PreToolUse Hook 转发脚本（hook-guard.cjs）
├── scripts/           # 原生 ABI 自动对齐、数据重置与多平台打包脚本
├── tests/             # Vitest 单元/集成测试与 Playwright Electron E2E 测试
└── docs/              # 产品总览、核心决策基线与技术设计文档
```

---

## 文档导航

- **仓库开发规范与工程红线**：[AGENTS.md](./AGENTS.md)
- **产品与功能总览**：[docs/OVERVIEW.md](./docs/OVERVIEW.md)
- **核心产品与架构决策基线（`D1–D79`）**：[docs/DECISIONS.md](./docs/DECISIONS.md)
- **技术架构与设计文档**：[docs/design/00-系统架构与工程规范.md](./docs/design/00-系统架构与工程规范.md)（含 `01`~`06`）
- **贡献指南 / 安全策略 / 变更日志**：[CONTRIBUTING.md](./CONTRIBUTING.md) · [SECURITY.md](./SECURITY.md) · [CHANGELOG.md](./CHANGELOG.md)

## License

Licensed under the [Apache License, Version 2.0](./LICENSE).
