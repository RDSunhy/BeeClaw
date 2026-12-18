import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ERROR_CODES } from '@shared/constants';
import type { GuardrailDto, WorkerEventDto } from '@shared/domain';
import { DiffService, MAX_DIFF_BYTES, MAX_DIFF_LINES } from '@main/git/diff-service';
import { GitService } from '@main/git/git-service';

function createTempRepo(): { repo: string; baseSha: string } {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'beeclaw-diff-')));
  execFileSync('git', ['init', '-b', 'main'], { cwd: repo });
  execFileSync('git', ['config', 'user.name', 'BeeClaw Test'], { cwd: repo });
  execFileSync('git', ['config', 'user.email', 'test@beeclaw.local'], { cwd: repo });
  fs.writeFileSync(path.join(repo, 'app.ts'), 'const a = 1;\nconst b = 2;\n', 'utf8');
  fs.writeFileSync(path.join(repo, 'legacy.ts'), 'export const old = 1;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repo });
  execFileSync('git', ['commit', '-m', 'chore: init'], { cwd: repo });
  const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
  return { repo, baseSha };
}

describe('DiffService & PostTurnDiffScanner', () => {
  const cleanupDirs: string[] = [];
  const gitService = new GitService();
  const diffService = new DiffService(gitService);

  afterEach(() => {
    for (const dir of cleanupDirs.splice(0, cleanupDirs.length)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('computes tracked modified/deleted and untracked added files lazily', async () => {
    const { repo, baseSha } = createTempRepo();
    cleanupDirs.push(repo);

    fs.writeFileSync(path.join(repo, 'app.ts'), 'const a = 1;\nconst b = 42;\nconst c = 3;\n', 'utf8');
    fs.unlinkSync(path.join(repo, 'legacy.ts'));
    fs.writeFileSync(path.join(repo, 'new-file.ts'), 'export const added = true;\nexport const x = 2;\n', 'utf8');

    const summary = await diffService.getDiffSummary(repo, baseSha, []);
    expect(summary.baseCommitSha).toBe(baseSha);
    const byPath = new Map(summary.files.map((f) => [f.filePath, f]));

    expect(byPath.get('app.ts')).toMatchObject({ changeType: 'modified', additions: 2, deletions: 1 });
    expect(byPath.get('legacy.ts')).toMatchObject({ changeType: 'deleted', deletions: 1 });
    expect(byPath.get('new-file.ts')).toMatchObject({ changeType: 'added', additions: 2, deletions: 0 });
    expect(summary.totalAdditions).toBe(4);
    expect(summary.totalDeletions).toBe(2);

    const modContent = await diffService.getDiffFile(repo, baseSha, 'app.ts');
    expect(modContent.truncated).toBe(false);
    expect(modContent.oldText).toContain('const b = 2;');
    expect(modContent.newText).toContain('const b = 42;');
    expect(modContent.unifiedDiff).toContain('+const b = 42;');

    const addedContent = await diffService.getDiffFile(repo, baseSha, 'new-file.ts');
    expect(addedContent.truncated).toBe(false);
    expect(addedContent.oldText).toBe('');
    expect(addedContent.newText).toContain('export const added = true;');
    expect(addedContent.unifiedDiff).toContain('+export const added = true;');
  });

  it('truncates binary files and files exceeding 2000 lines or 512KB', async () => {
    const { repo, baseSha } = createTempRepo();
    cleanupDirs.push(repo);

    fs.writeFileSync(path.join(repo, 'logo.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    const manyLines = Array.from({ length: MAX_DIFF_LINES + 50 }, (_, idx) => `line-${idx}`).join('\n');
    fs.writeFileSync(path.join(repo, 'huge-lines.txt'), manyLines, 'utf8');
    fs.writeFileSync(path.join(repo, 'huge-bytes.txt'), 'a'.repeat(MAX_DIFF_BYTES + 1024), 'utf8');

    const binDiff = await diffService.getDiffFile(repo, baseSha, 'logo.bin');
    expect(binDiff.truncated).toBe(true);
    expect(binDiff.reason).toContain('二进制');

    const lineDiff = await diffService.getDiffFile(repo, baseSha, 'huge-lines.txt');
    expect(lineDiff.truncated).toBe(true);
    expect(lineDiff.reason).toContain(String(MAX_DIFF_LINES));

    const byteDiff = await diffService.getDiffFile(repo, baseSha, 'huge-bytes.txt');
    expect(byteDiff.truncated).toBe(true);
    expect(byteDiff.reason).toContain('512 KB');
  });

  it('blocks path traversal outside worktree with ERR_PATH_OUTSIDE_WORKTREE', async () => {
    const { repo, baseSha } = createTempRepo();
    cleanupDirs.push(repo);

    await expect(diffService.getDiffFile(repo, baseSha, '../secret.txt')).rejects.toMatchObject({
      code: ERROR_CODES.ERR_PATH_OUTSIDE_WORKTREE,
    });
    await expect(diffService.getDiffFile(repo, baseSha, '/etc/passwd')).rejects.toMatchObject({
      code: ERROR_CODES.ERR_PATH_OUTSIDE_WORKTREE,
    });
  });

  it('scanPostTurnViolations detects both stage command violations and changed file violations (D33)', async () => {
    const { repo, baseSha } = createTempRepo();
    cleanupDirs.push(repo);

    fs.writeFileSync(path.join(repo, '.env'), 'SECRET=123\n', 'utf8');

    const rules: GuardrailDto[] = [
      {
        id: 'g-push',
        ruleName: '禁止 Git 推送',
        patternType: 'command_regex',
        patternValue: 'git\\s+push',
        enabled: true,
        isBuiltin: true,
        projectOverrideEnabled: null,
        createdAt: new Date().toISOString(),
      },
      {
        id: 'g-env',
        ruleName: '敏感配置文件保护',
        patternType: 'path_glob',
        patternValue: '**/.env*',
        enabled: true,
        isBuiltin: true,
        projectOverrideEnabled: null,
        createdAt: new Date().toISOString(),
      },
    ];

    const stageEvents: WorkerEventDto[] = [
      {
        id: 1,
        requirementId: 1,
        stageId: 'stg-1',
        eventType: 'command',
        payload: { command: 'git push origin main' },
        createdAt: new Date().toISOString(),
      },
    ];

    const violations = await diffService.scanPostTurnViolations({
      rules,
      roleAccessMode: 'write',
      allowWorkerNetwork: false,
      worktreePath: repo,
      baseCommitSha: baseSha,
      stageEvents,
    });

    expect(violations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'command',
          ruleId: 'g-push',
          target: 'git push origin main',
        }),
        expect.objectContaining({
          kind: 'file',
          ruleId: 'g-env',
          target: '.env',
        }),
      ]),
    );

    const readonlyViolations = await diffService.scanPostTurnViolations({
      rules,
      roleAccessMode: 'read-only',
      allowWorkerNetwork: false,
      worktreePath: repo,
      baseCommitSha: baseSha,
      stageEvents,
    });
    expect(readonlyViolations.some((item) => item.kind === 'file' && item.ruleId === 'readonly-role-write')).toBe(false);
    expect(readonlyViolations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ ruleId: 'readonly-role-write', kind: 'command' }),
      ]),
    );
  });

  it('parses pure rename, rename + minor edit, rename + heavy rewrite, and committed rename without empty or duplicate ghost entries', async () => {
    const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'beeclaw-rename-')));
    cleanupDirs.push(repo);
    execFileSync('git', ['init', '-b', 'main'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'BeeClaw Test'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'test@beeclaw.local'], { cwd: repo });

    fs.writeFileSync(
      path.join(repo, 'pure-old.ts'),
      ['export const one = 1;', 'export const two = 2;', 'export const three = 3;', ''].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'minor-old.ts'),
      [
        'export const line1 = 1;',
        'export const line2 = 2;',
        'export const line3 = 3;',
        'export const line4 = 4;',
        'export const line5 = 5;',
        '',
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(repo, 'heavy-old.ts'),
      ['const alpha = 1;', 'const beta = 2;', 'const gamma = 3;', ''].join('\n'),
      'utf8',
    );
    execFileSync('git', ['add', '.'], { cwd: repo });
    execFileSync('git', ['commit', '-m', 'chore: init rename fixtures'], { cwd: repo });
    const baseSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();

    // 1. Pure rename (0 additions, 0 deletions)
    execFileSync('git', ['mv', 'pure-old.ts', 'pure-new.ts'], { cwd: repo });
    let summary = await diffService.getDiffSummary(repo, baseSha, []);
    expect(summary.files).toHaveLength(1);
    expect(summary.files[0]).toMatchObject({
      filePath: 'pure-new.ts',
      changeType: 'renamed',
      additions: 0,
      deletions: 0,
    });
    expect(summary.files.some((f) => f.filePath === '')).toBe(false);

    // 2. Committed pure rename (clean working tree) still reports renamed with zero ghost entries
    execFileSync('git', ['commit', '-m', 'refactor: pure rename'], { cwd: repo });
    summary = await diffService.getDiffSummary(repo, baseSha, []);
    expect(summary.files).toHaveLength(1);
    expect(summary.files[0]).toMatchObject({
      filePath: 'pure-new.ts',
      changeType: 'renamed',
      additions: 0,
      deletions: 0,
    });

    // 3. Staged rename + minor edit (above similarity threshold)
    execFileSync('git', ['mv', 'minor-old.ts', 'minor-new.ts'], { cwd: repo });
    fs.writeFileSync(
      path.join(repo, 'minor-new.ts'),
      [
        'export const line1 = 1;',
        'export const line2 = 22;',
        'export const line3 = 3;',
        'export const line4 = 4;',
        'export const line5 = 5;',
        'export const line6 = 6;',
        '',
      ].join('\n'),
      'utf8',
    );

    // 4. Staged rename + heavy rewrite (RM in status, unpaired A/D in git diff --numstat)
    execFileSync('git', ['mv', 'heavy-old.ts', 'heavy-new.ts'], { cwd: repo });
    fs.writeFileSync(
      path.join(repo, 'heavy-new.ts'),
      [
        'export function completelyRewritten1() { return 1; }',
        'export function completelyRewritten2() { return 2; }',
        'export function completelyRewritten3() { return 3; }',
        'export function completelyRewritten4() { return 4; }',
        'export function completelyRewritten5() { return 5; }',
        'export function completelyRewritten6() { return 6; }',
        'export function completelyRewritten7() { return 7; }',
        '',
      ].join('\n'),
      'utf8',
    );

    const combined = await diffService.getDiffSummary(repo, baseSha, []);
    expect(combined.files.map((f) => f.filePath)).toEqual([
      'heavy-new.ts',
      'minor-new.ts',
      'pure-new.ts',
    ]);
    expect(combined.files.find((f) => f.filePath === 'heavy-new.ts')).toMatchObject({
      changeType: 'renamed',
      additions: 7,
      deletions: 3,
    });
    expect(combined.files.find((f) => f.filePath === 'minor-new.ts')).toMatchObject({
      changeType: 'renamed',
      additions: 2,
      deletions: 1,
    });
    expect(combined.totalAdditions).toBe(9);
    expect(combined.totalDeletions).toBe(4);
  });

  it('keeps zero violations for read-only turns on pre-existing dev dirty files and flags actual read-only mutations', async () => {
    const { repo, baseSha } = createTempRepo();
    cleanupDirs.push(repo);

    // Pre-existing dirty & untracked files left by role-dev before role-review runs
    fs.writeFileSync(path.join(repo, 'app.ts'), 'const a = 42;\n', 'utf8');
    fs.writeFileSync(path.join(repo, 'new-feature.ts'), 'export const feat = true;\n', 'utf8');
    await gitService.markIntentToAddAll(repo);

    const preFingerprint = await diffService.captureWorkingTreeFingerprint(repo);
    expect(preFingerprint).not.toBeNull();

    // 1. Clean read-only turn: post fingerprint equals pre fingerprint -> 0 violations
    const postClean = await diffService.captureWorkingTreeFingerprint(repo);
    expect(Array.from(postClean!.entries())).toEqual(Array.from(preFingerprint!.entries()));

    const cleanViolations = await diffService.scanPostTurnViolations({
      rules: [],
      roleAccessMode: 'read-only',
      allowWorkerNetwork: true,
      worktreePath: repo,
      baseCommitSha: baseSha,
      stageEvents: [],
      readonlyMutatedFiles: [],
    });
    expect(cleanViolations).toEqual([]);

    // 2. Read-only turn illegally touches a file -> fingerprint delta catches exact file
    fs.writeFileSync(path.join(repo, 'new-feature.ts'), 'export const feat = false;\n', 'utf8');
    const postDirty = await diffService.captureWorkingTreeFingerprint(repo);
    const mutated: string[] = [];
    for (const [rel, digest] of postDirty!.entries()) {
      if (preFingerprint!.get(rel) !== digest) {
        mutated.push(rel);
      }
    }
    expect(mutated).toEqual(['new-feature.ts']);

    const dirtyViolations = await diffService.scanPostTurnViolations({
      rules: [],
      roleAccessMode: 'read-only',
      allowWorkerNetwork: true,
      worktreePath: repo,
      baseCommitSha: baseSha,
      stageEvents: [],
      readonlyMutatedFiles: mutated,
    });
    expect(dirtyViolations).toEqual([
      {
        kind: 'file',
        ruleId: 'readonly-role-write',
        ruleName: '只读角色禁止修改仓库文件',
        target: 'new-feature.ts',
      },
    ]);
  });
});
