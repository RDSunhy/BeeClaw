# Contributing to BeeClaw

感谢你对 BeeClaw 的关注与贡献！提交代码或 Issue 前请先阅读以下规范。

## 开发环境要求

- Node.js `>= 22`（推荐 `24.x LTS`）与 `npm`（严禁混用 `pnpm` / `yarn`）
- 本机已安装 `git`
- 如需联调真实 Agent，本机需先完成 Codex CLI 登录（开发测试也可直接使用内置 `MockAdapter`）

## 本地开发与验证

```bash
npm install
npm run dev
```

提交 PR 前必须通过以下检查：

```bash
npm run typecheck
npm run lint
npm test
npm run build
```

## 工程红线与架构约束

请先阅读 [AGENTS.md](./AGENTS.md)、[docs/OVERVIEW.md](./docs/OVERVIEW.md) 与 [docs/DECISIONS.md](./docs/DECISIONS.md)，特别注意：
1. **目录分层**：`src/shared/` 零 Node/Electron/DOM 依赖；`src/main/` 禁止导入 React/DOM；`src/renderer/` 禁止 Node/fs/child_process。
2. **Git 白名单**：运行期严禁出现 `git push` / `merge` / `rebase` / `pull` / `reset --hard`。
3. **安全与隐私**：禁止读取或打印用户 `~/.codex/auth.json`、`config.toml` 及任何真实密钥/Token，禁止向仓库提交 `.env`、SQLite 数据、日志或包含本机绝对路径的配置文件。
4. **UI 规范**：严格使用 `src/renderer/styles/tokens.css` 语义变量与 `rem`，禁止在 TSX 中写死 Hex 色值。

## 提交与 Pull Request

- 保持单次 PR 聚焦单一目标，附清晰的变更说明与测试结果。
- 涉及数据库表变更时，请在 `src/main/db/migrations/` 追加递增 `.sql` 文件，严禁修改已落库的旧迁移脚本。
- 所有提交的贡献均默认遵循本项目 [Apache-2.0 License](./LICENSE)。
