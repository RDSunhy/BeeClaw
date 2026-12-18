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
  execFileSync('git', ['config', 'user.name', 'BeeClaw V111'], { cwd: repoPath });
  fs.writeFileSync(path.join(repoPath, 'index.ts'), 'export const app = "v1.1.1";\n', 'utf8');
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

test.describe('BeeClaw v1.1.1 Live Dock & Interactive Stage Workbench', () => {
  test('verifies V11.1-01 dock & deduped notice, V11.1-02 clickable card headers, and V11.1-03 stage stepper workbench', async () => {
    test.setTimeout(90_000);
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'beeclaw-v111-e2e-'));
    const userDataDir = path.join(tmpRoot, 'userData');
    const repoDir = initTempGitRepo(tmpRoot, 'v111-demo');

    let app: ElectronApplication | null = null;
    try {
      const launched = await launchApp(userDataDir);
      app = launched.app;
      const { page, pageErrors } = launched;

      await page.evaluate(async (rootPath) => {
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
      }, repoDir);

      await page.reload({ waitUntil: 'domcontentloaded' });
      await expect(page.getByTestId('composer-textarea')).toBeVisible({ timeout: 15_000 });
      await expect(page.getByTestId('live-running-dock')).toHaveCount(0);

      // 1. Trigger worker_decision -> LiveRunningDock visible & CARD-05 header click opens drawer
      await page.getByTestId('composer-textarea').fill('请执行 worker_decision 确定 CSV 分隔符');
      await page.getByTestId('btn-send-chat').click();

      const decisionCard = page.getByTestId('card-05-full-1');
      await expect(decisionCard).toBeVisible({ timeout: 15_000 });

      const dock = page.getByTestId('live-running-dock');
      await expect(dock).toBeVisible();
      await expect(dock).toHaveAttribute('data-mode', 'single');
      await expect(dock).toContainText('#1');
      await page.getByTestId('live-dock-trigger').click();
      await expect(page.getByTestId('live-dock-popover')).toBeVisible();
      await expect(page.getByTestId('live-dock-row-1')).toBeVisible();
      await page.getByTestId('live-dock-trigger').click();
      await expect(page.getByTestId('live-dock-popover')).toHaveCount(0);

      // Click CARD-05 header -> opens drawer directly to the decision stage
      await page.getByTestId('card-05-full-1-header').click();
      const drawer = page.getByTestId('requirement-drawer');
      await expect(drawer).toBeVisible();
      await expect(page.getByTestId('drawer-stage-header')).toContainText('开发工程师 ·');
      await page.getByTestId('drawer-close-btn').click();
      await expect(drawer).toHaveCount(0);

      // Resolve decision in main chat and finish #1 -> LiveRunningDock hides cleanly
      await decisionCard.getByRole('button', { name: '提交选择' }).click();
      await page.getByTestId('topbar-workbench-toggle').click();
      await expect(page.getByTestId('group-need-you')).toContainText('最终待验收', {
        timeout: 20_000,
      });
      await expect(page.getByTestId('live-running-dock')).toHaveCount(0);
      await page.getByTestId('drawer-close-btn').click();

      // Mark #1 done
      await page.locator('[data-testid^="card-11-mark-done-direct-"]').first().click();
      await page.getByTestId('topbar-workbench-toggle').click();
      await expect(page.getByTestId('group-completed')).toContainText('已完成', { timeout: 15_000 });
      await page.getByTestId('drawer-close-btn').click();

      // 2. Trigger review_rework_once -> verifies no duplicate system_notice, CARD-11/12 header routing, multi-round #1/#2 stepper
      await page.getByTestId('composer-textarea').fill('请执行 review_rework_once 测试自动打回');
      await page.getByTestId('btn-send-chat').click();

      await page.getByTestId('topbar-workbench-toggle').click();
      await expect(page.getByTestId('group-need-you')).toContainText('最终待验收', {
        timeout: 25_000,
      });
      await page.getByTestId('drawer-close-btn').click();

      // V11.1-01: no duplicate gray system_notice broadcast for review rework
      await expect(page.getByTestId('chat-stream')).not.toContainText('已自动退回「');

      // V11.1-02: Find #2's first CARD-11 (earlier dev stage) and click its header to land on that exact stageId
      const req2Card11List = page
        .getByTestId('chat-stream')
        .locator('[data-testid^="card-11-"]', { hasText: '#2' });
      await expect(req2Card11List.first()).toBeVisible();

      const firstCard11TestId = await req2Card11List.first().getAttribute('data-testid');
      expect(firstCard11TestId).toBeTruthy();
      const targetStageId = firstCard11TestId!.replace(/^card-11-/, '');

      await page.getByTestId(`card-11-${targetStageId}-header`).click();
      await expect(drawer).toBeVisible();
      await expect(page.getByTestId(`drawer-stage-step-${targetStageId}`)).toHaveAttribute(
        'data-active',
        'true',
      );
      await expect(page.getByTestId('drawer-stage-header')).toContainText('开发工程师 ·');
      await expect(page.getByTestId(`drawer-stage-doc-${targetStageId}`)).toBeVisible();
      await expect(page.getByTestId(`drawer-stage-export-${targetStageId}`)).toBeVisible();
      await expect(page.getByTestId(`drawer-stage-handoff-${targetStageId}`)).toBeVisible();

      // V11.1-03: Multi-round stepper numbering & stage switching & demand-level Diff toggle
      const stepper = page.getByTestId('drawer-pipeline-progress');
      await expect(stepper).toContainText('开发工程师 #1');
      await expect(stepper).toContainText('代码审核员 #1');
      await expect(stepper).toContainText('开发工程师 #2');
      await expect(stepper).toContainText('代码审核员 #2');

      await stepper.getByRole('button', { name: '代码审核员 #1' }).click();
      await expect(page.getByTestId('drawer-stage-header')).toContainText('代码审核员 ·');
      await expect(page.getByTestId('drawer-stage-summary')).toContainText('审查结论：要求修改');
      await expect(page.getByTestId('drawer-tab-process')).toBeVisible();

      await page.getByTestId('drawer-view-diff-btn').click();
      await expect(page.getByTestId('diff-viewer-modal')).toBeVisible();
      await expect(page.getByTestId('diff-viewer-body')).toBeVisible();
      await page.getByTestId('diff-viewer-close-btn').click();
      await expect(page.getByTestId('diff-viewer-modal')).toHaveCount(0);

      expect(pageErrors).toEqual([]);
    } finally {
      if (app) {
        await app.close().catch(() => {});
      }
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
