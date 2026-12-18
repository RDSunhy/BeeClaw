import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { _electron as electron, expect, test, type ElectronApplication, type Page } from '@playwright/test';
import type { BeeclawApi } from '@shared/ipc';

declare const window: {
  beeclaw: BeeclawApi;
  location: { reload: () => void };
};

function initTempGitRepo(baseDir: string, name: string): string {
  const repoPath = path.join(baseDir, name);
  fs.mkdirSync(repoPath, { recursive: true });
  execFileSync('git', ['init', '-b', 'main'], { cwd: repoPath });
  execFileSync('git', ['config', 'user.email', 'test@beeclaw.local'], { cwd: repoPath });
  execFileSync('git', ['config', 'user.name', 'BeeClaw Test'], { cwd: repoPath });
  fs.writeFileSync(path.join(repoPath, 'README.md'), `# ${name}\n`);
  execFileSync('git', ['add', '.'], { cwd: repoPath });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoPath });
  return repoPath;
}

async function launchApp(
  userDataDir: string,
): Promise<{ app: ElectronApplication; page: Page; pageErrors: string[] }> {
  const app = await electron.launch({
    args: ['.'],
    env: {
      ...process.env,
      BEECLAW_USER_DATA_DIR: userDataDir,
      BEECLAW_FAST_MOCK: '1',
    },
  });
  const page = await app.firstWindow();
  const pageErrors: string[] = [];
  page.on('pageerror', (err) => {
    pageErrors.push(err.message);
  });
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      pageErrors.push(msg.text());
    }
  });
  await page.waitForLoadState('domcontentloaded');
  await expect(page.getByTestId('topbar')).toBeVisible();
  return { app, page, pageErrors };
}

test.describe('Phase 0 MockAdapter End-to-End Verification', () => {
  test('full Phase 0 workspace, MockAdapter scenarios, direct rework, switch pause, backup, and restart recovery', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'beeclaw-e2e-'));
    const userDataDir = path.join(tmpRoot, 'userData');
    const repoA = initTempGitRepo(tmpRoot, 'shop-web');
    const repoB = initTempGitRepo(tmpRoot, 'api-server');

    let app: ElectronApplication | null = null;
    const errorSources: string[][] = [];

    try {
      const launched = await launchApp(userDataDir);
      app = launched.app;
      let page = launched.page;
      errorSources.push(launched.pageErrors);

      // 1. Unconfigured zero-onboarding boot (#unconfigured)
      await expect(page.getByTestId('topbar-project-btn')).toContainText('项目: 未选择');
      await expect(page.getByTestId('topbar-router-btn')).toContainText('Router: 未配置');
      await expect(page.getByTestId('topbar-roles-btn')).toContainText('角色: 0');
      await expect(page.getByTestId('composer-gate-banner')).toBeVisible();
      await expect(page.getByTestId('composer-textarea')).toBeDisabled();

      // 2. Configure Router = MockAdapter via UI (must immediately refresh readiness without page reload)
      await page.getByTestId('topbar-router-btn').click();
      await expect(page.getByTestId('settings-view')).toBeVisible();
      await page.getByTestId('settings-router-engine-select').click();
      await page.getByRole('option', { name: /MockAdapter/ }).click();
      await expect(page.getByTestId('settings-router-status')).toContainText('Router 已就绪');
      await page.getByTestId('settings-back-btn').click();
      await expect(page.getByTestId('topbar-router-btn')).toContainText('mock-router');
      await expect(page.getByTestId('composer-gate-banner')).toContainText(
        '请先选择或登记本地 Git 项目',
      );
      await page.getByTestId('topbar-router-btn').click();

      await page.evaluate(
        async ({ rA, rB }) => {
          await window.beeclaw.updateSettings({
            routerEngine: 'mock',
            routerModel: 'mock-router',
            routerNickname: '小蜂',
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
                guideMarkdown: role.guideMarkdown,
                sortOrder: role.sortOrder,
              });
            }
          }
          await window.beeclaw.registerProjectPath({ rootPath: rB });
          const pA = await window.beeclaw.registerProjectPath({ rootPath: rA });
          if (pA.ok) {
            await window.beeclaw.updateProject({
              projectId: pA.data.id,
              defaultWorkspaceMode: 'worktree',
              enabledRoleIds: [
                'role-analyst',
                'role-ui',
                'role-architect',
                'role-dev',
                'role-review',
              ],
            });
          }
        },
        { rA: repoA, rB: repoB },
      );

      // Reload window or click back + bootstrap via reload
      await page.evaluate(() => window.location.reload());
      await expect(page.getByTestId('topbar-project-btn')).toContainText('项目: shop-web');
      await expect(page.getByTestId('topbar-router-btn')).toContainText('mock-router');
      await expect(page.getByTestId('topbar-roles-btn')).toHaveCount(0);
      await expect(page.getByTestId('composer-textarea')).toBeEnabled();

      // Theme & font scale toggling (D48 / D49) + dynamic model/effort dropdown checks
      await page.evaluate(async () => {
        await window.beeclaw.updateSettings({ themeMode: 'light', fontScale: 1.1 });
      });
      await page.getByTestId('topbar-settings-btn').click();
      await page.getByTestId('settings-nav-router').click();

      // Switch Router model to mock-fast -> reasoning effort becomes disabled & unselected
      await expect(page.getByTestId('settings-router-model-select')).toBeVisible();
      await page.getByTestId('settings-router-model-select').click();
      await page.getByRole('option', { name: /mock-fast/ }).click();
      await expect(page.getByTestId('settings-router-effort-select')).toBeDisabled();
      await expect(page.getByTestId('settings-router-effort-select')).toContainText(
        '当前模型不支持推理强度',
      );

      // Switch Router model back to mock-router -> reasoning effort re-enabled with real options
      await page.getByTestId('settings-router-model-select').click();
      await page.getByRole('option', { name: /mock-router/ }).click();
      await expect(page.getByTestId('settings-router-effort-select')).toBeEnabled();
      await expect(page.getByTestId('settings-router-effort-select')).toContainText('medium');

      // Check role model & effort dropdowns (mock-fast disables effort; mock-worker re-enables)
      await page.getByTestId('settings-nav-roles').click();
      await page.getByRole('button', { name: '新建角色' }).click();
      await page.getByTestId('role-editor-tab-engine').click();
      await page.getByTestId('settings-role-model-select').click();
      await page.getByRole('option', { name: /mock-fast/ }).click();
      await expect(page.getByTestId('settings-role-effort-select')).toBeDisabled();
      await page.getByTestId('settings-role-model-select').click();
      await page.getByRole('option', { name: /mock-worker/ }).click();
      await expect(page.getByTestId('settings-role-effort-select')).toBeEnabled();
      await page.getByRole('button', { name: '取消' }).click();
      const discardBtn = page.getByRole('button', { name: '放弃并关闭' });
      if (await discardBtn.isVisible({ timeout: 1000 }).catch(() => false)) {
        await discardBtn.click();
      }
      await expect(page.getByTestId('role-editor-modal')).toHaveCount(0);

      await page.getByTestId('settings-nav-general').click();
      await page.getByTestId('settings-back-btn').click();
      await expect(page.getByTestId('topbar-router-btn')).toContainText('mock-router');
      await expect(page.getByTestId('composer-gate-banner')).toHaveCount(0);
      await expect(page.getByTestId('composer-textarea')).toBeEnabled();
      // Switch via keyboard shortcut ⌘0 / Ctrl+0 or store update check
      await page.keyboard.press(process.platform === 'darwin' ? 'Meta+0' : 'Control+0');
      await expect(page.locator('html')).toHaveAttribute('data-scale', '100');

      // 3. Send chat -> happy_relay (Dev -> Review -> final review -> local commit -> completed)
      await page.getByTestId('composer-textarea').fill('实现订单导出功能');
      await page.getByTestId('btn-send-chat').click();

      await expect(page.getByTestId('card-01-chips').first()).toBeVisible();
      await page.getByTestId('topbar-workbench-toggle').click();
      await expect(page.getByTestId('group-need-you')).toContainText('最终待验收');

      await page.getByTestId('task-card-1').click();
      await expect(page.getByTestId('requirement-drawer')).toBeVisible();
      await expect(page.getByTestId('drawer-pipeline-progress')).toContainText('开发工程师');
      await expect(page.getByTestId('drawer-pipeline-progress')).toContainText('代码审核员');
      await expect(page.getByTestId('drawer-stage-header')).toContainText('代码审核员 ·');
      await page.getByTestId('drawer-pipeline-progress').getByRole('button', { name: '开发工程师' }).click();
      await expect(page.getByTestId('drawer-stage-header')).toContainText('开发工程师 ·');
      await page.getByTestId('drawer-pipeline-progress').getByRole('button', { name: '代码审核员' }).click();
      await expect(page.getByTestId('drawer-stage-header')).toContainText('代码审核员 ·');

      await page.getByTestId('drawer-commit-final-btn').click();
      await page.getByTestId('commit-submit-btn').click();
      await page.getByTestId('workbench-back-btn').click();
      await expect(page.getByTestId('group-completed')).toContainText('已完成');
      await page.getByTestId('drawer-close-btn').click();

      // 4. router_confirm (CARD-02) + stale on new message + custom note
      await page.getByTestId('composer-textarea').fill('请执行 router_confirm 第一轮');
      await page.getByTestId('btn-send-chat').click();
      await expect(page.locator('[data-testid^="card-02-input-"]')).toHaveCount(1);

      await page.getByTestId('composer-textarea').fill('请执行 router_confirm 第二轮');
      await page.getByTestId('btn-send-chat').click();
      await expect(page.getByText('已失效（有新消息）').first()).toBeVisible();

      await expect(page.locator('[data-testid^="card-02-input-"]')).toHaveCount(2);
      const secondCardInput = page.locator('[data-testid^="card-02-input-"]').last();
      await secondCardInput.fill('确认只改动导出模块');
      await page.getByRole('button', { name: '确认执行' }).last().click();

      // Wait for #2 to complete relay
      await page.getByTestId('topbar-workbench-toggle').click();
      await expect(page.getByTestId('task-card-2')).toContainText('最终待验收');
      await page.getByTestId('drawer-close-btn').click();

      // 4b. suggest_memory (CARD-03) -> remember rule
      await page.getByTestId('composer-textarea').fill('以后都不要引入 moment.js');
      await page.getByTestId('btn-send-chat').click();
      await expect(page.locator('[data-testid^="card-03-input-"]')).toHaveCount(1);
      await page.getByRole('button', { name: '记住', exact: true }).click();
      await expect(page.getByText('已记住').first()).toBeVisible();

      // 5. worker_decision (CARD-05) with remember -> memory written
      await page.getByTestId('composer-textarea').fill('新增模块并询问分隔符');
      await page.getByTestId('btn-send-chat').click();
      await page.getByTestId('topbar-workbench-toggle').click();
      await expect(page.getByTestId('card-05-compact-3')).toBeVisible();
      await page.getByTestId('task-card-3').locator('button').first().click();
      const drawer = page.getByTestId('requirement-drawer');
      await expect(drawer.getByTestId('card-05-full-3')).toBeVisible();
      await drawer.getByLabel('记住这个选择（写入当前项目决策记忆）').check();
      await drawer.getByRole('button', { name: '提交选择' }).click();
      await page.getByTestId('workbench-back-btn').click();
      await expect(page.getByTestId('task-card-3')).toContainText('最终待验收');
      await page.getByTestId('drawer-close-btn').click();

      // 6. guardrail_block_h1 (CARD-06) -> deny with reason -> completes
      await page.getByTestId('composer-textarea').fill('安装依赖 guardrail_block_h1');
      await page.getByTestId('btn-send-chat').click();
      await page.getByTestId('topbar-workbench-toggle').click();
      await expect(page.getByTestId('task-card-4')).toContainText('高危拦截');
      await page.getByTestId('task-card-4').click();
      await expect(drawer.getByTestId('card-06-4')).toBeVisible();
      await drawer.getByTestId('card-06-reason-input-4').fill('禁用第三方包，改用原生 Intl');
      await drawer.getByRole('button', { name: '拒绝并告知 Worker' }).click();
      await page.getByTestId('workbench-back-btn').click();
      await expect(page.getByTestId('task-card-4')).toContainText('最终待验收');

      // 7. Direct rework (D65) -> inserts system_notice in chat stream & re-runs
      await page.getByTestId('task-card-4').click();
      await page.getByTestId('drawer-open-rework-btn').click();
      await page.getByTestId('drawer-direct-textarea').fill('请补充空值边界处理');
      await page.getByTestId('drawer-direct-submit-btn').click();
      await expect(page.getByTestId('chat-system-notice').last()).toContainText('⚡ 已直达 #4');
      await page.getByTestId('workbench-back-btn').click();
      await expect(page.getByTestId('task-card-4')).toContainText('最终待验收');
      await page.getByTestId('drawer-close-btn').click();

      // 8. commit_hook_fail (D68) -> stderr modal -> Worker auto-fix -> commit succeeds
      await page.getByTestId('composer-textarea').fill('导出数据 commit_hook_fail');
      await page.getByTestId('btn-send-chat').click();
      await page.getByTestId('topbar-workbench-toggle').click();
      await expect(page.getByTestId('task-card-5')).toContainText('最终待验收');
      await page.getByTestId('task-card-5').click();
      await page.getByTestId('drawer-commit-final-btn').click();
      await page.getByTestId('commit-submit-btn').click();
      await expect(page.getByTestId('commit-hook-stderr')).toContainText('husky - pre-commit script failed');
      await page.getByTestId('commit-auto-fix-btn').click();
      await page.getByTestId('workbench-back-btn').click();
      await expect(page.getByTestId('task-card-5')).toContainText('最终待验收');
      await page.getByTestId('task-card-5').click();
      await page.getByTestId('drawer-commit-final-btn').click();
      await page.getByTestId('commit-submit-btn').click();
      await page.getByTestId('workbench-back-btn').click();
      await expect(page.getByTestId('task-card-5')).not.toBeVisible(); // moved to collapsed completed
      await page.getByTestId('drawer-close-btn').click();

      // 9. Switch project with active H1 guardrail -> confirm modal -> pause -> switch back auto-resumes!
      await page.getByTestId('composer-textarea').fill('安装依赖 guardrail_block_h1');
      await page.getByTestId('btn-send-chat').click();
      await page.getByTestId('topbar-workbench-toggle').click();
      await expect(page.getByTestId('task-card-6')).toContainText('高危拦截');
      await page.getByTestId('drawer-close-btn').click();

      await page.getByTestId('topbar-project-btn').click();
      await page.getByTestId('project-menu-item-api-server').click();
      await expect(page.getByTestId('switch-project-modal-list')).toContainText('#6');
      await page.getByRole('button', { name: /暂停 \d+ 个任务并切换/ }).click();
      await expect(page.getByTestId('topbar-project-btn')).toContainText('项目: api-server');
      await expect(page.getByTestId('topbar-project-btn')).toContainText('⏸1');

      // 10. Cross-project IPC rejection & Global Backup export / active gate / overwrite
      const backupFile = path.join(tmpRoot, 'e2e.beeclaw-backup.json');
      const ipcCheck = await page.evaluate(async ({ bFile }) => {
        const boot = await window.beeclaw.bootstrap();
        if (!boot.ok) throw new Error('bootstrap failed');
        const projA = boot.data.projects.find((p) => p.name === 'shop-web')!;
        const projB = boot.data.projects.find((p) => p.name === 'api-server')!;
        const sessARes = await window.beeclaw.listSessions({ projectId: projA.id });
        const sessAId = sessARes.ok ? sessARes.data[0].id : '';
        const cross = await window.beeclaw.listMessages({
          projectId: projB.id,
          sessionId: sessAId,
        });

        await window.beeclaw.exportBackup({ filePath: bFile });
        const prev = await window.beeclaw.previewImportBackup({ filePath: bFile });
        return {
          crossOk: cross.ok,
          crossCode: cross.ok ? null : cross.error.code,
          previewToken: prev.ok && prev.data ? prev.data.previewToken : null,
          blockingCount: prev.ok && prev.data ? prev.data.summary.activeTasksBlockingCount : -1,
        };
      }, { bFile: backupFile });

      expect(ipcCheck.crossOk).toBe(false);
      expect(ipcCheck.crossCode).toBe('ERR_CROSS_SESSION_FORBIDDEN');
      expect(ipcCheck.blockingCount).toBe(0); // #6 is paused!

      const overwriteRes = await page.evaluate(
        async ({ token, bFile }) => {
          return window.beeclaw.applyImportBackup({
            previewToken: token!,
            filePath: bFile,
            mode: 'overwrite',
          });
        },
        { token: ipcCheck.previewToken, bFile: backupFile },
      );
      expect(overwriteRes.ok).toBe(true);

      // Switch back to shop-web -> #6 resumes and completes the cancelled H1 turn
      await page.getByTestId('topbar-project-btn').click();
      await page.getByTestId('project-menu-item-shop-web').click();
      await expect(page.getByTestId('topbar-project-btn')).toContainText('项目: shop-web');
      await page.getByTestId('topbar-workbench-toggle').click();
      await expect(page.getByTestId('task-card-6')).toContainText('最终待验收');
      await page.getByTestId('drawer-close-btn').click();

      // 11. Start a fresh H1 turn, close the app, then verify restart recovery.
      await page.getByTestId('composer-textarea').fill('安装依赖 guardrail_block_h1');
      await page.getByTestId('btn-send-chat').click();
      await page.getByTestId('topbar-workbench-toggle').click();
      await expect(page.getByTestId('task-card-7')).toContainText('高危拦截');
      await app.close();
      app = null;

      const relaunched = await launchApp(userDataDir);
      app = relaunched.app;
      page = relaunched.page;
      errorSources.push(relaunched.pageErrors);

      await page.getByTestId('topbar-workbench-toggle').click();
      await expect(page.getByTestId('card-08-restart-banner')).toContainText('1 个任务因应用重启而中断');
      await expect(page.getByTestId('task-card-7')).toContainText('已中断');
      await page.getByRole('button', { name: '全部恢复' }).click();
      await expect(page.getByTestId('task-card-7')).toContainText('最终待验收');

      expect(errorSources.flat()).toEqual([]);
    } finally {
      if (app) {
        await app.close();
      }
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
