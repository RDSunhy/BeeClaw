import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ERROR_CODES } from '@shared/constants';
import type { ProjectDto, RequirementCardDto, WorktreeSummaryDto } from '@shared/domain';
import { BeeclawError } from '@shared/result';
import { redactSecrets, stripApiKeyEnvVars } from '@main/engine/codex-process-runner';
import type { GitService } from './git-service';

export function resolveRequirementWorkspaceDir(
  project: ProjectDto,
  req: RequirementCardDto,
): string {
  if (req.workspaceMode === 'worktree' && req.worktreePath) {
    return req.worktreePath;
  }
  return project.rootPath;
}

export function renderBranchName(template: string, reqId: number, title: string): string {
  const asciiSlug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  const slug = asciiSlug || 'task';
  const raw = (template || 'sa/{id}-{slug}')
    .replace(/\{id\}/g, String(reqId))
    .replace(/\{slug\}/g, slug);
  return raw
    .replace(/[^a-zA-Z0-9._/-]+/g, '-')
    .replace(/\/{2,}/g, '/')
    .replace(/^[-./]+|[-./]+$/g, '') || `sa/${reqId}-task`;
}

function sanitizeBranchForDirName(branchName: string): string {
  return branchName.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'wt';
}

export async function computeDirectorySizeBytes(
  dirPath: string,
  signal?: AbortSignal,
): Promise<number> {
  if (!dirPath || !fs.existsSync(dirPath)) return 0;
  let total = 0;

  async function walk(currentDir: string): Promise<void> {
    if (signal?.aborted) return;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (signal?.aborted) return;
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        await walk(fullPath);
      } else if (entry.isFile()) {
        try {
          const stat = await fs.promises.lstat(fullPath);
          total += stat.size;
        } catch {
          // Ignore disappeared temp files during enumeration
        }
      }
    }
  }

  await walk(dirPath);
  return total;
}

async function runInitScript(options: {
  script: string;
  cwd: string;
  reqId: number;
  logsDir?: string;
}): Promise<{ ok: boolean; output: string }> {
  const shellCmd = process.platform === 'win32' ? 'cmd.exe' : '/bin/sh';
  const shellArgs =
    process.platform === 'win32' ? ['/d', '/s', '/c', options.script] : ['-c', options.script];

  return new Promise((resolve) => {
    const chunks: string[] = [];
    const child = spawn(shellCmd, shellArgs, {
      cwd: options.cwd,
      env: stripApiKeyEnvVars(process.env),
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    child.stdout?.on('data', (d) => chunks.push(redactSecrets(String(d))));
    child.stderr?.on('data', (d) => chunks.push(redactSecrets(String(d))));

    child.once('error', (err) => {
      const output = redactSecrets(err.message);
      writeInitLog(options.logsDir, options.reqId, options.script, output);
      resolve({ ok: false, output });
    });

    child.once('close', (code) => {
      const output = chunks.join('').trim();
      writeInitLog(options.logsDir, options.reqId, options.script, output);
      resolve({ ok: code === 0, output });
    });
  });
}

function writeInitLog(
  logsDir: string | undefined,
  reqId: number,
  script: string,
  output: string,
): void {
  if (!logsDir) return;
  try {
    const workersLogDir = path.join(logsDir, 'workers');
    fs.mkdirSync(workersLogDir, { recursive: true });
    const logPath = path.join(workersLogDir, `req-${reqId}-init.log`);
    const entry = `[${new Date().toISOString()}] init_script: ${script}\n${output}\n`;
    fs.appendFileSync(logPath, redactSecrets(entry), 'utf8');
  } catch {
    // Non-fatal log write failure
  }
}

export interface EnsureWorktreeResult {
  worktreePath: string;
  branchName: string;
  baseBranch: string;
  baseCommitSha: string;
  created: boolean;
  initOutput?: string;
}

export class WorktreeManager {
  constructor(private readonly gitService: GitService) {}

  async ensureWorktree(
    project: ProjectDto,
    req: RequirementCardDto,
    options?: {
      logsDir?: string;
      onInitOutput?: (command: string, exitCode: number, output: string) => void;
    },
  ): Promise<EnsureWorktreeResult> {
    if (
      req.worktreePath &&
      req.branchName &&
      req.baseCommitSha &&
      fs.existsSync(req.worktreePath)
    ) {
      return {
        worktreePath: req.worktreePath,
        branchName: req.branchName,
        baseBranch: req.baseBranch ?? project.baseBranch,
        baseCommitSha: req.baseCommitSha,
        created: false,
      };
    }

    const repo = await this.gitService.verifyGitRepo(project.rootPath);
    const baseBranch = await this.gitService.getCurrentBranch(repo.rootPath);
    const baseCommitSha = await this.gitService.getHeadSha(repo.rootPath);
    if (!baseCommitSha) {
      throw new BeeclawError(
        ERROR_CODES.ERR_NOT_GIT_REPO,
        'Git 仓库尚未有任何提交，无法创建需求 worktree（请先执行一次初始提交）。',
      );
    }

    const taskBranchName = renderBranchName(project.branchTemplate, req.id, req.title);
    const worktreeBaseDir = path.resolve(repo.rootPath, project.worktreeDir);
    await fs.promises.mkdir(worktreeBaseDir, { recursive: true });

    let branchName = taskBranchName;
    let worktreePath = path.join(worktreeBaseDir, sanitizeBranchForDirName(branchName));
    for (let suffix = 2; suffix <= 100; suffix += 1) {
      const existsBranch = await this.gitService.branchExists(repo.rootPath, branchName);
      const existsDir = fs.existsSync(worktreePath);
      if (!existsBranch && !existsDir) {
        break;
      }
      branchName = `${taskBranchName}-${suffix}`;
      worktreePath = path.join(worktreeBaseDir, sanitizeBranchForDirName(branchName));
    }

    await this.gitService.addWorktree(repo.rootPath, branchName, worktreePath, baseCommitSha);

    let initOutput: string | undefined;
    const initScript = project.initScript.trim();
    if (initScript) {
      const initRes = await runInitScript({
        script: initScript,
        cwd: worktreePath,
        reqId: req.id,
        logsDir: options?.logsDir,
      });
      initOutput = initRes.output;
      options?.onInitOutput?.(initScript, initRes.ok ? 0 : 1, initRes.output);
      if (!initRes.ok) {
        try {
          await this.gitService.removeWorktree(repo.rootPath, worktreePath, {
            deleteBranch: true,
            branchName,
            protectedBranch: baseBranch,
          });
        } catch {
          // Ignore cleanup errors when rolling back failed init_script worktree
        }
        throw new Error(`init_script 初始化脚本执行失败: ${initScript}\n${initRes.output}`);
      }
    }

    return {
      worktreePath,
      branchName,
      baseBranch,
      baseCommitSha,
      created: true,
      initOutput,
    };
  }

  async listProjectWorktrees(
    reqs: RequirementCardDto[],
    signal?: AbortSignal,
  ): Promise<WorktreeSummaryDto[]> {
    const targets = reqs.filter(
      (r) => r.workspaceMode === 'worktree' && Boolean(r.worktreePath && r.branchName),
    );
    return Promise.all(
      targets.map(async (r) => ({
        requirementId: r.id,
        title: r.title,
        status: r.status,
        branchName: r.branchName ?? '',
        worktreePath: r.worktreePath ?? '',
        sizeBytes: r.worktreePath ? await computeDirectorySizeBytes(r.worktreePath, signal) : 0,
        updatedAt: r.updatedAt,
        canDelete: r.status === 'completed' || r.status === 'stopped',
      })),
    );
  }

  async removeRequirementWorktree(
    project: ProjectDto,
    req: RequirementCardDto,
    options?: { deleteBranch?: boolean },
  ): Promise<void> {
    if (req.status !== 'completed' && req.status !== 'stopped') {
      throw new BeeclawError(
        ERROR_CODES.ERR_WORKTREE_DELETE_FORBIDDEN,
        '禁止删除仍处于未结束状态的需求 worktree',
      );
    }

    if (req.worktreePath && (await this.gitService.isGitRepo(project.rootPath))) {
      await this.gitService.removeWorktree(project.rootPath, req.worktreePath, {
        deleteBranch: options?.deleteBranch,
        branchName: req.branchName,
        protectedBranch: project.baseBranch,
      });
    }
  }
}
