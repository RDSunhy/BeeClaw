import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  _electron as electron,
  expect,
  test,
  type ElectronApplication,
  type Page,
} from '@playwright/test';
import type { BeeclawApi } from '../../src/shared/ipc';

interface WindowWithBeeclaw {
  beeclaw: BeeclawApi;
}

function initTempGitRepo(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'beeclaw-e2e-p2-repo-')));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'BeeClaw E2E'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'e2e@beeclaw.local'], { cwd: dir });
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'README.md'), '# BeeClaw Phase 2 E2E\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'chore: initial commit'], { cwd: dir });
  return dir;
}

async function launchApp(): Promise<{
  app: ElectronApplication;
  page: Page;
  cleanup: () => Promise<void>;
}> {
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beeclaw-e2e-p2-user-'));
  const mainEntry = path.resolve(process.cwd(), 'out/main/index.js');

  const app = await electron.launch({
    args: [mainEntry],
    env: {
      ...process.env,
      BEECLAW_USER_DATA_DIR: userDataDir,
      NODE_ENV: 'production',
    },
  });

  const page = await app.firstWindow();
  await page.waitForLoadState('domcontentloaded');

  return {
    app,
    page,
    cleanup: async () => {
      await app.close().catch(() => {});
      fs.rmSync(userDataDir, { recursive: true, force: true });
    },
  };
}

test.describe('Phase 2 Real Worktree, HeadWatcher, Diff & Commit Hook Failure Recovery E2E', () => {
  test('syncs base branch, creates real worktree, views real diff, recovers from pre-commit hook fail, isolates base branch, and cleans up worktree', async () => {
    test.setTimeout(90_000);
    const repoDir = initTempGitRepo();
    const { page, cleanup } = await launchApp();

    try {
      await expect(page.getByTestId('composer-textarea')).toBeVisible({ timeout: 15_000 });

      // 1. Setup MockAdapter Router, real temp git repo, and enabled Dev/Test roles
      const setupInfo = await page.evaluate(async (rootPath) => {
        const api = (globalThis as unknown as WindowWithBeeclaw).beeclaw;
        await api.updateSettings({
          routerEngine: 'mock',
          routerModel: 'mock-router',
          routerNickname: '小蜂',
          defaultEditor: 'VS Code',
          dispatchConfirmMode: 'auto',
        });

        const reg = await api.registerProjectPath({ rootPath });
        if (!reg.ok) {
          throw new Error(`registerProjectPath failed: ${reg.error.message}`);
        }

        await api.importPresetRoles();
        const rolesRes = await api.listRoles();
        if (!rolesRes.ok) {
          throw new Error('listRoles failed');
        }

        const enabledIds: string[] = [];
        for (const role of rolesRes.data) {
          enabledIds.push(role.id);
          await api.upsertRole({
            id: role.id,
            name: role.name,
            enabled: true,
            nicknames: role.nicknames,
            description: role.description,
            engine: 'mock',
            model: 'mock-worker',
            reasoningEffort: role.reasoningEffort,
            accessMode: role.accessMode,
            concurrencyLimit: role.concurrencyLimit,
            flowMode: role.flowMode,
            guideMarkdown: role.guideMarkdown,
            sortOrder: role.sortOrder,
          });
        }

        await api.updateProject({
          projectId: reg.data.id,
          defaultWorkspaceMode: 'worktree',
          enabledRoleIds: enabledIds,
        });

        const sessRes = await api.listSessions({ projectId: reg.data.id });
        const firstSessionId = sessRes.ok ? sessRes.data[0]?.id : undefined;
        if (!firstSessionId) {
          throw new Error('Default session missing after registerProjectPath');
        }

        return {
          projectId: reg.data.id,
          sessionId: firstSessionId,
        };
      }, repoDir);

      await page.reload();
      await expect(page.getByTestId('topbar-project-btn')).toContainText('main', {
        timeout: 15_000,
      });

      // 2. External git checkout updates topbar baseBranch via HeadWatcher without reload
      execFileSync('git', ['checkout', '-b', 'feat/base-sync'], { cwd: repoDir });
      await expect(page.getByTestId('topbar-project-btn')).toContainText('feat/base-sync', {
        timeout: 10_000,
      });

      // 3. Install failing pre-commit hook on repo (shared by all worktrees)
      const hookPath = path.join(repoDir, '.git', 'hooks', 'pre-commit');
      fs.writeFileSync(
        hookPath,
        ['#!/bin/sh', 'echo "PRE_COMMIT_GUARD_FAIL: forbid console.log" >&2', 'exit 1', ''].join('\n'),
        'utf8',
      );
      fs.chmodSync(hookPath, 0o755);

      // 4. Send happy_relay -> wait until task-card-1 reaches final review
      await page.getByTestId('composer-textarea').fill('happy_relay');
      await page.getByTestId('btn-send-chat').click();

      await page.getByTestId('topbar-workbench-toggle').click();
      const card = page.getByTestId('task-card-1');
      await expect(card).toContainText('最终待验收', { timeout: 25_000 });

      // 5. Verify real worktree & branch were created on disk and write a real file change
      const reqInfo = await page.evaluate(async ({ projectId, sessionId }) => {
        const api = (globalThis as unknown as WindowWithBeeclaw).beeclaw;
        const res = await api.getRequirementDetail({ projectId, sessionId, reqId: 1 });
        if (!res.ok) throw new Error(res.error.message);
        return {
          branchName: res.data.requirement.branchName,
          worktreePath: res.data.requirement.worktreePath,
        };
      }, setupInfo);

      expect(reqInfo.branchName).toMatch(/^sa\/1-/);
      expect(reqInfo.worktreePath).toBeTruthy();
      expect(fs.existsSync(reqInfo.worktreePath!)).toBe(true);

      fs.mkdirSync(path.join(reqInfo.worktreePath!, 'src'), { recursive: true });
      fs.writeFileSync(
        path.join(reqInfo.worktreePath!, 'src', 'real-change.ts'),
        'export const phase2Verified = true;\n',
        'utf8',
      );

      // 6. Open drawer -> 代码 Diff -> assert DiffViewerModal opens with real file change
      await card.click();
      await expect(page.getByTestId('requirement-drawer')).toBeVisible();
      await page.getByTestId('drawer-view-diff-btn').click();
      await expect(page.getByTestId('diff-viewer-modal')).toBeVisible();
      await expect(page.getByTestId('diff-viewer-body')).toContainText('src/real-change.ts', {
        timeout: 10_000,
      });
      await page.getByTestId('diff-viewer-close-btn').click();
      await expect(page.getByTestId('diff-viewer-modal')).toHaveCount(0);

      // 7. Submit commit -> pre-commit fails -> verify stderr & all 3 recovery exits
      await page.getByTestId('drawer-commit-final-btn').click();
      await page.getByTestId('commit-message-input').fill('feat: real worktree commit');
      await page.getByTestId('commit-submit-btn').click();

      await expect(page.getByTestId('commit-hook-stderr')).toContainText('PRE_COMMIT_GUARD_FAIL', {
        timeout: 10_000,
      });
      await expect(page.getByTestId('commit-auto-fix-btn')).toBeVisible();
      await expect(page.getByTestId('commit-no-verify-btn')).toBeVisible();
      await expect(page.getByTestId('commit-open-editor-btn')).toBeVisible();

      // 8. Click Exit 1 ("打回给执行角色修复") -> closes modal, re-runs Worker via direct rework -> returns to 最终待验收
      await page.getByTestId('commit-auto-fix-btn').click();
      await expect(page.getByTestId('commit-hook-stderr')).not.toBeVisible();
      await expect(page.getByTestId('requirement-drawer')).toContainText('最终待验收', {
        timeout: 25_000,
      });

      // 9. Re-open commit modal -> hook still active -> use Exit 2 (--no-verify bypass) -> completes
      await page.getByTestId('drawer-commit-final-btn').click();
      await page.getByTestId('commit-message-input').fill('feat: commit after rework bypass');
      await page.getByTestId('commit-submit-btn').click();
      await expect(page.getByTestId('commit-hook-stderr')).toContainText('PRE_COMMIT_GUARD_FAIL', {
        timeout: 10_000,
      });

      await page.getByTestId('commit-no-verify-btn').click();
      await expect(page.getByTestId('requirement-drawer')).toContainText('已完成', {
        timeout: 15_000,
      });
      await page.getByTestId('workbench-back-btn').click();
      await expect(page.getByRole('button', { name: '已完成 (1)' })).toBeVisible({
        timeout: 10_000,
      });
      await page.getByTestId('drawer-close-btn').click();

      // 10. Verify Git isolation: base branch untouched (1 commit), task branch received the new commit (2 commits)
      const baseCommitCount = execFileSync(
        'git',
        ['rev-list', '--count', 'feat/base-sync'],
        { cwd: repoDir, encoding: 'utf8' },
      ).trim();
      expect(baseCommitCount).toBe('1');

      const taskCommitCount = execFileSync(
        'git',
        ['rev-list', '--count', reqInfo.branchName!],
        { cwd: repoDir, encoding: 'utf8' },
      ).trim();
      expect(taskCommitCount).toBe('2');

      const latestTaskMsg = execFileSync(
        'git',
        ['log', '-1', '--pretty=%s', reqInfo.branchName!],
        { cwd: repoDir, encoding: 'utf8' },
      ).trim();
      expect(latestTaskMsg).toBe('feat: commit after rework bypass');

      // 11. Settings -> 记忆与工作区: verifies real disk size and removes completed worktree cleanly
      await page.getByTestId('topbar-settings-btn').click();
      await page.getByTestId('settings-nav-project-assets').click();
      const wtRow = page.getByTestId('worktree-row-1');
      await expect(wtRow).toBeVisible({ timeout: 10_000 });
      await expect(wtRow).not.toContainText('0 B');

      await page.getByTestId('worktree-remove-btn-1').click();
      await expect(page.getByTestId('worktree-row-1')).toHaveCount(0, { timeout: 10_000 });
      expect(fs.existsSync(reqInfo.worktreePath!)).toBe(false);
    } finally {
      await cleanup();
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });
});
