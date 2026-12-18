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

declare const window: {
  beeclaw: BeeclawApi;
};

function initTempGitRepo(baseDir: string, name: string): string {
  const repoPath = path.join(baseDir, name);
  fs.mkdirSync(repoPath, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoPath });
  execFileSync('git', ['config', 'user.email', 'test@beeclaw.local'], { cwd: repoPath });
  execFileSync('git', ['config', 'user.name', 'BeeClaw V112'], { cwd: repoPath });
  fs.writeFileSync(path.join(repoPath, 'index.ts'), 'export const app = "v1.1.2";\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: repoPath });
  execFileSync('git', ['commit', '-m', 'chore: init'], { cwd: repoPath });
  return fs.realpathSync(repoPath);
}

async function launchApp(
  userDataDir: string,
): Promise<{ app: ElectronApplication; page: Page; pageErrors: string[] }> {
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
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err.message));
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      pageErrors.push(msg.text());
    }
  });
  await page.waitForLoadState('domcontentloaded');
  await expect(page.getByTestId('composer-textarea')).toBeVisible({ timeout: 15_000 });
  return { app, page, pageErrors };
}

test.describe('BeeClaw v1.1.2 Rich Markdown, Live Sidebar, Integrated Top Dock & Font Seekbar', () => {
  test('verifies V11.2-01 CARD-13 markdown+fold+doc, V11.2-02 2-row live sidebar, V11.2-03 integrated hover popover, and V11.2-04 80-150% Seekbar', async () => {
    test.setTimeout(90_000);
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'beeclaw-v112-e2e-'));
    const userDataDir = path.join(tmpRoot, 'userData');
    const repoDir = initTempGitRepo(tmpRoot, 'v112-demo');

    let app: ElectronApplication | null = null;
    try {
      const launched = await launchApp(userDataDir);
      app = launched.app;
      const { page, pageErrors } = launched;

      const setup = await page.evaluate(async (rootPath) => {
        await window.beeclaw.updateSettings({
          routerEngine: 'mock',
          routerModel: 'mock-router',
          routerNickname: '指挥官',
          dispatchConfirmMode: 'auto',
        });
        const rolesRes = await window.beeclaw.importPresetRoles();
        if (rolesRes.ok) {
          for (const role of rolesRes.data) {
            await window.beeclaw.upsertRole({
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
              deliverableFormat: role.deliverableFormat,
              guideMarkdown: role.guideMarkdown,
              routable: role.routable,
              scopeSummary: role.scopeSummary,
              notScopeSummary: role.notScopeSummary,
              sortOrder: role.sortOrder,
            });
          }
        }
        const projRes = await window.beeclaw.registerProjectPath({ rootPath });
        if (!projRes.ok) throw new Error(projRes.error.message);
        await window.beeclaw.updateProject({
          projectId: projRes.data.id,
          enabledRoleIds: ['role-dev', 'role-review'],
        });
        const sessRes = await window.beeclaw.listSessions({ projectId: projRes.data.id });
        const sess2Res = await window.beeclaw.createSession({
          projectId: projRes.data.id,
          title: '后台空闲会话',
        });
        return {
          projectId: projRes.data.id,
          sessionId: sessRes.ok ? sessRes.data[0].id : '',
          session2Id: sess2Res.ok ? sess2Res.data.id : '',
        };
      }, repoDir);

      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect(page.getByTestId('composer-textarea')).toBeVisible({ timeout: 15_000 });

      // V11.2-04: Seekbar 80%-150%, keyboard ⌘+/⌘-/⌘0, persistence on reload
      await page.getByTestId('topbar-settings-btn').click();
      await page.getByTestId('settings-nav-general').click();
      await expect(page.getByTestId('settings-font-scale-control')).toBeVisible();
      await expect(page.getByTestId('settings-font-scale-value')).toHaveText('100%');
      await expect(page.getByTestId('settings-font-scale-reset')).toBeDisabled();

      // Click 125% mark & verify live DOM update
      await page.getByTestId('settings-font-scale-mark-125').click();
      await expect(page.getByTestId('settings-font-scale-value')).toHaveText('125%');
      await expect(page.locator('html')).toHaveAttribute('data-scale', '125');
      await expect(page.getByTestId('settings-font-scale-reset')).toBeEnabled();

      // Drag/change slider to 1.35 (135%)
      const slider = page.getByTestId('settings-font-scale-slider');
      await slider.fill('1.35');
      await slider.dispatchEvent('pointerup');
      await expect(page.getByTestId('settings-font-scale-value')).toHaveText('135%');
      await expect(page.locator('html')).toHaveAttribute('data-scale', '135');

      // Keyboard ⌘+ -> 140%, ⌘- -> 135%, ⌘0 -> 100%
      const modPlus = process.platform === 'darwin' ? 'Meta+=' : 'Control+=';
      const modMinus = process.platform === 'darwin' ? 'Meta+-' : 'Control+-';
      const modZero = process.platform === 'darwin' ? 'Meta+0' : 'Control+0';
      await page.keyboard.press(modPlus);
      await expect(page.locator('html')).toHaveAttribute('data-scale', '140');
      await page.keyboard.press(modMinus);
      await expect(page.locator('html')).toHaveAttribute('data-scale', '135');
      await page.getByTestId('settings-back-btn').click();

      // Reload verifies 135% persisted across reload
      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect(page.locator('html')).toHaveAttribute('data-scale', '135');
      await page.keyboard.press(modZero);
      await expect(page.locator('html')).toHaveAttribute('data-scale', '100');

      // V11.2-02 & V11.2-03: Switch to first session, run worker_decision, check sidebar 2-row live status & integrated top dock hover popover without chat layout shift
      await page.getByTestId(`session-item-${setup.sessionId}`).click();
      await page.getByTestId('composer-textarea').fill('请执行 worker_decision 确定导出格式');
      await page.getByTestId('btn-send-chat').click();

      await expect(page.getByTestId('card-05-full-1')).toBeVisible({ timeout: 15_000 });
      await expect(page.getByTestId(`session-status-${setup.sessionId}`)).toContainText('1 待处理');

      // Switch to background session 2 and verify session 1 still shows live badge in sidebar
      await page.getByTestId(`session-item-${setup.session2Id}`).click();
      await expect(page.getByTestId('live-running-dock')).toHaveCount(0);
      await expect(page.getByTestId(`session-status-${setup.sessionId}`)).toContainText('1 待处理');

      // Switch back to session 1: test integrated hover popover doesn't resize chat stream
      await page.getByTestId(`session-item-${setup.sessionId}`).click();
      const dock = page.getByTestId('live-running-dock');
      await expect(dock).toBeVisible();
      const streamBoxBefore = await page.getByTestId('chat-stream').boundingBox();
      await page.getByTestId('live-dock-trigger').hover();
      await expect(page.getByTestId('live-dock-popover')).toBeVisible({ timeout: 3_000 });
      const streamBoxAfter = await page.getByTestId('chat-stream').boundingBox();
      expect(streamBoxAfter?.height).toBe(streamBoxBefore?.height);

      // Clicking row in hover popover jumps to drawer stage
      await page.getByTestId('live-dock-row-1').click();
      await expect(page.getByTestId('requirement-drawer')).toBeVisible();
      await page.getByTestId('drawer-close-btn').click();

      // Resolve decision to complete #1 and check sidebar updates to review/completed
      await page.getByTestId('card-05-full-1').getByRole('button', { name: '提交选择' }).click();
      await expect(page.getByTestId(`session-status-${setup.sessionId}`)).toContainText(
        '1 待验收',
        { timeout: 20_000 },
      );

      // V11.2-01: Real readonly review-only failure -> CARD-13 renders Markdown (no 0-round wording) & [阅读文档] opens DocumentViewerModal
      await page.evaluate(async (projectId) => {
        await window.beeclaw.updateProject({
          projectId,
          enabledRoleIds: ['role-review'],
        });
      }, setup.projectId);
      await page.getByTestId('composer-textarea').fill('@代码审核员 请执行 review_rework_once');
      await page.getByTestId('btn-send-chat').click();

      const blockedCard = page.getByTestId('card-13-2');
      await expect(blockedCard).toBeVisible({ timeout: 20_000 });
      await expect(blockedCard).not.toContainText('0 轮');
      await expect(blockedCard).toContainText('无可自动返工的开发阶段');

      const reasonBox = page.getByTestId('card-13-reason-2');
      await expect(reasonBox.locator('strong')).toContainText('major');
      await expect(reasonBox.locator('code')).toContainText('src/export-csv.ts:12');

      const toggleBtn = page.getByTestId('card-13-toggle-expand-2');
      if ((await toggleBtn.count()) > 0) {
        await toggleBtn.click();
        await expect(toggleBtn).toContainText('收起');
      }

      await page.getByTestId('card-13-read-doc-2').click();
      await expect(page.getByTestId('document-viewer-modal')).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('document-viewer-modal')).toHaveCount(0);

      expect(pageErrors).toEqual([]);
    } finally {
      if (app) {
        await app.close().catch(() => {});
      }
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
