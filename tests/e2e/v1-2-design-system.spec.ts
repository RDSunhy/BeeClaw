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
  execFileSync('git', ['config', 'user.name', 'BeeClaw V12'], { cwd: repoPath });
  fs.writeFileSync(path.join(repoPath, 'index.ts'), 'export const app = "v1.2";\n', 'utf8');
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
  await expect(page.getByTestId('topbar')).toBeVisible({ timeout: 20_000 });
  return { app, page, pageErrors };
}

test.describe('v1.2 Monochrome Ink Design System & Unified Workbench E2E', () => {
  test('verifies 6 color palettes, 2x6 settings, slim layout, push workbench + SVG topology drill-down, and Artifact block', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'beeclaw-v12-e2e-'));
    const userDataDir = path.join(tmpRoot, 'userdata');
    const repoDir = initTempGitRepo(tmpRoot, 'v12-repo');
    let app: ElectronApplication | null = null;
    const errorSources: string[][] = [];

    try {
      const launched = await launchApp(userDataDir);
      app = launched.app;
      const page = launched.page;
      errorSources.push(launched.pageErrors);

      // Seed project + mock router + preset roles
      await page.evaluate(async (rDir) => {
        await window.beeclaw.updateSettings({
          routerEngine: 'mock',
          routerModel: 'mock-router',
          routerNickname: '小蜂',
          dispatchConfirmMode: 'auto',
          themeMode: 'light',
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
              deliverableFormat: role.deliverableFormat,
              accessMode: role.accessMode,
              concurrencyLimit: role.concurrencyLimit,
              flowMode: role.flowMode,
              guideMarkdown: role.guideMarkdown,
              routable: role.routable,
              scopeSummary: role.scopeSummary,
              notScopeSummary: role.notScopeSummary,
              sortOrder: role.sortOrder,
            });
          }
        }
        const projRes = await window.beeclaw.registerProjectPath({ rootPath: rDir });
        if (!projRes.ok) throw new Error(projRes.error.message);
        await window.beeclaw.updateProject({
          projectId: projRes.data.id,
          defaultWorkspaceMode: 'direct',
        });
      }, repoDir);

      await page.reload();
      await expect(page.getByTestId('composer-textarea')).toBeEnabled({ timeout: 15_000 });

      // 1. Default palette = cobalt & Right Task Workbench collapsed by default
      await expect(page.locator('html')).toHaveAttribute('data-palette', 'cobalt');
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
      await expect(page.getByTestId('right-task-workbench')).toHaveCount(0);

      // Quick theme toggle in sidebar footer
      await page.getByTestId('sidebar-theme-toggle').click();
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
      await page.getByTestId('sidebar-theme-toggle').click();
      await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');

      // Sidebar collapse & restore toggle in slim topbar
      await expect(page.getByTestId('session-sidebar')).toBeVisible();
      await page.getByTestId('sidebar-toggle-btn').click();
      await expect(page.getByTestId('session-sidebar')).toHaveCount(0);
      await page.getByTestId('sidebar-toggle-btn').click();
      await expect(page.getByTestId('session-sidebar')).toBeVisible();

      // 2. Settings 2-group 6-tab navigation & palette switcher persistence
      await page.getByTestId('topbar-settings-btn').click();
      await expect(page.getByTestId('settings-view')).toBeVisible();
      for (const tabId of [
        'general',
        'router',
        'roles',
        'guardrails',
        'project-basic',
        'project-assets',
      ]) {
        await expect(page.getByTestId(`settings-nav-${tabId}`)).toBeVisible();
      }
      await page.getByTestId('settings-nav-general').click();
      await page.getByTestId('palette-option-claude').click();
      await expect(page.locator('html')).toHaveAttribute('data-palette', 'claude');

      await page.getByTestId('palette-option-mono').click();
      await expect(page.locator('html')).toHaveAttribute('data-palette', 'mono');

      // v1.2.1: Verify all 6 redesigned settings tabs + 2-column role card wall + duplicate role + 3-Tab RoleEditorModal
      await page.getByTestId('settings-nav-router').click();
      await expect(page.getByTestId('settings-router-status')).toBeVisible();
      await page.getByTestId('settings-nav-guardrails').click();
      await expect(page.getByTestId('settings-open-logs-btn')).toBeVisible();
      await page.getByTestId('settings-nav-project-basic').click();
      await expect(page.getByTestId('settings-project-workspace-mode-select')).toBeVisible();
      await page.getByTestId('settings-nav-project-assets').click();
      await expect(page.getByText('Worktree 隔离目录管理')).toBeVisible();

      await page.getByTestId('settings-nav-roles').click();
      await expect(page.getByTestId('role-card-grid')).toBeVisible();
      await expect(page.getByTestId('role-card-role-dev')).toContainText('交付: Markdown');
      await expect(page.getByTestId('role-filter-write')).toContainText('可写执行 (1)');
      await page.getByTestId('role-filter-write').click();
      await expect(page.getByTestId('role-card-role-dev')).toBeVisible();
      await expect(page.getByTestId('role-card-role-review')).toHaveCount(0);
      await page.getByTestId('role-filter-all').click();

      // Duplicate role via ... more menu
      await page.getByTestId('role-more-btn-role-dev').click();
      await page.getByRole('menuitem', { name: '复制角色' }).click();
      await expect(
        page.getByTestId('role-card-grid').locator('[data-testid^="role-card-"]', {
          hasText: '开发工程师 (副本)',
        }),
      ).toBeVisible();

      // Open 3-Tab RoleEditorModal by clicking card surface
      await page.getByTestId('role-card-role-dev').click();
      await expect(page.getByTestId('role-editor-modal')).toBeVisible();
      await expect(page.getByTestId('role-editor-name-input')).toBeVisible();
      await page.getByTestId('role-editor-tab-engine').click();
      await expect(page.getByTestId('settings-role-engine-select')).toBeVisible();
      await page.getByTestId('role-editor-tab-deliverable').click();
      await expect(page.getByTestId('role-editor-deliverable-format')).toBeVisible();
      await page.getByTestId('role-editor-close-btn').click();
      await expect(page.getByTestId('role-editor-modal')).toHaveCount(0);

      await page.getByTestId('settings-back-btn').click();

      // Verify palette persists after reload
      await page.reload();
      await expect(page.locator('html')).toHaveAttribute('data-palette', 'mono');
      await expect(page.getByTestId('composer-textarea')).toBeEnabled({ timeout: 15_000 });

      // 3. Run a review_rework_once task to populate multi-round stages + ArtifactBlock
      await page.getByTestId('composer-textarea').fill('请执行 review_rework_once 验证 v1.2 拓扑图');
      await page.getByTestId('btn-send-chat').click();

      const artifactTrigger = page.locator('[data-testid^="card-11-doc-chip-"]').last();
      await expect(artifactTrigger).toBeVisible({ timeout: 25_000 });

      // Click Artifact block -> opens DocumentViewerModal cleanly
      await artifactTrigger.click();
      await expect(page.getByTestId('document-viewer-modal')).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('document-viewer-modal')).toHaveCount(0);

      // 4. V12.2-01/03: Slim topbar has no standalone pause button; opening workbench below 1600px overlays without squeezing chat-pane
      await expect(page.getByTestId('topbar-pause-resume-btn')).toHaveCount(0);
      const chatBoxBefore = await page.getByTestId('chat-pane').boundingBox();
      expect(chatBoxBefore).toBeTruthy();

      await page.getByTestId('topbar-workbench-toggle').click();
      const workbench = page.getByTestId('right-task-workbench');
      await expect(workbench).toBeVisible();
      await expect(workbench).toHaveAttribute('data-layout', 'overlay');
      const sidebarBox = await page.getByTestId('session-sidebar').boundingBox();
      const backdropBox = await page.getByTestId('workbench-overlay-backdrop').boundingBox();
      expect(sidebarBox).toBeTruthy();
      expect(backdropBox).toBeTruthy();
      expect(backdropBox!.x).toBeGreaterThanOrEqual(sidebarBox!.x + sidebarBox!.width - 1);
      const chatBoxAfter = await page.getByTestId('chat-pane').boundingBox();
      expect(Math.round(chatBoxAfter!.width)).toBe(Math.round(chatBoxBefore!.width));
      await expect(page.getByTestId('group-need-you')).toContainText('最终待验收');

      await page.getByTestId('workbench-tab-topology').click();
      await expect(page.getByTestId('workbench-topology-view')).toBeVisible();
      const topoCard = page.getByTestId('topology-card-1');
      await expect(topoCard).toBeVisible();
      await expect(topoCard).toContainText('审查打回');

      // Click first started node in SVG topology -> drills into Detail state with breadcrumb
      await topoCard.locator('[data-testid^="topology-node-1-"]').first().click();
      await expect(page.getByTestId('workbench-back-btn')).toBeVisible();
      await expect(page.getByTestId('requirement-drawer')).toBeVisible();
      await expect(page.getByTestId('drawer-stage-header')).toContainText('开发工程师 ·');

      // V12.2-02: Clicking 代码 Diff opens large standalone DiffViewerModal
      await page.getByTestId('drawer-view-diff-btn').click();
      const diffModal = page.getByTestId('diff-viewer-modal');
      await expect(diffModal).toBeVisible();
      await expect(page.getByTestId('diff-viewer-body')).toBeVisible();
      await page.getByTestId('diff-mode-unified').click();
      await page.getByTestId('diff-mode-split').click();
      await page.getByTestId('diff-viewer-fullscreen-btn').click();
      await expect(page.getByTestId('diff-viewer-fullscreen-btn')).toContainText('退出全屏');
      await page.keyboard.press('Escape');
      await expect(diffModal).toHaveCount(0);

      // Return to overview via breadcrumb and close workbench
      await page.getByTestId('workbench-back-btn').click();
      await expect(page.getByTestId('workbench-topology-view')).toBeVisible();
      await page.getByTestId('drawer-close-btn').click();
      await expect(page.getByTestId('right-task-workbench')).toHaveCount(0);

      // V12.2-04: Verify IME composition Enter does not send message
      const textarea = page.getByTestId('composer-textarea');
      await textarea.fill('测试中文输入法');
      await textarea.dispatchEvent('compositionstart');
      await textarea.press('Enter');
      await expect(textarea).toHaveValue(/^测试中文输入法/);
      await expect(page.getByTestId('chat-stream')).not.toContainText('测试中文输入法');
      await textarea.dispatchEvent('compositionend');
      await textarea.fill('');

      expect(errorSources.flat()).toEqual([]);
    } finally {
      if (app) await app.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
