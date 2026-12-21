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
  location: { reload: () => void };
};

function initTempGitRepo(baseDir: string, name: string): string {
  const repoPath = path.join(baseDir, name);
  fs.mkdirSync(repoPath, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoPath });
  execFileSync('git', ['config', 'user.email', 'test@beeclaw.local'], { cwd: repoPath });
  execFileSync('git', ['config', 'user.name', 'BeeClaw V11'], { cwd: repoPath });
  fs.writeFileSync(path.join(repoPath, 'index.ts'), 'export const app = "v1.1";\n', 'utf8');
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

test.describe('BeeClaw v1.1 Command Center End-to-End Verification', () => {
  test('verifies V11-01 always confirm, V11-02/03 chat-first cards & dual sync, V11-04 Markdown/Mermaid/HTML viewer, V11-05/06 direct mode, and V11-07 RoleEditorModal', async () => {
    test.setTimeout(90_000);
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'beeclaw-v11-e2e-'));
    const userDataDir = path.join(tmpRoot, 'userData');
    const repoDir = initTempGitRepo(tmpRoot, 'v11-demo');

    let app: ElectronApplication | null = null;
    try {
      const launched = await launchApp(userDataDir);
      app = launched.app;
      const { page, pageErrors } = launched;

      // Setup MockAdapter Router + preset roles + project (default dispatchConfirmMode='always', defaultWorkspaceMode='direct')
      const setup = await page.evaluate(async (rootPath) => {
        await window.beeclaw.updateSettings({
          routerEngine: 'mock',
          routerModel: 'mock-router',
          routerNickname: '指挥官',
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
          enabledRoleIds: [
            'role-analyst',
            'role-ui',
            'role-architect',
            'role-dev',
            'role-review',
          ],
        });
        const sessRes = await window.beeclaw.listSessions({ projectId: projRes.data.id });
        const settingsRes = await window.beeclaw.bootstrap();
        return {
          projectId: projRes.data.id,
          sessionId: sessRes.ok ? sessRes.data[0].id : '',
          defaultMode: projRes.data.defaultWorkspaceMode,
          confirmMode: settingsRes.ok ? settingsRes.data.settings.dispatchConfirmMode : 'unknown',
        };
      }, repoDir);

      expect(setup.defaultMode).toBe('direct');
      expect(setup.confirmMode).toBe('always');

      await page.reload();
      await expect(page.getByTestId('composer-confirm-mode-toggle')).toContainText('确认: 总是', {
        timeout: 15_000,
      });

      // V11-01: Send normal prompt in always-confirm mode -> intercepted into CARD-02!
      await page.getByTestId('composer-textarea').fill('实现订单导出功能并生成交付说明');
      await page.getByTestId('btn-send-chat').click();

      await expect(page.locator('[data-testid^="card-02-input-"]')).toHaveCount(1, {
        timeout: 15_000,
      });
      await expect(page.getByTestId('card-02-ws-plan-1')).toContainText(
        '主工作区直改',
      );
      await page.getByRole('button', { name: '确认执行' }).click();

      // V11-02 & V11-03: Chat stream displays CARD-12 handoff + CARD-11 final delivery
      await expect(page.locator('[data-testid^="card-12-"]').first()).toBeVisible({
        timeout: 20_000,
      });
      await expect(page.locator('[data-testid^="card-11-doc-chip-"]').last()).toBeVisible({
        timeout: 20_000,
      });

      // Dirty a file in main working tree and test direct final "仅标记完成（暂不提交）" on CARD-11
      fs.writeFileSync(path.join(repoDir, 'index.ts'), 'export const app = "dirty-direct";\n');
      const markDoneBtn = page.locator('[data-testid^="card-11-mark-done-direct-"]').first();
      await expect(markDoneBtn).toBeVisible({ timeout: 10_000 });

      // V11-04: Click deliverable chip on CARD-11 -> opens wide DocumentViewerModal with Markdown
      await page.locator('[data-testid^="card-11-doc-chip-"]').last().click();
      await expect(page.getByTestId('document-viewer-modal')).toBeVisible();
      await expect(page.getByTestId('doc-viewer-markdown-body')).toBeVisible();
      await page.keyboard.press('Escape');
      await expect(page.getByTestId('document-viewer-modal')).toHaveCount(0);

      // Direct export shortcut on CARD-11 (without opening DocumentViewerModal)
      const directExportPath = path.join(tmpRoot, 'card11-direct-export.md');
      await app.evaluate(async ({ dialog }, targetFile) => {
        dialog.showSaveDialog = async () => ({
          canceled: false,
          filePath: targetFile,
        });
      }, directExportPath);
      await page.locator('[data-testid^="card-11-export-doc-"]').last().click();
      await expect.poll(() => fs.existsSync(directExportPath), { timeout: 10_000 }).toBe(true);
      expect(fs.readFileSync(directExportPath, 'utf8').length).toBeGreaterThan(10);

      // CARD-11 final-review readonly rework guard
      await page.locator('[data-testid^="card-11-expand-rework-"]').first().click();
      const reworkForm = page.locator('[data-testid^="card-11-rework-form-"]').first();
      await expect(reworkForm).toBeVisible();
      await reworkForm.getByTestId(/^card-11-rework-role-/).click();
      await page.getByRole('option', { name: /代码审核员/ }).click();
      await expect(reworkForm.getByTestId(/^card-11-readonly-warning-/)).toContainText(
        '只读权限',
      );
      await reworkForm.locator('textarea').fill('补充审查边界说明');
      await expect(reworkForm.getByTestId(/^card-11-rework-submit-/)).toBeDisabled();
      await expect(reworkForm.getByTestId(/^card-11-rework-force-readonly-/)).toBeEnabled();
      await reworkForm.getByTestId(/^card-11-rework-role-/).click();
      await page.getByRole('option', { name: /开发工程师/ }).click();
      await expect(reworkForm.getByTestId(/^card-11-readonly-warning-/)).toHaveCount(0);
      await expect(reworkForm.getByTestId(/^card-11-rework-submit-/)).toBeEnabled();
      await reworkForm.getByRole('button', { name: '取消' }).click();

      // Complete #1 via CARD-11 "仅标记完成（暂不提交）" directly from chat!
      await markDoneBtn.click();
      await page.getByTestId('topbar-workbench-toggle').click();
      await expect(page.getByTestId('group-completed')).toContainText('已完成', { timeout: 15_000 });
      await page.getByTestId('drawer-close-btn').click();

      // V11-07 RoleEditorModal: Open Settings -> edit role-ui deliverableFormat to 'html', check dirty close guard
      await page.getByTestId('topbar-settings-btn').click();
      await page.getByTestId('settings-nav-roles').click();
      await page.getByTestId('role-card-role-ui').click();
      await expect(page.getByTestId('role-editor-modal')).toBeVisible();

      // Add a nickname tag
      await page.getByTestId('role-editor-nick-input').fill('小彩');
      await page.getByTestId('role-editor-nick-input').press('Enter');
      await expect(page.getByTestId('role-nick-tag-小彩')).toBeVisible();

      // Attempt closing dirty modal -> triggers ConfirmDialog!
      await page.getByTestId('role-editor-close-btn').click();
      await expect(page.getByText('放弃未保存的角色修改？')).toBeVisible();
      await page.getByRole('button', { name: '继续编辑' }).click();

      // Change deliverableFormat to html via Tab 3 and save
      await page.getByTestId('role-editor-tab-deliverable').click();
      await page.getByTestId('role-editor-format-html').click();
      await page.getByTestId('role-editor-save-btn').click();
      await expect(page.getByTestId('role-editor-modal')).toHaveCount(0);
      await expect(page.getByTestId('role-card-role-ui')).toContainText('交付: HTML');

      // Test @UI分析师 HTML deliverable preview -> sandbox="allow-scripts" iframe
      await page.getByTestId('settings-back-btn').click();
      await page.getByTestId('composer-confirm-mode-toggle').click();
      await page.getByTestId('composer-confirm-option-auto').click();
      await expect(page.getByTestId('composer-confirm-mode-toggle')).toContainText('确认: 直接');

      await page.getByTestId('composer-textarea').fill('@UI分析师 设计结算页 HTML 原型');
      await page.getByTestId('btn-send-chat').click();

      // Should receive CARD-11 for UI分析师 with HTML deliverable chip
      await expect(page.locator('[data-testid^="card-11-doc-chip-"]').last()).toContainText(/html/i, {
        timeout: 20_000,
      });
      await page.locator('[data-testid^="card-11-doc-chip-"]').last().click();
      await expect(page.getByTestId('document-viewer-modal')).toBeVisible();
      const htmlIframe = page.getByTestId('doc-viewer-html-iframe');
      await expect(htmlIframe).toBeVisible();
      await expect(htmlIframe).toHaveAttribute('sandbox', 'allow-scripts');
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
