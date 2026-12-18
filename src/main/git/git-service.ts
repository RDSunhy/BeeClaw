import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { ERROR_CODES } from '@shared/constants';
import type { CommitContextDto, RequirementCardDto } from '@shared/domain';
import { BeeclawError } from '@shared/result';
import { stripApiKeyEnvVars } from '@main/engine/codex-process-runner';

const execFileAsync = promisify(execFile);

const ALLOWED_GIT_SUBCOMMANDS = new Set([
  'rev-parse',
  'symbolic-ref',
  'show-ref',
  'status',
  'worktree',
  'branch',
  'diff',
  'show',
  'add',
  'commit',
]);

const FORBIDDEN_GIT_SUBCOMMANDS = new Set([
  'push',
  'merge',
  'rebase',
  'pull',
  'fetch',
  'reset',
  'cherry-pick',
  'checkout',
  'switch',
]);

const ALLOWED_WORKTREE_ACTIONS = new Set(['add', 'list', 'remove', 'prune']);

/**
 * Enforces D47 / AGENTS.md Red Line #1:
 * Only allowlisted local inspection, worktree, diff, add, and commit commands may run.
 */
export function assertSafeGitArgs(args: readonly string[]): void {
  if (args.length === 0) {
    throw new BeeclawError(ERROR_CODES.ERR_VALIDATION_FAILED, 'Git arguments cannot be empty');
  }

  const subcommand = args[0];
  if (FORBIDDEN_GIT_SUBCOMMANDS.has(subcommand) || !ALLOWED_GIT_SUBCOMMANDS.has(subcommand)) {
    throw new BeeclawError(
      ERROR_CODES.ERR_VALIDATION_FAILED,
      `Forbidden or unsupported git subcommand: ${subcommand}`,
    );
  }

  if (subcommand === 'worktree') {
    const action = args[1] ?? '';
    if (!ALLOWED_WORKTREE_ACTIONS.has(action)) {
      throw new BeeclawError(
        ERROR_CODES.ERR_VALIDATION_FAILED,
        `Unsupported git worktree action: ${action}`,
      );
    }
  }

  for (const arg of args) {
    if (arg === '--hard') {
      throw new BeeclawError(
        ERROR_CODES.ERR_VALIDATION_FAILED,
        'Forbidden git flag: --hard is not allowed',
      );
    }
    if (arg === '--force' || arg === '-f') {
      const isWorktreeRemove = subcommand === 'worktree' && args[1] === 'remove';
      if (!isWorktreeRemove) {
        throw new BeeclawError(
          ERROR_CODES.ERR_VALIDATION_FAILED,
          `Forbidden git flag: ${arg} is only permitted for worktree remove`,
        );
      }
    }
  }
}

export interface GitRepoVerification {
  rootPath: string;
  gitDir: string;
}

export interface GitStatusEntry {
  indexStatus: string;
  worktreeStatus: string;
  filePath: string;
  origPath?: string;
}

export interface GitNumstatEntry {
  filePath: string;
  origPath?: string;
  additions: number;
  deletions: number;
  isBinary: boolean;
}

export class GitService {
  private async execGit(
    args: readonly string[],
    cwd: string,
  ): Promise<{ stdout: string; stderr: string }> {
    assertSafeGitArgs(args);
    return execFileAsync('git', [...args], {
      cwd,
      env: stripApiKeyEnvVars(process.env),
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    });
  }

  private async execGitBuffer(
    args: readonly string[],
    cwd: string,
  ): Promise<{ stdout: Buffer; stderr: string }> {
    assertSafeGitArgs(args);
    const { stdout, stderr } = await execFileAsync('git', [...args], {
      cwd,
      env: stripApiKeyEnvVars(process.env),
      encoding: 'buffer',
      maxBuffer: 16 * 1024 * 1024,
    });
    return {
      stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout),
      stderr: Buffer.isBuffer(stderr) ? stderr.toString('utf8') : String(stderr),
    };
  }

  async verifyGitRepo(dirPath: string): Promise<GitRepoVerification> {
    if (!fs.existsSync(dirPath) || !fs.statSync(dirPath).isDirectory()) {
      throw new BeeclawError(
        ERROR_CODES.ERR_NOT_GIT_REPO,
        `目录不存在或不可访问: ${dirPath}`,
      );
    }

    try {
      const top = await this.execGit(['rev-parse', '--show-toplevel'], dirPath);
      const gitDirRes = await this.execGit(['rev-parse', '--git-dir'], dirPath);
      const rootPath = path.resolve(top.stdout.trim() || dirPath);
      const rawGitDir = gitDirRes.stdout.trim();
      const gitDir = path.isAbsolute(rawGitDir)
        ? path.resolve(rawGitDir)
        : path.resolve(dirPath, rawGitDir);
      return { rootPath, gitDir };
    } catch {
      throw new BeeclawError(
        ERROR_CODES.ERR_NOT_GIT_REPO,
        '所选目录不是有效的 Git 仓库，请选择包含 .git 的目录。',
      );
    }
  }

  async isGitRepo(dirPath: string): Promise<boolean> {
    if (!fs.existsSync(dirPath)) return false;
    try {
      await this.execGit(['rev-parse', '--git-dir'], dirPath);
      return true;
    } catch {
      return false;
    }
  }

  async getCurrentBranch(repoRoot: string): Promise<string> {
    try {
      const { stdout } = await this.execGit(['rev-parse', '--abbrev-ref', 'HEAD'], repoRoot);
      const branch = stdout.trim();
      if (branch === 'HEAD') {
        const shortRes = await this.execGit(['rev-parse', '--short', 'HEAD'], repoRoot);
        const shortSha = shortRes.stdout.trim();
        return `detached@${shortSha || 'unknown'}`;
      }
      return branch || 'main';
    } catch {
      try {
        const { stdout } = await this.execGit(['symbolic-ref', '--short', 'HEAD'], repoRoot);
        return stdout.trim() || 'main';
      } catch {
        return 'main';
      }
    }
  }

  async getHeadSha(repoRoot: string): Promise<string | null> {
    try {
      const { stdout } = await this.execGit(['rev-parse', 'HEAD'], repoRoot);
      const sha = stdout.trim();
      return sha || null;
    } catch {
      return null;
    }
  }

  async branchExists(repoRoot: string, branchName: string): Promise<boolean> {
    try {
      await this.execGit(['show-ref', '--verify', '--quiet', `refs/heads/${branchName}`], repoRoot);
      return true;
    } catch {
      return false;
    }
  }

  async addWorktree(
    repoRoot: string,
    branchName: string,
    worktreePath: string,
    startPoint: string,
  ): Promise<void> {
    await this.execGit(['worktree', 'add', '-b', branchName, worktreePath, startPoint], repoRoot);
  }

  async removeWorktree(
    repoRoot: string,
    worktreePath: string,
    options?: {
      deleteBranch?: boolean;
      branchName?: string | null;
      protectedBranch?: string | null;
    },
  ): Promise<void> {
    if (fs.existsSync(worktreePath)) {
      try {
        await this.execGit(['worktree', 'remove', '--force', worktreePath], repoRoot);
      } catch {
        await this.execGit(['worktree', 'prune'], repoRoot);
      }
    } else {
      await this.execGit(['worktree', 'prune'], repoRoot);
    }

    const branchToDelete = options?.branchName?.trim();
    const protectedBranch = options?.protectedBranch?.trim();
    if (
      options?.deleteBranch &&
      branchToDelete &&
      branchToDelete !== protectedBranch &&
      branchToDelete !== 'main' &&
      branchToDelete !== 'master'
    ) {
      if (await this.branchExists(repoRoot, branchToDelete)) {
        await this.execGit(['branch', '-D', branchToDelete], repoRoot);
      }
    }
  }

  async listWorktrees(repoRoot: string): Promise<Array<{ path: string; branch: string | null }>> {
    const { stdout } = await this.execGit(['worktree', 'list', '--porcelain'], repoRoot);
    const blocks = stdout.trim().split(/\r?\n\r?\n/);
    const results: Array<{ path: string; branch: string | null }> = [];
    for (const block of blocks) {
      if (!block.trim()) continue;
      let wtPath = '';
      let branch: string | null = null;
      for (const line of block.split(/\r?\n/)) {
        if (line.startsWith('worktree ')) {
          wtPath = line.slice('worktree '.length).trim();
        } else if (line.startsWith('branch ')) {
          const ref = line.slice('branch '.length).trim();
          branch = ref.replace(/^refs\/heads\//, '');
        }
      }
      if (wtPath) {
        results.push({ path: wtPath, branch });
      }
    }
    return results;
  }

  async getStatusPorcelainZ(cwd: string): Promise<GitStatusEntry[]> {
    const { stdout } = await this.execGit(['status', '--porcelain=v1', '-z', '-uall'], cwd);
    if (!stdout) return [];
    const tokens = stdout.split('\0');
    const entries: GitStatusEntry[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i];
      if (!token || token.length < 4) continue;
      const indexStatus = token[0];
      const worktreeStatus = token[1];
      const filePath = token.slice(3);
      if (indexStatus === 'R' || worktreeStatus === 'R' || indexStatus === 'C' || worktreeStatus === 'C') {
        const origPath = tokens[i + 1] ?? '';
        i += 1;
        entries.push({ indexStatus, worktreeStatus, filePath, origPath });
      } else {
        entries.push({ indexStatus, worktreeStatus, filePath });
      }
    }
    return entries;
  }

  async getDiffNumstat(cwd: string, baseCommitSha: string): Promise<GitNumstatEntry[]> {
    const { stdout } = await this.execGit(['diff', '--numstat', '-z', baseCommitSha], cwd);
    if (!stdout) return [];
    const entries: GitNumstatEntry[] = [];
    const tokens = stdout.split('\0');
    for (let i = 0; i < tokens.length; i += 1) {
      const part = tokens[i];
      if (!part) continue;
      const tabParts = part.split('\t');
      if (tabParts.length < 3) continue;
      const [rawAdd, rawDel, ...rest] = tabParts;
      const rawPath = rest.join('\t');
      const isBinary = rawAdd === '-' || rawDel === '-';
      const additions = isBinary ? 0 : Number.parseInt(rawAdd, 10) || 0;
      const deletions = isBinary ? 0 : Number.parseInt(rawDel, 10) || 0;

      // In `git diff --numstat -z`, renames/copies encode paths across 3 NUL tokens:
      // `<add>\t<del>\t\0<oldPath>\0<newPath>\0`
      if (rawPath === '') {
        const origPath = tokens[i + 1] ?? '';
        const newPath = tokens[i + 2] ?? '';
        i += 2;
        if (!newPath) continue;
        entries.push({
          filePath: newPath,
          origPath: origPath || undefined,
          additions,
          deletions,
          isBinary,
        });
        continue;
      }

      entries.push({
        filePath: rawPath,
        additions,
        deletions,
        isBinary,
      });
    }
    return entries;
  }

  async getDiffNameOnly(cwd: string, baseCommitSha: string): Promise<string[]> {
    const { stdout } = await this.execGit(['diff', '--name-only', '-z', baseCommitSha], cwd);
    if (!stdout) return [];
    return stdout.split('\0').filter(Boolean);
  }

  async getDiffFile(cwd: string, baseCommitSha: string, filePath: string): Promise<string> {
    const { stdout } = await this.execGit(['diff', baseCommitSha, '--', filePath], cwd);
    return stdout;
  }

  async getFileAtCommit(cwd: string, commitSha: string, filePath: string): Promise<Buffer | null> {
    try {
      const { stdout } = await this.execGitBuffer(['show', `${commitSha}:${filePath}`], cwd);
      return stdout;
    } catch {
      return null;
    }
  }

  /** Ensures worktree-local exclude rules (e.g. `.beeclaw-inputs/`) without touching tracked `.gitignore`. */
  async ensureLocalExclude(worktreePath: string, patterns: readonly string[]): Promise<void> {
    if (!patterns.length) return;
    const { stdout } = await this.execGit(['rev-parse', '--git-dir'], worktreePath);
    const rawGitDir = stdout.trim();
    if (!rawGitDir) return;
    const gitDir = path.isAbsolute(rawGitDir)
      ? path.resolve(rawGitDir)
      : path.resolve(worktreePath, rawGitDir);
    const excludePath = path.join(gitDir, 'info', 'exclude');
    fs.mkdirSync(path.dirname(excludePath), { recursive: true });
    const existing = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, 'utf8') : '';
    const existingLines = new Set(
      existing
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean),
    );
    const toAppend = patterns.filter((p) => !existingLines.has(p.trim()));
    if (toAppend.length > 0) {
      const prefix = existing && !existing.endsWith('\n') ? '\n' : '';
      fs.appendFileSync(excludePath, `${prefix}${toAppend.join('\n')}\n`, 'utf8');
    }
  }

  /** Returns worktree git metadata directories so sandboxed writable workers can update git index safely. */
  async resolveWorktreeGitDirs(worktreePath: string): Promise<string[]> {
    const dirs: string[] = [];
    for (const flag of ['--git-dir', '--git-common-dir']) {
      try {
        const { stdout } = await this.execGit(['rev-parse', flag], worktreePath);
        const raw = stdout.trim();
        if (!raw) continue;
        const resolved = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(worktreePath, raw);
        if (!dirs.includes(resolved)) {
          dirs.push(resolved);
        }
      } catch {
        // Ignore if not a git repo
      }
    }
    return dirs;
  }

  /**
   * Registers newly added untracked files via `git add -N .` (intent-to-add) so read-only reviewers
   * running `git diff` see every new file without creating any commit (D47 compliant).
   */
  async markIntentToAddAll(worktreePath: string): Promise<void> {
    await this.ensureLocalExclude(worktreePath, ['.beeclaw-inputs/', '.beeclaw-inputs/**']);
    await this.execGit(['add', '-N', '.'], worktreePath);
  }

  async collectWorkingTreeChanges(
    worktreePath: string,
    baseCommitSha: string | null,
  ): Promise<{ filesChanged: string[]; additions: number; deletions: number }> {
    await this.markIntentToAddAll(worktreePath);
    const baseRef = baseCommitSha || (await this.getHeadSha(worktreePath)) || 'HEAD';
    const [statusEntries, numstats] = await Promise.all([
      this.getStatusPorcelainZ(worktreePath),
      this.getDiffNumstat(worktreePath, baseRef),
    ]);
    const files = new Set<string>();
    let additions = 0;
    let deletions = 0;
    for (const s of statusEntries) {
      if (s.filePath && !s.filePath.startsWith('.beeclaw-inputs/')) {
        files.add(s.filePath);
      }
    }
    for (const n of numstats) {
      if (n.filePath && !n.filePath.startsWith('.beeclaw-inputs/')) {
        files.add(n.filePath);
        additions += n.additions;
        deletions += n.deletions;
      }
    }
    return {
      filesChanged: Array.from(files).sort(),
      additions,
      deletions,
    };
  }

  async exportPatchSnapshot(
    worktreePath: string,
    baseCommitSha: string | null,
    outputPath: string,
  ): Promise<void> {
    const baseRef = baseCommitSha || (await this.getHeadSha(worktreePath)) || 'HEAD';
    const { stdout } = await this.execGit(['diff', baseRef], worktreePath);
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    fs.writeFileSync(outputPath, stdout, 'utf8');
  }

  async getCommitContext(
    workspaceDir: string,
    req: RequirementCardDto,
  ): Promise<CommitContextDto> {
    if (!fs.existsSync(workspaceDir) || !(await this.isGitRepo(workspaceDir))) {
      return {
        canAmend: false,
        lastCommitMessage: null,
        workspaceMode: req.workspaceMode,
        hasChanges: false,
        branchName: req.branchName,
      };
    }

    const statusEntries = await this.getStatusPorcelainZ(workspaceDir);
    const baseRef = req.baseCommitSha || (await this.getHeadSha(workspaceDir)) || 'HEAD';
    const numstats = await this.getDiffNumstat(workspaceDir, baseRef).catch(() => []);
    const hasChanges =
      statusEntries.some((s) => !s.filePath.startsWith('.beeclaw-inputs/')) ||
      numstats.some((n) => !n.filePath.startsWith('.beeclaw-inputs/'));

    const headSha = await this.getHeadSha(workspaceDir);
    const branchName = req.branchName ?? (await this.getCurrentBranch(workspaceDir));
    const headBelongsToReq = Boolean(
      headSha &&
        ((req.finalCommitSha &&
          (headSha.startsWith(req.finalCommitSha) || req.finalCommitSha.startsWith(headSha))) ||
          (req.workspaceMode === 'worktree' &&
            req.baseCommitSha &&
            headSha !== req.baseCommitSha)),
    );

    let isUnpushed = false;
    if (headBelongsToReq) {
      try {
        const { stdout } = await this.execGit(
          ['status', '--porcelain=v1', '--branch'],
          workspaceDir,
        );
        const firstLine = stdout.split(/\r?\n/)[0] ?? '';
        if (!firstLine.includes('...')) {
          isUnpushed = true;
        } else {
          isUnpushed = /\[ahead\s+[1-9]\d*/.test(firstLine);
        }
      } catch {
        isUnpushed = false;
      }
    }

    let lastCommitMessage: string | null = null;
    const canAmend = headBelongsToReq && isUnpushed;
    if (canAmend) {
      try {
        const { stdout } = await this.execGit(
          ['show', '--no-patch', '--format=%B', 'HEAD'],
          workspaceDir,
        );
        lastCommitMessage = stdout.trim() || null;
      } catch {
        lastCommitMessage = null;
      }
    }

    return {
      canAmend,
      lastCommitMessage,
      workspaceMode: req.workspaceMode,
      hasChanges,
      branchName,
    };
  }

  async stageAllAndCommit(
    worktreePath: string,
    commitMessage: string,
    options?: { noVerify?: boolean; amend?: boolean },
  ): Promise<{ commitSha: string }> {
    await this.execGit(['add', '-A'], worktreePath);
    const status = await this.getStatusPorcelainZ(worktreePath);
    const args = ['commit'];
    if (options?.amend) {
      args.push('--amend');
    }
    if (options?.noVerify) {
      args.push('--no-verify');
    }
    if (status.length === 0) {
      args.push('--allow-empty');
    }
    args.push('-m', commitMessage);

    try {
      await this.execGit(args, worktreePath);
    } catch (error) {
      const execErr = error as { stdout?: string; stderr?: string; message?: string };
      const stderr = [execErr.stderr ?? '', execErr.stdout ?? '']
        .map((s) => s.trim())
        .filter(Boolean)
        .join('\n');
      throw new BeeclawError(
        ERROR_CODES.ERR_COMMIT_HOOK_FAILED,
        'git commit 执行失败（可能未通过 pre-commit hook 检查）',
        { stderr: stderr || execErr.message || 'git commit failed' },
      );
    }

    const { stdout } = await this.execGit(['rev-parse', '--short=12', 'HEAD'], worktreePath);
    return { commitSha: stdout.trim() };
  }
}
