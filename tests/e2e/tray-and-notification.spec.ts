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
import { IPC_EVENTS, type BeeclawApi } from '../../src/shared/ipc';

interface WindowWithBeeclaw {
  beeclaw: BeeclawApi;
}

function initTempGitRepo(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'beeclaw-tray-repo-')));
  execFileSync('git', ['init', '-b', 'main'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'BeeClaw Tray E2E'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'tray-e2e@beeclaw.local'], { cwd: dir });
  fs.writeFileSync(path.join(dir, 'README.md'), '# Tray E2E\n', 'utf8');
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

test.describe('Phase 3 Tray Minimize, Notification Navigation & 3-Channel JSONL Logs E2E', () => {
  test('hides window to tray on close, restores & navigates on notification click, checks updater fallback, and writes 3-channel JSONL logs', async () => {
    test.setTimeout(90_000);
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'beeclaw-e2e-tray-'));
    const userDataDir = path.join(tmpRoot, 'userData');
    const repoDir = initTempGitRepo();
    let app: ElectronApplication | null = null;

    try {
      const launched = await launchApp(userDataDir);
      app = launched.app;
      const { page } = launched;

      await expect(page.getByTestId('composer-textarea')).toBeVisible({ timeout: 15_000 });

      const setupInfo = await page.evaluate(async (rootPath) => {
        const api = (globalThis as unknown as WindowWithBeeclaw).beeclaw;
        await api.updateSettings({
          routerEngine: 'mock',
          routerModel: 'mock-router',
          closeBehavior: 'tray',
          notifyAll: true,
          dispatchConfirmMode: 'auto',
        });
        const reg = await api.registerProjectPath({ rootPath });
        if (!reg.ok) throw new Error(reg.error.message);

        await api.importPresetRoles();
        const rolesRes = await api.listRoles();
        if (!rolesRes.ok) throw new Error('listRoles failed');
        const enabledIds: string[] = [];
        for (const r of rolesRes.data) {
          enabledIds.push(r.id);
          await api.upsertRole({
            id: r.id,
            name: r.name,
            enabled: true,
            nicknames: r.nicknames,
            description: r.description,
            engine: 'mock',
            model: 'mock-worker',
            reasoningEffort: r.reasoningEffort,
            accessMode: r.accessMode,
            concurrencyLimit: r.concurrencyLimit,
            flowMode: r.flowMode,
            guideMarkdown: r.guideMarkdown,
            sortOrder: r.sortOrder,
          });
        }
        await api.updateProject({
          projectId: reg.data.id,
          enabledRoleIds: enabledIds,
        });
        const sessRes = await api.listSessions({ projectId: reg.data.id });
        return {
          projectId: reg.data.id,
          sessionId: sessRes.ok ? sessRes.data[0].id : '',
        };
      }, repoDir);

      await page.reload();
      await expect(page.getByTestId('composer-textarea')).toBeVisible({ timeout: 15_000 });

      // 1. Run happy_relay to generate app, router, and worker log channels
      await page.getByTestId('composer-textarea').fill('happy_relay');
      await page.getByTestId('btn-send-chat').click();
      await page.getByTestId('topbar-workbench-toggle').click();
      await expect(page.getByTestId('task-card-1')).toContainText('最终待验收', {
        timeout: 25_000,
      });
      await page.getByTestId('drawer-close-btn').click();

      // 2. Open Settings -> General & Guardrails -> test updater check & openLogsDir
      await page.getByTestId('topbar-settings-btn').click();
      await page.getByTestId('settings-nav-general').click();
      await expect(page.getByTestId('updater-check-btn')).toBeVisible();
      await page.getByTestId('settings-nav-guardrails').click();
      await expect(page.getByTestId('settings-open-logs-btn')).toBeVisible();

      // Stub shell.openPath so Finder does not pop open during automated test
      await app.evaluate(({ shell }) => {
        shell.openPath = async () => '';
      });
      const openDirRes = await page.evaluate(async () => {
        const api = (globalThis as unknown as WindowWithBeeclaw).beeclaw;
        return api.openLogsDir();
      });
      expect(openDirRes.ok).toBe(true);

      // 3. Closing window with closeBehavior === 'tray' hides window without quitting app
      const windowStateAfterClose = await app.evaluate(({ BrowserWindow }) => {
        const win = BrowserWindow.getAllWindows()[0];
        win.close();
        return {
          windowCount: BrowserWindow.getAllWindows().length,
          isVisible: win.isVisible(),
        };
      });
      expect(windowStateAfterClose.windowCount).toBe(1);
      expect(windowStateAfterClose.isVisible).toBe(false);

      // 4. Simulate notification click restoration & navigation -> closes Settings & opens #1 drawer
      await app.evaluate(
        ({ BrowserWindow }, payload) => {
          const win = BrowserWindow.getAllWindows()[0];
          win.show();
          win.webContents.send(payload.channel, payload.event);
        },
        {
          channel: IPC_EVENTS.NAVIGATE_TO_REQUIREMENT,
          event: {
            projectId: setupInfo.projectId,
            sessionId: setupInfo.sessionId,
            requirementId: 1,
          },
        },
      );

      await expect(page.getByTestId('requirement-drawer')).toBeVisible({ timeout: 10_000 });
      await expect(page.getByTestId('requirement-drawer')).toContainText('happy_relay');

      // 5. Verify 3-channel JSONL log files exist in <userDataDir>/logs and contain valid JSONL
      const logsDir = path.join(userDataDir, 'logs');
      const rootLogs = fs.readdirSync(logsDir);
      const workerLogs = fs.readdirSync(path.join(logsDir, 'workers'));

      expect(rootLogs.some((f) => /^app-\d{4}-\d{2}-\d{2}\.log$/.test(f))).toBe(true);
      expect(rootLogs.some((f) => /^router-\d{4}-\d{2}-\d{2}\.log$/.test(f))).toBe(true);
      expect(workerLogs.some((f) => /^req-1-.*\.log$/.test(f))).toBe(true);

      for (const file of rootLogs.filter((f) => f.endsWith('.log'))) {
        const lines = fs
          .readFileSync(path.join(logsDir, file), 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean);
        expect(lines.length).toBeGreaterThan(0);
        for (const line of lines) {
          expect(() => JSON.parse(line)).not.toThrow();
        }
      }
    } finally {
      if (app) {
        await app.close().catch(() => {});
      }
      fs.rmSync(repoDir, { recursive: true, force: true });
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
