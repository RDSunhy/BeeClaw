# 04 · Git 工作区与提交闭环

> 相关决策：`D7` `D20` `D26` `D28` `D33` `D34` `D45` `D47` `D57` `D64` `D68` `D70` `D76` `D77`

---

## 1. Git 命令执行边界与绝对禁令

所有 Git 调用集中封装在 `src/main/git/git-service.ts`，通过 `execFile("git", args, { cwd, env })`（禁止 shell 字符串拼接防注入）执行，并强制维护只读/安全子命令白名单：

- **允许的子命令**：`rev-parse`、`symbolic-ref`、`show-ref`、`status`、`worktree`（`add` / `list` / `remove` / `prune`）、`branch`（创建或删除任务分支，禁改公共分支）、`diff`、`show`、`add`、`commit`。
- **绝对禁止（`D47`）**：代码中任何位置严禁执行 **`push`、`merge`、`rebase`、`pull`、`fetch`、`reset --hard`、`cherry-pick`、`checkout`、`switch`**（`--force` / `-f` 仅限 `git worktree remove`）。

---

## 2. 项目登记与基准分支自动跟随（`D64`）

1. **目录选择与校验**：
   - 用户点击「选择文件夹登记项目」→ Main 调用 Electron `dialog.showOpenDialog({ properties: ["openDirectory"] })`；
   - 执行 `git rev-parse --git-dir` 与 `git rev-parse --show-toplevel` 校验；非 Git 目录返回友好报错阻止登记，已登记相同 `root_path` 则直接切换激活项目。
2. **基准分支自动识别与实时跟随**：
   - 登记与每次激活项目时读取 `git rev-parse --abbrev-ref HEAD` 更新 `projects.base_branch`（不再提供手动下拉设置基准分支）。
   - `HeadWatcher` 使用 `fs.watch` 监听 `<gitDir>/HEAD` 与 `packed-refs`/当前引用变更（防抖 `300ms`），当用户在外部终端或 IDE 执行 `git checkout` 切分支时，立即刷新数据库并广播 `event:project-branch-changed` 至 Renderer 顶栏与项目设置页。
   - **Detached HEAD 处理**：若 `HEAD` 返回 `"HEAD"`，读取短 SHA（`git rev-parse --short HEAD`）作为基准显示 `detached@<sha>`，创建 worktree 时以该 Commit SHA 为起点（同时在界面提示当前处于游离 HEAD）。

---

## 3. Worktree 生命周期与清理管理（`D7` / `D26` / `D34` / `D57`）

### 3.0 弹性工作区双模式（`direct` 默认 vs `worktree` 按需隔离，`D76`）
项目级 `projects.default_workspace_mode`（默认 `direct`）决定新需求的默认模式，立项时固化到 `requirements.workspace_mode`，`CARD-02` 支持单次覆盖：
- **`direct`（当前工作区直改）**：**不创建 worktree、不新建分支**，可写 Worker 直接在 `project.rootPath` 修改代码（`--cd <project.rootPath>`，仍经 `.git/info/exclude` 忽略 `.beeclaw-inputs/`，沙箱与 `PreToolUse` 护栏约束不变）；`requirements.worktree_path` / `branch_name` 保持 `NULL`，统一由 `resolveWorkspaceDir(project, req)` 解析为 `project.rootPath`；`base_commit_sha` 仍在首个可写阶段启动时记录 `HEAD`，作为 Diff 基线；详情抽屉 Diff 页签展示主仓库工作区相对基线的变更（`git diff` + `git add -N` 显影未跟踪文件），「在编辑器/终端打开」直接指向主仓库路径；主工作区互斥规则见 [01 · 状态机与调度引擎 §3.4](01-状态机与调度引擎.md)。
- **`worktree`（独立 Worktree 隔离）**：沿用下述 3.1–3.3 的按需延迟创建机制。
- **只读角色与纯调研保持原有安全边界**：不建 worktree，只读角色仍在受控 `stageScratchDir` 运行（排除仓库可写根 + Hook 写保护），`direct` 下只读查阅主仓库目录，`worktree` 下只读查阅对应 worktree。
- `worktree:list` / `worktree:remove`（`D57`）仅管理 `workspace_mode = 'worktree'` 且有 `worktree_path` 的需求。

### 3.1 按需延迟创建与冲突处理（仅 `worktree` 模式）
Worktree 采用**按需延迟创建（Lazy Worktree）**：仅在需求进入**首个可写（`write`）角色阶段**时，由 `WorktreeManager.ensureWorktree(project, req)` 创建（同需求后续阶段直接复用该 worktree 与分支，`D45`）；前置只读分析/架构阶段直接只读访问 `project.rootPath`，纯只读调研需求（`analysis_only`）全程不创建冗余分支与 worktree：
1. 读取项目当前最新 `baseBranch` 与 `baseCommitSha = git rev-parse HEAD` 持久化到 `requirements.base_commit_sha`（锁定本需求 Diff 验收基线）。
2. 生成分支名（按 `branchTemplate`，默认 `sa/{id}-{slug}`）：若 `git show-ref --verify refs/heads/<branch>` 已存在，自动追加递增后缀 `-2`、`-3`...（`D34`）。
3. 路径计算：解析 `path.resolve(project.rootPath, project.worktreeDir, sanitizedBranchName)`（跨平台 `path.join`）。
4. 执行 `git worktree add -b <branchName> <worktreePath> <baseCommitSha>`，并在 worktree 对应的 `.git/info/exclude` 中忽略 `.beeclaw-inputs/`，确保附件与粘贴块落盘不污染仓库 Diff。

### 3.2 初始化脚本与异常恢复（`D34`）
- 若 `project.initScript` 非空，在 `<worktreePath>` 内执行一次初始化脚本（记录完整 `stdout`/`stderr` 到 `workers/req-<id>-init.log` 与 `worker_events`）。
- 任一创建步骤或初始化脚本退出码非 `0`：需求不启动 Codex，直接转 `status = 'blocked'`，附上命令与完整错误输出；用户点击「重试」或「补充提示并重试」时幂等复用或重建 worktree 后继续。

### 3.3 磁盘统计与安全删除（`D57`）
- `SET-07` 打开时按 worktree 目录枚举计算磁盘占用（异步遍历文件 `stat.size`，支持取消防止大仓卡顿）。
- **删除门禁**：后端接口 `worktree:remove` 强校验所属需求 `status IN ('completed', 'stopped')`（禁止删除未结束或暂停中任务），二次确认后先执行 `git worktree remove --force <worktreePath>`（若目录已被手动删除则回退 `git worktree prune`），可选保留或清理对应任务分支，并更新清理提醒阈值统计（达到 `app_settings.cleanup_threshold` 默认 10 个时在任务区底部显示 `CARD-09` 提醒条）。

---

## 4. Diff 计算、大文件截断与越界标红（`D20` / `D33`）

1. **未跟踪新文件显影（`git add -N .`）与按文件懒加载**：
   - 每个可写阶段回合结束时，主进程在 worktree 内自动执行 `git add -N .`（intent-to-add，排除 `.beeclaw-inputs/`），确保新增的未跟踪文件对后续只读 `代码审核员`（`git -C <dir> diff HEAD`）与 `DiffService` 完整可见。
   - 计算基准为需求锁定时的 `baseCommitSha`（对比当前工作区含未暂存与新增未跟踪文件）：
     - 先跑 `git status --porcelain=v1 -z` 与 `git diff --numstat <baseCommitSha>` 组装文件列表与 `+add / -del` 总统计（先展示摘要与文件树，不在抽屉初始化时一次性拉取全仓 Diff 字符串）。
     - 用户切换文件时按单文件调用 `git diff <baseCommitSha> -- <filePath>`；对于新增的未跟踪文本文件构造 synthetic diff 展示全新增行。
2. **大文件与二进制保护**：
   - 二进制文件或单文件 Diff 超过 `2000` 行 / `512 KB` 时返回 `{ truncated: true, reason }`，提供「用外部编辑器查看完整文件」按钮。
3. **越界提醒联动**：
   - 结合 `requirements.diff_violations_json` 高亮对应文件名徽标，点击抽屉顶部红色 `CARD-09` `[点击定位 →]` 直接切换 `selectedDiffFile` 并滚动至该文件。

---

## 5. 本地提交、纯调研归档与 `pre-commit` 失败闭环（`D47` / `D68` / `D77`）

### 5.0 v1.1 验收与提交解耦（`D77`）
1. **阶段推进与返工期零提交**：「通过并继续」「要求返工」全程一律**不执行 `git commit`**，改动在工作区持续累积。
2. **最终验收出口按 `workspace_mode` 区分**：

| 模式 | 有代码改动 | 纯调研 / 无改动 |
| :--- | :--- | :--- |
| `direct` | `[仅标记完成（暂不提交）]`（推荐默认：`req:archive-final` + `allowDirtyDirect = true`，不执行 `git commit`，保留主工作区改动，状态置 `completed` 并写 `project_worklogs`，`final_commit_sha` 置空）、`[完成并提交]` | `[直接归档完成]` |
| `worktree` | 仅 `[完成并提交]`（服务端对带改动的 `worktree` 需求拒绝 `allowDirtyDirect`，避免独立 worktree 长期残留未提交脏文件） | `[直接归档完成]` |

3. **消灭零碎提交：`--amend` 合并至上次本地提交**：
   - 提交前由 `req:get-commit-context` 计算 `canAmend`：`requirements.final_commit_sha` 非空且等于当前 `HEAD`（属于本需求历史提交），且该提交**尚未推送到远端**（只读判定：`git status --branch --porcelain=v1` 的 `ahead` 计数 ≥ 1；无 upstream 时视为未推送；绝不执行 `fetch`/`pull`）。上次提交信息经 `git show --no-patch --format=%B HEAD` 读取预填。
   - 命中时 `CommitModal` 新增单选：**`合并到上次提交（git commit --amend，推荐）`**（默认选中，预填上次 message 可编辑）/ **`新增一条提交`**。
   - `GitService.stageAllAndCommit` 增加 `amend?: boolean` 选项，白名单仅允许 `commit` 子命令携带 `--amend`（`assertSafeGitArgs` 精确放行，其余 `push` / `merge` / `rebase` / `pull` / `reset --hard` 一律仍被拒绝），`pre-commit` 失败三出口闭环继续有效。

### 5.1 最终待验收收口路径（v1 原有说明，受上述 `D77` 规则约束）

最终待验收阶段存在两条收口路径：
- **有代码改动（`req:commit-final`）**：用户点击「完成并提交」打开 `CommitModal.tsx`，编辑 commit message 后执行本地 `git add -A` + `git commit`；若命中 `pre-commit` 失败，弹窗展示完整 `stderr` 并支持**动态选择项目已启用的可写角色**（默认经 `findWritableRoleForRequirement` 选定可写角色，带只读防误发告警）直达 Worker 修复、跳过 hooks（`--no-verify`）或在外部编辑器打开。
- **纯只读调研 / 零文件改动（`req:archive-final`）**：当流水线 `requiresCommit === false`（如 `analysis_only`）或 worktree 无任何改动时，无需空跑 `git commit`，用户点击「直接归档完成」即可将需求置为 `completed` 并记录 `project_worklogs`。

```mermaid
flowchart TD
    Start["最终待验收 (review final)"] -->|有代码改动: req:commit-final| Stage["git add -A (仅当前 worktree)"]
    Start -->|纯调研 / 无改动: req:archive-final| Archive["直接置 status=completed 并写 project_worklogs"]
    Stage --> Commit["git commit -m &lt;msg&gt; (或带 --no-verify)"]
    Commit -->|exit 0| Done["更新 status=completed, 记录 final_commit_sha 与 project_worklogs, 保留 worktree"]
    Commit -->|exit != 0| CaptureErr["捕获完整 stderr (pre-commit / husky / lint-staged)"]
    CaptureErr --> ModalErr["CommitModal 展示完整 stderr 与 3 个出口 (D68)"]
    ModalErr -->|出口1| DirectFix["动态选择可写角色 -> sendDirectToRequirement(rework) 携报错插队首修复"]
    ModalErr -->|出口2| NoVerify["用户显式点跳过 hooks: git commit --no-verify"]
    ModalErr -->|出口3| OpenEditor["在默认外部编辑器打开 worktree 手动处理"]
```

---

## 6. 外部工具唤起适配器（`D70`）

在详情抽屉头部与 `SET-07` 提供 4 类统一快捷操作（全部通过 Electron `shell` / `spawn` 实现，带路径存在性前置校验）：

| 操作 | macOS 实现 | Windows 实现 |
| :--- | :--- | :--- |
| **复制分支** | `clipboard.writeText(branchName)` | `clipboard.writeText(branchName)` |
| **打开目录** | `shell.openPath(worktreePath)`（唤起 Finder） | `shell.openPath(worktreePath)`（唤起 Explorer） |
| **打开终端** | `open -a Terminal <worktreePath>`（若检测到 iTerm 可优先或默认 Terminal.app） | `cmd.exe /c start wt -d <worktreePath>`（无 Windows Terminal 则回退 `cmd.exe /k cd /d`） |
| **默认编辑器打开** | 根据 `app_settings.default_editor` 映射 CLI/App：<br>- `Cursor`: `cursor <dir>` 或 `open -a Cursor <dir>`<br>- `VS Code`: `code <dir>` 或 `open -a "Visual Studio Code" <dir>`<br>- `IntelliJ IDEA`: `open -a "IntelliJ IDEA" <dir>`<br>- `Android Studio`: `open -a "Android Studio" <dir>`<br>- `自定义命令`: 替换 `{dir}` 占位符执行 | 按对应可执行名（`cursor` / `code` / `idea64` / `studio64` / 自定义命令模板）启动并 `unref()` |
