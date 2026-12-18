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

function initTempGitRepo(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'BeeClaw Backup E2E'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'backup-e2e@beeclaw.local'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'README.md'), '# Backup E2E\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: dir });
  execFileSync('git', ['commit', '-m', 'chore: init'], { cwd: dir });
  return dir;
}

async function launchApp(userDataDir: string): Promise<{
  app: ElectronApplication;
  page: Page;
}> {
  const mainEntry = path.resolve(process.cwd(), 'out/main/index.js');
  const app = await electron.launch({
    args: [mainEntry],
    env: {
      ...process.env,
      BEECLAW_USER_DATA_DIR: userDataDir,
      BEECLAW_FAST_MOCK: '1',
      NODE_ENV: 'production',
    },
  });
  const page = await app.firstWindow();
  await page.waitForLoadState('domcontentloaded');
  return { app, page };
}

test.describe('Phase 3 Global Backup Export, Active-Task Gate & Overwrite Recovery E2E', () => {
  test('blocks overwrite during active H1 task, unblocks via pause-all-projects, creates rollback snapshot, and preserves local project history', async () => {
    test.setTimeout(90_000);
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'beeclaw-e2e-bkp-'));
    const userDataDir = path.join(tmpRoot, 'userData');
    const repoA = initTempGitRepo('beeclaw-bkp-a-');
    const repoB = initTempGitRepo('beeclaw-bkp-b-');
    const backupFile = path.join(tmpRoot, 'team-config.beeclaw-backup.json');
    let app: ElectronApplication | null = null;

    try {
      const launched = await launchApp(userDataDir);
      app = launched.app;
      const { page } = launched;

      await expect(page.getByTestId('composer-textarea')).toBeVisible({ timeout: 15_000 });

      // 1. Setup MockAdapter + roles + two projects, then export global backup with routerNickname = '小蜂备份原名'
      await page.evaluate(
        async ({ pA, pB, outPath }) => {
          const api = (globalThis as unknown as WindowWithBeeclaw).beeclaw;
          await api.updateSettings({
            routerEngine: 'mock',
            routerModel: 'mock-router',
            routerNickname: '小蜂备份原名',
            dispatchConfirmMode: 'auto',
          });
          await api.importPresetRoles();
          const rolesRes = await api.listRoles();
          if (!rolesRes.ok) throw new Error('listRoles failed');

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

          await api.registerProjectPath({ rootPath: pB });
          const regA = await api.registerProjectPath({ rootPath: pA });
          if (!regA.ok) throw new Error('registerProjectPath A failed');
          await api.updateProject({
            projectId: regA.data.id,
            enabledRoleIds: enabledIds,
          });

          const exp = await api.exportBackup({ filePath: outPath });
          if (!exp.ok || !exp.data) {
            throw new Error('exportBackup failed');
          }

          // Mutate local setting so we can verify overwrite restores it
          await api.updateSettings({ routerNickname: '本地改动昵称' });
        },
        { pA: repoA, pB: repoB, outPath: backupFile },
      );

      expect(fs.existsSync(backupFile)).toBe(true);
      await page.reload();
      await expect(page.getByTestId('composer-textarea')).toBeVisible({ timeout: 15_000 });

      // 2. Start H1 guardrail task in Project A so app-wide blocking count > 0
      await page.getByTestId('composer-textarea').fill('安装依赖 guardrail_block_h1');
      await page.getByTestId('btn-send-chat').click();
      await page.getByTestId('topbar-workbench-toggle').click();
      await expect(page.getByTestId('task-card-1')).toContainText('高危拦截', { timeout: 25_000 });
      await page.getByTestId('drawer-close-btn').click();

      // 3. Open Settings -> General -> import backup via mocked open dialog -> blocked by active gate banner
      await page.getByTestId('topbar-settings-btn').click();
      await page.getByTestId('settings-nav-general').click();

      await app.evaluate(async ({ dialog }, targetFile) => {
        dialog.showOpenDialog = async () => ({
          canceled: false,
          filePaths: [targetFile],
        });
      }, backupFile);

      await page.getByTestId('settings-import-backup-btn').click();
      await expect(page.getByTestId('backup-active-gate-banner')).toBeVisible({ timeout: 10_000 });
      await expect(page.getByTestId('backup-apply-overwrite-btn')).toBeDisabled();

      // 4. Pause all active tasks across projects -> overwrite becomes enabled -> apply overwrite
      await page.getByRole('button', { name: '一键暂停全部项目活跃任务' }).click();
      await expect(page.getByTestId('backup-active-gate-banner')).toHaveCount(0, {
        timeout: 10_000,
      });
      await expect(page.getByTestId('backup-apply-overwrite-btn')).toBeEnabled();

      await page.getByTestId('backup-apply-overwrite-btn').click();
      await expect(page.getByTestId('backup-apply-overwrite-btn')).toHaveCount(0, {
        timeout: 10_000,
      });

      // 5. Verify restored setting, rollback snapshot on disk, and preserved local projects & requirement
      const checkAfter = await page.evaluate(async () => {
        const api = (globalThis as unknown as WindowWithBeeclaw).beeclaw;
        const boot = await api.bootstrap();
        if (!boot.ok) throw new Error('bootstrap after overwrite failed');
        return {
          routerNickname: boot.data.settings.routerNickname,
          projectsCount: boot.data.projects.length,
        };
      });

      expect(checkAfter.routerNickname).toBe('小蜂备份原名');
      expect(checkAfter.projectsCount).toBe(2);

      const backupsDir = path.join(userDataDir, 'backups');
      const snapshotFiles = fs
        .readdirSync(backupsDir)
        .filter((f) => f.startsWith('auto-before-import-') && f.endsWith('.beeclaw-backup.json'));
      expect(snapshotFiles.length).toBeGreaterThanOrEqual(1);

      await page.getByTestId('settings-back-btn').click();
      await page.getByTestId('topbar-workbench-toggle').click();
      await expect(page.getByTestId('task-card-1')).toBeVisible({ timeout: 10_000 });
    } finally {
      if (app) {
        await app.close().catch(() => {});
      }
      fs.rmSync(repoA, { recursive: true, force: true });
      fs.rmSync(repoB, { recursive: true, force: true });
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
