import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ERROR_CODES } from '@shared/constants';
import { assertSafeGitArgs, GitService } from '@main/git/git-service';

function createTempGitRepo(): string {
  const rawDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beeclaw-git-svc-'));
  const dir = fs.realpathSync(rawDir);
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'BeeClaw Test'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@beeclaw.local'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'README.md'), '# BeeClaw Test\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'chore: init'], { cwd: dir });
  return dir;
}

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkTsFiles(full));
    } else if (/\.(ts|tsx)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

describe('GitService & Red Line #1 allowlist', () => {
  const cleanupDirs: string[] = [];
  const gitService = new GitService();

  afterEach(() => {
    for (const dir of cleanupDirs.splice(0, cleanupDirs.length)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('assertSafeGitArgs rejects forbidden subcommands and dangerous flags while allowing safe local operations', () => {
    for (const args of [
      [],
      ['push', 'origin', 'main'],
      ['merge', 'feat/x'],
      ['rebase', 'main'],
      ['pull'],
      ['fetch'],
      ['reset', '--hard', 'HEAD~1'],
      ['checkout', 'main'],
      ['switch', 'main'],
      ['worktree', 'repair'],
      ['branch', '-D', '--force', 'feat/x'],
      ['commit', '-f', '-m', 'nope'],
    ]) {
      expect(() => assertSafeGitArgs(args)).toThrow(
        expect.objectContaining({ code: ERROR_CODES.ERR_VALIDATION_FAILED }),
      );
    }

    expect(() => assertSafeGitArgs(['rev-parse', '--show-toplevel'])).not.toThrow();
    expect(() => assertSafeGitArgs(['status', '--porcelain=v1', '-z'])).not.toThrow();
    expect(() => assertSafeGitArgs(['worktree', 'add', '-b', 'sa/1-x', '/tmp/wt', 'HEAD'])).not.toThrow();
    expect(() => assertSafeGitArgs(['worktree', 'remove', '--force', '/tmp/wt'])).not.toThrow();
    expect(() => assertSafeGitArgs(['diff', '--numstat', '-z', 'HEAD'])).not.toThrow();
    expect(() => assertSafeGitArgs(['add', '-A'])).not.toThrow();
    expect(() => assertSafeGitArgs(['commit', '-m', 'feat: ok'])).not.toThrow();
  });

  it('static Red Line #1 scan: only GitService invokes git binary directly in runtime src/', () => {
    const srcRoot = path.resolve(process.cwd(), 'src');
    const gitServicePath = path.resolve(srcRoot, 'main/git/git-service.ts');
    const files = walkTsFiles(srcRoot);

    for (const file of files) {
      const content = fs.readFileSync(file, 'utf8');
      if (file === gitServicePath) {
        expect(content).not.toMatch(/ALLOWED_GIT_SUBCOMMANDS\s*=\s*new Set\(\[[^\]]*?'(push|merge|rebase|pull|reset)'/);
        continue;
      }
      expect(content, `${file} must not execute git directly`).not.toMatch(
        /(execFile|execFileSync|spawn|spawnSync|exec|execSync)\s*\(\s*['"`]git['"`]/,
      );
    }
  });

  it('verifyGitRepo rejects non-git folder and detects regular & detached HEAD branches', async () => {
    const nonRepo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'beeclaw-nongit-')));
    cleanupDirs.push(nonRepo);

    await expect(gitService.verifyGitRepo(nonRepo)).rejects.toMatchObject({
      code: ERROR_CODES.ERR_NOT_GIT_REPO,
    });
    expect(await gitService.isGitRepo(nonRepo)).toBe(false);

    const repo = createTempGitRepo();
    cleanupDirs.push(repo);

    const verified = await gitService.verifyGitRepo(repo);
    expect(verified.rootPath).toBe(repo);
    expect(await gitService.getCurrentBranch(repo)).toBe('main');

    const headSha = await gitService.getHeadSha(repo);
    expect(headSha).toMatch(/^[0-9a-f]{40}$/);

    execFileSync('git', ['checkout', '--detach', 'HEAD'], { cwd: repo });
    const detachedLabel = await gitService.getCurrentBranch(repo);
    expect(detachedLabel).toBe(`detached@${headSha!.slice(0, 7)}`);
  });

  it('stageAllAndCommit surfaces pre-commit stderr as ERR_COMMIT_HOOK_FAILED and supports noVerify bypass', async () => {
    const repo = createTempGitRepo();
    cleanupDirs.push(repo);

    const hookPath = path.join(repo, '.git', 'hooks', 'pre-commit');
    fs.writeFileSync(
      hookPath,
      ['#!/bin/sh', 'echo "eslint: no-console error in src/index.ts" >&2', 'exit 1', ''].join('\n'),
      'utf8',
    );
    fs.chmodSync(hookPath, 0o755);

    fs.writeFileSync(path.join(repo, 'feature.ts'), 'export const x = 1;\n', 'utf8');

    await expect(
      gitService.stageAllAndCommit(repo, 'feat: add feature'),
    ).rejects.toMatchObject({
      code: ERROR_CODES.ERR_COMMIT_HOOK_FAILED,
      details: expect.objectContaining({
        stderr: expect.stringContaining('eslint: no-console error'),
      }),
    });

    const bypassResult = await gitService.stageAllAndCommit(repo, 'feat: bypass hook', {
      noVerify: true,
    });
    expect(bypassResult.commitSha).toMatch(/^[0-9a-f]{12}$/);

    const lastMsg = execFileSync('git', ['log', '-1', '--pretty=%s'], { cwd: repo, encoding: 'utf8' }).trim();
    expect(lastMsg).toBe('feat: bypass hook');
  });
});
