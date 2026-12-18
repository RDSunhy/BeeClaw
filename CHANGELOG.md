# Changelog

All notable changes to BeeClaw will be documented in this file.

## [0.1.0] - 2026-12-19 (Public Beta)

### Added
- **Chat-First 多 Agent 编排工作台**：无状态分诊 Router + 确定性 `PipelineEngine`（支持 `solo_dev` / `quick_dev` / `standard_dev` / `ui_dev` / `analysis_only` / `custom` 与 `CARD-02` 4 档 1 秒快切）。
- **派单前流程确认硬拦截**：支持 `always` / `smart` / `auto` 三档策略与输入框快捷开关。
- **弹性工作区与安全本地提交**：支持默认单需求 `direct` 主工作区直改（含互斥保护与「仅标记完成」出口）与按需并行 `worktree` 隔离；支持 `git commit --amend` 合并未推送本地提交与 `pre-commit` 失败三出口闭环。
- **全链路透明交付与大屏审阅**：主对话流统一承载 `CARD-01~CARD-13`，支持角色级 `结构化 Markdown`（TOC + Mermaid + Shiki）与沙箱 `HTML` 交付文档、`DocumentViewerModal` 与 `DiffViewerModal`。
- **现代桌面 UI 体系**：内置 6 套双主题配色（默认极光雾蓝 `cobalt`）、`80%–150%` 连续字体缩放 Seekbar、一体化右侧任务工作台（含可视化进度拓扑图）、6 项高内聚设置与 2 列角色名片墙 + 3-Tab `RoleEditorModal`。
- **安全与可靠性**：托管 `CODEX_HOME` OS 链接隔离、Local HTTP MCP 与 `PreToolUse` 硬拦截、递归后代进程树清理、脱敏三通道日志与不含凭据的全局配置备份。
