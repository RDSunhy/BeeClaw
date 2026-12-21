import fs from 'node:fs';
import path from 'node:path';
import { app, BrowserWindow, dialog, ipcMain, Menu, shell } from 'electron';
import { createBootstrappedApp, type BootstrappedApp } from './bootstrap';
import { initLoginShellPath } from './engine/shell-path';
import { registerAllIpcHandlers, type DialogPort } from './ipc/register-all';
import { resolvePlatformLogsDir } from './logging/app-logger';
import { NotificationService } from './notifications';
import { shouldMinimizeToTrayOnClose, TrayManager } from './tray';
import { detectUnsignedMac } from './updater/updater-service';

if (process.env.BEECLAW_USER_DATA_DIR) {
  app.setPath('userData', process.env.BEECLAW_USER_DATA_DIR);
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.exit(0);
}

let mainWindow: BrowserWindow | null = null;
let bootstrapped: BootstrappedApp | null = null;
let trayManager: TrayManager | null = null;
let notificationService: NotificationService | null = null;
let startupUpdateTimer: NodeJS.Timeout | null = null;
let isQuitting = false;
let isCleaningUp = false;

function clearStartupUpdateTimer(): void {
  if (startupUpdateTimer) {
    clearTimeout(startupUpdateTimer);
    startupUpdateTimer = null;
  }
}

function resolvePreloadPath(): string {
  const mjs = path.join(__dirname, '../preload/index.mjs');
  if (fs.existsSync(mjs)) return mjs;
  return path.join(__dirname, '../preload/index.js');
}

function createDialogPort(): DialogPort {
  return {
    async pickDirectory() {
      const targetWindow = mainWindow ?? BrowserWindow.getFocusedWindow() ?? undefined;
      const result = targetWindow
        ? await dialog.showOpenDialog(targetWindow, { properties: ['openDirectory'] })
        : await dialog.showOpenDialog({ properties: ['openDirectory'] });
      if (result.canceled || result.filePaths.length === 0) return null;
      return result.filePaths[0];
    },
    async pickFiles() {
      const targetWindow = mainWindow ?? BrowserWindow.getFocusedWindow() ?? undefined;
      const result = targetWindow
        ? await dialog.showOpenDialog(targetWindow, {
            properties: ['openFile', 'multiSelections'],
          })
        : await dialog.showOpenDialog({
            properties: ['openFile', 'multiSelections'],
          });
      if (result.canceled) return [];
      return result.filePaths;
    },
    async pickBackupSavePath(defaultName: string) {
      const targetWindow = mainWindow ?? BrowserWindow.getFocusedWindow() ?? undefined;
      const options = {
        defaultPath: path.join(app.getPath('downloads'), defaultName),
        filters: [{ name: 'BeeClaw Backup', extensions: ['beeclaw-backup.json', 'json'] }],
      };
      const result = targetWindow
        ? await dialog.showSaveDialog(targetWindow, options)
        : await dialog.showSaveDialog(options);
      if (result.canceled || !result.filePath) return null;
      return result.filePath;
    },
    async pickBackupOpenPath() {
      const targetWindow = mainWindow ?? BrowserWindow.getFocusedWindow() ?? undefined;
      const options = {
        properties: ['openFile' as const],
        filters: [{ name: 'BeeClaw Backup', extensions: ['json'] }],
      };
      const result = targetWindow
        ? await dialog.showOpenDialog(targetWindow, options)
        : await dialog.showOpenDialog(options);
      if (result.canceled || result.filePaths.length === 0) return null;
      return result.filePaths[0];
    },
    async pickDocumentSavePath(defaultName: string, ext: 'md' | 'html') {
      const targetWindow = mainWindow ?? BrowserWindow.getFocusedWindow() ?? undefined;
      const options = {
        title: '导出交付文档',
        defaultPath: defaultName,
        filters: [
          ext === 'html'
            ? { name: 'HTML 文档', extensions: ['html', 'htm'] }
            : { name: 'Markdown 文档', extensions: ['md', 'markdown'] },
        ],
      };
      const result = targetWindow
        ? await dialog.showSaveDialog(targetWindow, options)
        : await dialog.showSaveDialog(options);
      if (result.canceled || !result.filePath) return null;
      return result.filePath;
    },
    async openPath(targetPath: string) {
      return shell.openPath(targetPath);
    },
  };
}

function showMainWindow(): void {
  if (!bootstrapped) return;
  if (!mainWindow || mainWindow.isDestroyed()) {
    mainWindow = createWindow(bootstrapped);
    return;
  }
  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  mainWindow.show();
  mainWindow.focus();
}

async function requestAppQuit(): Promise<void> {
  if (isQuitting || isCleaningUp) return;
  const activeCount =
    bootstrapped && bootstrapped.db.open
      ? bootstrapped.services.reqRepo.countAllActiveAcrossAllProjects()
      : 0;

  if (activeCount > 0 && process.env.BEECLAW_SKIP_QUIT_CONFIRM !== '1') {
    const targetWindow = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
    const messageOptions = {
      type: 'warning' as const,
      title: '确认退出 BeeClaw',
      message: `当前共有 ${activeCount} 个活跃或等待审批（H1 挂起）的任务正在运行。`,
      detail: '立即退出将会拒绝挂起的审批请求并强行中止所有正在运行的 CLI 子进程，确定要退出吗？',
      buttons: ['取消', '仍要强制退出'],
      defaultId: 0,
      cancelId: 0,
    };
    const res = targetWindow
      ? await dialog.showMessageBox(targetWindow, messageOptions)
      : await dialog.showMessageBox(messageOptions);
    if (res.response !== 1) {
      return;
    }
  }

  isQuitting = true;
  app.quit();
}

function setupApplicationMenu(): void {
  if (process.platform === 'darwin') {
    const template: Electron.MenuItemConstructorOptions[] = [
      {
        label: app.name,
        submenu: [
          { role: 'about' },
          { type: 'separator' },
          { role: 'services' },
          { type: 'separator' },
          { role: 'hide' },
          { role: 'hideOthers' },
          { role: 'unhide' },
          { type: 'separator' },
          {
            label: `退出 ${app.name}`,
            accelerator: 'CmdOrCtrl+Q',
            click: () => {
              void requestAppQuit();
            },
          },
        ],
      },
      {
        label: '编辑',
        submenu: [
          { role: 'undo' },
          { role: 'redo' },
          { type: 'separator' },
          { role: 'cut' },
          { role: 'copy' },
          { role: 'paste' },
          { role: 'pasteAndMatchStyle' },
          { role: 'delete' },
          { role: 'selectAll' },
        ],
      },
      {
        label: '窗口',
        submenu: [
          { role: 'minimize' },
          { role: 'zoom' },
          { type: 'separator' },
          { role: 'front' },
        ],
      },
    ];
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
  } else {
    Menu.setApplicationMenu(null);
  }
}

function isAllowedNavigationUrl(targetUrl: string): boolean {
  if (process.env.ELECTRON_RENDERER_URL) {
    try {
      const target = new URL(targetUrl);
      const dev = new URL(process.env.ELECTRON_RENDERER_URL);
      if (target.origin === dev.origin) return true;
    } catch {
      return false;
    }
  }
  return targetUrl.startsWith('file://') && targetUrl.includes('/renderer/index.html');
}

function createWindow(boot: BootstrappedApp): BrowserWindow {
  const win = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 1200,
    minHeight: 720,
    title: 'BeeClaw',
    autoHideMenuBar: process.platform !== 'darwin',
    webPreferences: {
      preload: resolvePreloadPath(),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  if (process.platform !== 'darwin') {
    win.setMenuBarVisibility(false);
  }

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://github.com/')) {
      void shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  win.webContents.on('will-navigate', (event, url) => {
    if (!isAllowedNavigationUrl(url)) {
      event.preventDefault();
      boot.services.appLogger.logApp(
        'window.navigation_blocked',
        'Blocked unexpected top-level navigation',
        { url },
        'WARN',
      );
    }
  });

  win.webContents.on('render-process-gone', (_event, details) => {
    boot.services.appLogger.logApp(
      'window.render_process_gone',
      `Renderer process exited unexpectedly: ${details.reason}`,
      { reason: details.reason, exitCode: details.exitCode },
      'ERROR',
    );
    if (isQuitting || isCleaningUp || win.isDestroyed()) return;
    void dialog
      .showMessageBox(win, {
        type: 'error',
        title: '界面进程异常中断',
        message: `BeeClaw 界面意外中断（${details.reason}），后台任务数据已安全保存在本地数据库。`,
        buttons: ['重新加载界面', '退出应用'],
        defaultId: 0,
        cancelId: 0,
      })
      .then((res) => {
        if (res.response === 0 && !win.isDestroyed()) {
          win.reload();
        } else {
          void requestAppQuit();
        }
      });
  });

  const unregister = boot.services.eventBus.registerTarget(win.webContents);

  win.on('close', (event) => {
    if (isQuitting || isCleaningUp || !boot.db.open) {
      return;
    }
    const closeBehavior = boot.services.settingsRepo.getAll().closeBehavior;
    if (shouldMinimizeToTrayOnClose(closeBehavior, isQuitting, trayManager?.isAvailable() ?? false)) {
      event.preventDefault();
      win.hide();
      boot.services.appLogger.logApp('window.minimized_to_tray', 'Minimized main window to tray');
      return;
    }
    event.preventDefault();
    void requestAppQuit();
  });

  win.on('closed', () => {
    unregister();
    boot.services.setActiveDrawerReqId(null);
    if (mainWindow === win) {
      mainWindow = null;
    }
  });

  if (process.env.ELECTRON_RENDERER_URL) {
    void win.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    void win.loadFile(path.join(__dirname, '../renderer/index.html'));
  }

  return win;
}

if (gotSingleInstanceLock) {
  process.on('uncaughtException', (error) => {
    bootstrapped?.services.appLogger.logApp(
      'app.uncaught_exception',
      error.stack || error.message,
      { name: error.name },
      'ERROR',
    );
  });

  process.on('unhandledRejection', (reason) => {
    const msg = reason instanceof Error ? reason.stack || reason.message : String(reason);
    bootstrapped?.services.appLogger.logApp('app.unhandled_rejection', msg, undefined, 'ERROR');
  });

  app.on('second-instance', () => {
    showMainWindow();
  });

  void app.whenReady().then(async () => {
    await initLoginShellPath();
    setupApplicationMenu();
  const userDataDir = app.getPath('userData');
  let electronLogsDir: string | undefined;
  try {
    electronLogsDir = app.getPath('logs');
  } catch {
    electronLogsDir = undefined;
  }
  const logsDir = resolvePlatformLogsDir({
    userDataDir,
    electronLogsDir,
    hasCustomUserDataDir: Boolean(process.env.BEECLAW_USER_DATA_DIR),
  });

  bootstrapped = await createBootstrappedApp({
    userDataDir,
    logsDir,
    dialogPort: createDialogPort(),
    stepDelayMs: process.env.BEECLAW_FAST_MOCK === '1' ? 5 : 25,
    routerRetryBaseDelayMs: process.env.BEECLAW_FAST_MOCK === '1' ? 5 : 1000,
    isUnsignedMac: () =>
      detectUnsignedMac({
        isPackaged: app.isPackaged,
        appBundlePath: app.isPackaged ? path.resolve(process.execPath, '../../..') : undefined,
      }),
    beforeUpdateInstall: async () => {
      isQuitting = true;
      isCleaningUp = true;
      clearStartupUpdateTimer();
      trayManager?.destroy();
      await bootstrapped?.shutdown();
    },
    onRequirementNotification: (req) => {
      if (
        isQuitting ||
        isCleaningUp ||
        !bootstrapped ||
        !bootstrapped.db.open ||
        !notificationService
      ) {
        return;
      }
      const settings = bootstrapped.services.settingsRepo.getAll();
      const visible = Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible());
      const focused = Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused());
      notificationService.notifyIfNeeded(req, {
        notifyAll: settings.notifyAll,
        isWindowFocused: focused,
        isWindowVisible: visible,
        isCurrentDrawerOpen: bootstrapped.services.getActiveDrawerReqId() === req.id,
      });
    },
    onTrayRefresh: () => {
      if (isQuitting || isCleaningUp || !bootstrapped || !bootstrapped.db.open) return;
      trayManager?.refreshMenu();
    },
  });

  notificationService = new NotificationService({
    eventBus: bootstrapped.services.eventBus,
    logger: bootstrapped.services.appLogger,
    onShowWindow: showMainWindow,
  });

  trayManager = new TrayManager({
    getCounts: () => {
      if (!bootstrapped || !bootstrapped.db.open || isQuitting || isCleaningUp) {
        return {
          runningCount: 0,
          queuedCount: 0,
          pausedCount: 0,
          activeBlockingCount: 0,
          activeProjectPausedCount: 0,
        };
      }
      const reqRepo = bootstrapped.services.reqRepo;
      const active = bootstrapped.services.projectRepo.getActive();
      return reqRepo.getGlobalTrayCounts(active?.id ?? null);
    },
    onShowWindow: showMainWindow,
    onPauseAllProjects: async () => {
      if (isQuitting || isCleaningUp || !bootstrapped || !bootstrapped.db.open) return;
      await bootstrapped.services.scheduler.pauseAllProjects();
      trayManager?.refreshMenu();
    },
    onResumeActiveProject: async () => {
      if (isQuitting || isCleaningUp || !bootstrapped || !bootstrapped.db.open) return;
      const active = bootstrapped.services.projectRepo.getActive();
      if (active) {
        await bootstrapped.services.scheduler.resumeAll(active.id);
      }
      trayManager?.refreshMenu();
    },
    onResumeAllPausedProjects: async () => {
      if (isQuitting || isCleaningUp || !bootstrapped || !bootstrapped.db.open) return;
      for (const project of bootstrapped.services.projectRepo.list()) {
        await bootstrapped.services.scheduler.resumeAll(project.id);
      }
      trayManager?.refreshMenu();
    },
    onRequestQuit: requestAppQuit,
  });

  if (process.env.BEECLAW_DISABLE_TRAY !== '1') {
    trayManager.init();
  }

  registerAllIpcHandlers(ipcMain, bootstrapped.services);
  mainWindow = createWindow(bootstrapped);

  if (
    bootstrapped.services.settingsRepo.getAll().autoCheckUpdate &&
    app.isPackaged &&
    !process.env.BEECLAW_USER_DATA_DIR
  ) {
    startupUpdateTimer = setTimeout(() => {
      startupUpdateTimer = null;
      if (isQuitting || isCleaningUp || !bootstrapped || !bootstrapped.db.open) return;
      void bootstrapped.services.updaterService.checkForUpdates();
    }, 8000);
    startupUpdateTimer.unref();
  }

    app.on('activate', () => {
      if (!mainWindow || mainWindow.isDestroyed() || BrowserWindow.getAllWindows().length === 0) {
        if (bootstrapped) {
          mainWindow = createWindow(bootstrapped);
        }
      } else {
        showMainWindow();
      }
    });
  });
}

app.on('before-quit', (event) => {
  if (bootstrapped && !isCleaningUp) {
    event.preventDefault();
    isQuitting = true;
    isCleaningUp = true;
    clearStartupUpdateTimer();
    trayManager?.destroy();
    void bootstrapped.shutdown().finally(() => {
      app.quit();
    });
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' && !trayManager?.isAvailable()) {
    app.quit();
  }
});
