import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ERROR_CODES } from '@shared/constants';
import type { ProjectDto, RequirementCardDto } from '@shared/domain';
import { openDatabase, type SqliteDatabase } from '@main/db/database';
import { runMigrations } from '@main/db/migration-runner';
import { ProjectRepository } from '@main/db/repositories/project-repository';
import { buildExternalLaunchSpec } from '@main/git/external-tools';
import { GitService } from '@main/git/git-service';
import { HeadWatcher } from '@main/git/head-watcher';
import { renderBranchName, WorktreeManager } from '@main/git/worktree-manager';

function createTempRepo(prefix = 'beeclaw-wt-'): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'BeeClaw Test'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@beeclaw.local'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'index.ts'), 'export const base = true;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'chore: init'], { cwd: dir });
  return dir;
}

function makeRequirement(overrides: Partial<RequirementCardDto> = {}): RequirementCardDto {
  const now = new Date().toISOString();
  return {
    id: 1,
    projectId: 'proj-1',
    sessionId: 'sess-1',
    title: 'Export CSV Orders',
    currentStageId: 'stg-1',
    currentRoleId: 'role-dev',
    roleName: '开发',
    assignee: '阿码',
    engine: 'mock',
    engineLabel: 'MockAdapter',
    model: 'mock-worker',
    status: 'running',
    reviewKind: null,
    pauseReason: null,
    pausedFromStatus: null,
    pendingInteractionId: null,
    pendingInteractionType: null,
    pendingDecision: null,
    pendingGuardrail: null,
    activeExecutionId: null,
    priorityTier: 1,
    queueOrder: 1,
    autoRelayHops: 0,
    branchName: null,
    worktreePath: null,
    workspaceMode: 'direct',
    baseBranch: 'main',
    baseCommitSha: null,
    finalCommitSha: null,
    lastReportSummary: '',
    statusSubInfo: '',
    diffViolations: [],
    usage: null,
    pendingFollowupCount: 0,
    diffStats: null,
    pipeline: null,
    pipelineTemplateId: null,
    currentNodeId: null,
    reworkRound: 0,
    nextOwner: 'worker',
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe('WorktreeManager, HeadWatcher & ExternalTools', () => {
  const cleanupDirs: string[] = [];
  const dbs: SqliteDatabase[] = [];
  const watchers: HeadWatcher[] = [];
  const gitService = new GitService();
  const worktreeManager = new WorktreeManager(gitService);

  afterEach(() => {
    for (const watcher of watchers.splice(0, watchers.length)) {
      watcher.stop();
    }
    for (const db of dbs.splice(0, dbs.length)) {
      db.close();
    }
    for (const dir of cleanupDirs.splice(0, cleanupDirs.length)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('renderBranchName formats ASCII slugs and sanitizes non-ASCII titles safely', () => {
    expect(renderBranchName('sa/{id}-{slug}', 12, 'Export CSV Report!')).toBe('sa/12-export-csv-report');
    expect(renderBranchName('sa/{id}-{slug}', 7, '导出订单报表')).toBe('sa/7-task');
  });

  it('ensureWorktree creates isolated worktree, handles branch collisions with -2, runs initScript, and computes real size', async () => {
    const repo = createTempRepo();
    cleanupDirs.push(repo);
    const logsDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'beeclaw-logs-')));
    cleanupDirs.push(logsDir);

    const project: ProjectDto = {
      id: 'proj-1',
      name: 'Demo',
      rootPath: repo,
      pathMissing: false,
      baseBranch: 'main',
      branchTemplate: 'sa/{id}-{slug}',
      worktreeDir: '.beeclaw-worktrees',
      initScript: 'echo "init-ok" > .init-marker',
      routerNote: '',
      allowWorkerNetwork: false,
      guardrailOverride: false,
      defaultWorkspaceMode: 'direct',
      enabledRoleIds: ['role-dev'],
      writableRoots: [],
      isActive: true,
      pausedCount: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const req1 = makeRequirement({ id: 1, title: 'Add Auth' });
    const created = await worktreeManager.ensureWorktree(project, req1, { logsDir });
    expect(created.created).toBe(true);
    expect(created.branchName).toBe('sa/1-add-auth');
    expect(created.baseCommitSha).toMatch(/^[0-9a-f]{40}$/);
    expect(fs.existsSync(path.join(created.worktreePath, 'index.ts'))).toBe(true);
    expect(fs.readFileSync(path.join(created.worktreePath, '.init-marker'), 'utf8').trim()).toBe('init-ok');
    expect(fs.existsSync(path.join(logsDir, 'workers', 'req-1-init.log'))).toBe(true);

    // Reusing existing worktree does not re-create or re-run initScript
    fs.unlinkSync(path.join(created.worktreePath, '.init-marker'));
    const reused = await worktreeManager.ensureWorktree(
      project,
      makeRequirement({
        id: 1,
        title: 'Add Auth',
        branchName: created.branchName,
        worktreePath: created.worktreePath,
        baseCommitSha: created.baseCommitSha,
      }),
    );
    expect(reused.created).toBe(false);
    expect(fs.existsSync(path.join(created.worktreePath, '.init-marker'))).toBe(false);

    // Pre-existing branch collision receives -2 suffix
    execFileSync('git', ['branch', 'sa/2-conflict'], { cwd: repo });
    const req2 = makeRequirement({ id: 2, title: 'Conflict' });
    const collided = await worktreeManager.ensureWorktree(
      { ...project, initScript: '' },
      req2,
    );
    expect(collided.branchName).toBe('sa/2-conflict-2');
    expect(fs.existsSync(collided.worktreePath)).toBe(true);

    // listProjectWorktrees enumerates real sizeBytes > 0 and accurate canDelete
    const summaries = await worktreeManager.listProjectWorktrees([
      makeRequirement({
        id: 1,
        status: 'running',
        workspaceMode: 'worktree',
        branchName: created.branchName,
        worktreePath: created.worktreePath,
      }),
      makeRequirement({
        id: 2,
        status: 'completed',
        workspaceMode: 'worktree',
        branchName: collided.branchName,
        worktreePath: collided.worktreePath,
      }),
    ]);
    expect(summaries).toHaveLength(2);
    expect(summaries[0].sizeBytes).toBeGreaterThan(0);
    expect(summaries[0].canDelete).toBe(false);
    expect(summaries[1].canDelete).toBe(true);

    // Cannot delete running worktree
    await expect(
      worktreeManager.removeRequirementWorktree(project, summaries[0] ? makeRequirement({
        id: 1,
        status: 'running',
        branchName: created.branchName,
        worktreePath: created.worktreePath,
      }) : req1),
    ).rejects.toMatchObject({ code: ERROR_CODES.ERR_WORKTREE_DELETE_FORBIDDEN });

    // Can delete completed worktree & branch without touching protected base branch
    await worktreeManager.removeRequirementWorktree(
      project,
      makeRequirement({
        id: 2,
        status: 'completed',
        branchName: collided.branchName,
        worktreePath: collided.worktreePath,
      }),
      { deleteBranch: true },
    );
    expect(fs.existsSync(collided.worktreePath)).toBe(false);
    expect(await gitService.branchExists(repo, collided.branchName)).toBe(false);
    expect(await gitService.branchExists(repo, 'main')).toBe(true);
  });

  it('ensureWorktree rolls back created worktree when initScript fails', async () => {
    const repo = createTempRepo();
    cleanupDirs.push(repo);

    const project: ProjectDto = {
      id: 'proj-init-fail',
      name: 'FailInit',
      rootPath: repo,
      pathMissing: false,
      baseBranch: 'main',
      branchTemplate: 'sa/{id}-{slug}',
      worktreeDir: '.beeclaw-worktrees',
      initScript: 'echo "missing dependency" >&2; exit 2',
      routerNote: '',
      allowWorkerNetwork: false,
      guardrailOverride: false,
      defaultWorkspaceMode: 'direct',
      enabledRoleIds: ['role-dev'],
      writableRoots: [],
      isActive: true,
      pausedCount: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    const req = makeRequirement({ id: 9, title: 'Bad Init' });
    await expect(worktreeManager.ensureWorktree(project, req)).rejects.toThrow(/init_script/);
    expect(fs.existsSync(path.join(repo, '.beeclaw-worktrees', 'sa-9-bad-init'))).toBe(false);
  });

  it('HeadWatcher detects external branch switch and updates ProjectRepository', async () => {
    const repo = createTempRepo();
    cleanupDirs.push(repo);

    const db = openDatabase(':memory:');
    dbs.push(db);
    runMigrations(db, { dbPath: ':memory:' });
    const projectRepo = new ProjectRepository(db);
    const project = projectRepo.create({
      name: 'WatchRepo',
      rootPath: repo,
      baseBranch: 'main',
      worktreeDir: '.beeclaw-worktrees',
    });

    const onChanged = vi.fn();
    const watcher = new HeadWatcher(gitService, projectRepo, onChanged, 50);
    watchers.push(watcher);

    await watcher.watchProject(project);
    execFileSync('git', ['checkout', '-b', 'feat/watched-base'], { cwd: repo });

    await vi.waitFor(
      () => {
        expect(onChanged).toHaveBeenCalledWith({
          projectId: project.id,
          baseBranch: 'feat/watched-base',
        });
      },
      { timeout: 3000, interval: 50 },
    );

    expect(projectRepo.getById(project.id)?.baseBranch).toBe('feat/watched-base');
  });

  it('buildExternalLaunchSpec maps macOS and Windows editors, terminal, and custom template', () => {
    expect(
      buildExternalLaunchSpec({
        kind: 'terminal',
        targetDir: '/tmp/wt',
        defaultEditor: 'VS Code',
        platform: 'darwin',
      }),
    ).toEqual({ command: 'open', args: ['-a', 'Terminal', '/tmp/wt'] });

    expect(
      buildExternalLaunchSpec({
        kind: 'editor',
        targetDir: '/tmp/wt',
        defaultEditor: 'Cursor',
        platform: 'darwin',
      }),
    ).toEqual({ command: 'open', args: ['-a', 'Cursor', '/tmp/wt'] });

    expect(
      buildExternalLaunchSpec({
        kind: 'editor',
        targetDir: 'C:\\work\\wt',
        defaultEditor: 'VS Code',
        platform: 'win32',
      }),
    ).toEqual({
      command: 'cmd.exe',
      args: ['/d', '/s', '/c', 'code "C:\\work\\wt"'],
    });

    expect(
      buildExternalLaunchSpec({
        kind: 'editor',
        targetDir: '/tmp/wt',
        defaultEditor: 'custom',
        customEditorCommand: 'zed --new {dir}',
        platform: 'darwin',
      }),
    ).toEqual({ command: 'zed', args: ['--new', '/tmp/wt'] });
  });
});
