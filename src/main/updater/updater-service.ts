import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';
import { APP_VERSION, ERROR_CODES } from '@shared/constants';
import type { UpdaterStateEvent } from '@shared/ipc';
import { BeeclawError } from '@shared/result';
import type { BackupService } from '@main/backup/backup-service';
import type { RequirementRepository } from '@main/db/repositories/requirement-repository';
import type { IpcEventBus } from '@main/ipc/event-bus';
import type { AppLogger } from '@main/logging/app-logger';

const execFileAsync = promisify(execFile);
const nodeRequire = createRequire(import.meta.url);

export interface AutoUpdaterUpdateInfo {
  version?: string;
  releaseNotes?: string | Array<{ note?: string | null }> | null;
}

export interface AutoUpdaterProgressInfo {
  percent?: number;
}

export interface AutoUpdaterDriver {
  on(event: 'checking-for-update', listener: () => void): void;
  on(event: 'update-available', listener: (info: AutoUpdaterUpdateInfo) => void): void;
  on(event: 'update-not-available', listener: (info: AutoUpdaterUpdateInfo) => void): void;
  on(event: 'download-progress', listener: (progress: AutoUpdaterProgressInfo) => void): void;
  on(event: 'update-downloaded', listener: (info: AutoUpdaterUpdateInfo) => void): void;
  on(event: 'error', listener: (error: Error) => void): void;
  checkForUpdates(): Promise<unknown>;
  downloadUpdate(): Promise<unknown>;
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void;
}

interface RawElectronUpdater {
  autoDownload: boolean;
  autoInstallOnAppQuit: boolean;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  checkForUpdates(): Promise<unknown>;
  downloadUpdate(): Promise<unknown>;
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void;
}

function createElectronAutoUpdaterDriver(): AutoUpdaterDriver | null {
  try {
    const mod = nodeRequire('electron-updater') as { autoUpdater?: RawElectronUpdater };
    const updater = mod?.autoUpdater;
    if (!updater) return null;
    updater.autoDownload = false;
    updater.autoInstallOnAppQuit = false;
    return {
      on(event, listener) {
        updater.on(event, listener as (...args: unknown[]) => void);
      },
      checkForUpdates() {
        return updater.checkForUpdates();
      },
      downloadUpdate() {
        return updater.downloadUpdate();
      },
      quitAndInstall(isSilent = false, isForceRunAfter = true) {
        updater.quitAndInstall(isSilent, isForceRunAfter);
      },
    };
  } catch {
    return null;
  }
}

function normalizeReleaseNotes(
  raw: AutoUpdaterUpdateInfo['releaseNotes'],
): string | undefined {
  if (typeof raw === 'string') return raw.trim() || undefined;
  if (Array.isArray(raw)) {
    const joined = raw
      .map((entry) => entry?.note?.trim() ?? '')
      .filter(Boolean)
      .join('\n\n');
    return joined || undefined;
  }
  return undefined;
}

/**
 * Checks whether the current macOS bundle lacks a valid Developer ID signature / notarization.
 * Unpackaged dev builds and ad-hoc / unsigned bundles cannot self-replace via Squirrel.Mac.
 */
export async function detectUnsignedMac(options?: {
  platform?: NodeJS.Platform;
  isPackaged?: boolean;
  appBundlePath?: string;
}): Promise<boolean> {
  const platform = options?.platform ?? process.platform;
  if (platform !== 'darwin') {
    return false;
  }
  if (!options?.isPackaged) {
    return true;
  }
  const bundlePath = options.appBundlePath ?? process.execPath;
  try {
    const { stdout, stderr } = await execFileAsync('codesign', ['-dv', bundlePath], {
      encoding: 'utf8',
    });
    const combined = `${stdout}\n${stderr}`;
    if (/Signature=adhoc/i.test(combined) || /not signed/i.test(combined)) {
      return true;
    }
    return false;
  } catch {
    return true;
  }
}

export interface UpdaterServiceOptions {
  reqRepo: RequirementRepository;
  backupService: BackupService;
  eventBus: IpcEventBus;
  logger?: AppLogger;
  driver?: AutoUpdaterDriver | null;
  currentVersion?: string;
  releaseRepoUrl?: string;
  isUnsignedMac?: () => Promise<boolean>;
  beforeInstall?: () => Promise<void>;
}

export class UpdaterService {
  private readonly currentVersion: string;
  private readonly releaseRepoUrl: string;
  private readonly driver: AutoUpdaterDriver | null;
  private state: UpdaterStateEvent;
  private listenersAttached = false;

  constructor(private readonly options: UpdaterServiceOptions) {
    this.currentVersion = options.currentVersion ?? APP_VERSION;
    this.releaseRepoUrl = (options.releaseRepoUrl ?? 'https://github.com/RDSunhy/BeeClaw').replace(
      /\/+$/,
      '',
    );
    this.driver =
      options.driver !== undefined ? options.driver : createElectronAutoUpdaterDriver();
    this.state = {
      status: 'idle',
      version: this.currentVersion,
      message: `当前版本 ${this.currentVersion}`,
    };
    this.attachDriverListeners();
  }

  getState(): UpdaterStateEvent {
    return { ...this.state };
  }

  private buildDownloadUrl(version?: string): string {
    return version
      ? `${this.releaseRepoUrl}/releases/tag/v${version.replace(/^v/, '')}`
      : `${this.releaseRepoUrl}/releases/latest`;
  }

  private setState(next: UpdaterStateEvent): UpdaterStateEvent {
    this.state = next;
    this.options.eventBus.emitUpdaterState(next);
    return next;
  }

  private attachDriverListeners(): void {
    if (!this.driver || this.listenersAttached) return;
    this.listenersAttached = true;

    this.driver.on('checking-for-update', () => {
      this.setState({
        status: 'checking',
        version: this.currentVersion,
        message: '正在检查 GitHub Releases 更新...',
      });
    });

    this.driver.on('update-available', (info) => {
      const version = info.version || this.currentVersion;
      this.setState({
        status: 'available',
        version,
        releaseNotes: normalizeReleaseNotes(info.releaseNotes),
        downloadUrl: this.buildDownloadUrl(version),
        message: `发现新版本 v${version}`,
      });
    });

    this.driver.on('update-not-available', (info) => {
      const version = info.version || this.currentVersion;
      this.setState({
        status: 'not-available',
        version,
        message: `当前已是最新版本（v${this.currentVersion}）`,
      });
    });

    this.driver.on('download-progress', (progress) => {
      const percent = Math.max(0, Math.min(100, Math.round(progress.percent ?? 0)));
      this.setState({
        status: 'downloading',
        version: this.state.version,
        downloadUrl: this.state.downloadUrl,
        percent,
        message: `正在下载更新（${percent}%）...`,
      });
    });

    this.driver.on('update-downloaded', (info) => {
      const version = info.version || this.state.version || this.currentVersion;
      this.setState({
        status: 'downloaded',
        version,
        releaseNotes: normalizeReleaseNotes(info.releaseNotes) ?? this.state.releaseNotes,
        downloadUrl: this.buildDownloadUrl(version),
        percent: 100,
        message: `更新包 v${version} 已就绪，可重启安装`,
      });
    });

    this.driver.on('error', (err) => {
      this.options.logger?.logApp(
        'updater.error',
        `Updater driver error: ${err.message}`,
        { status: this.state.status },
        'WARN',
      );
      this.setState({
        status: 'error',
        version: this.state.version,
        downloadUrl: this.buildDownloadUrl(this.state.version),
        message: `检查/下载更新失败：${err.message}`,
      });
    });
  }

  private async isUnsignedMac(): Promise<boolean> {
    if (this.options.isUnsignedMac) {
      return this.options.isUnsignedMac();
    }
    return detectUnsignedMac({ isPackaged: false });
  }

  async checkForUpdates(): Promise<UpdaterStateEvent> {
    this.options.logger?.logApp('updater.check.start', 'Checking for updates', {
      currentVersion: this.currentVersion,
    });
    this.setState({
      status: 'checking',
      version: this.currentVersion,
      message: '正在检查 GitHub Releases 更新...',
    });

    if (!this.driver) {
      return this.setState({
        status: 'error',
        version: this.currentVersion,
        downloadUrl: this.buildDownloadUrl(),
        message: 'electron-updater 模块不可用，请前往 GitHub Releases 查看版本。',
      });
    }

    try {
      await this.driver.checkForUpdates();
      if (this.state.status === 'available' && (await this.isUnsignedMac())) {
        return this.setState({
          ...this.state,
          message: `发现新版本 v${this.state.version}（macOS 未签名包支持前往 GitHub Releases 下载 DMG 手动替换）`,
        });
      }
      if (this.state.status === 'checking') {
        return this.setState({
          status: 'not-available',
          version: this.currentVersion,
          message: `当前已是最新版本（v${this.currentVersion}）`,
        });
      }
      return this.getState();
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.options.logger?.logApp('updater.check.failed', msg, undefined, 'WARN');
      return this.setState({
        status: 'error',
        version: this.currentVersion,
        downloadUrl: this.buildDownloadUrl(),
        message: `检查更新失败：${msg}`,
      });
    }
  }

  async downloadUpdate(): Promise<UpdaterStateEvent> {
    const targetVersion =
      this.state.version && this.state.version !== this.currentVersion
        ? this.state.version
        : undefined;
    const downloadUrl = this.state.downloadUrl ?? this.buildDownloadUrl(targetVersion);

    if (await this.isUnsignedMac()) {
      this.options.logger?.logApp(
        'updater.download.unsigned_mac',
        'Unsigned macOS build cannot auto-replace; directing user to GitHub DMG',
        { downloadUrl },
        'WARN',
      );
      return this.setState({
        status: 'unsupported-unsigned',
        version: this.state.version,
        downloadUrl,
        message:
          '当前 macOS 应用未签名公证，无法原地自动更新，请前往 GitHub Releases 下载 DMG 手动替换。',
      });
    }

    if (!this.driver) {
      return this.setState({
        status: 'error',
        version: this.state.version,
        downloadUrl,
        message: 'electron-updater 模块不可用，无法自动下载。',
      });
    }

    try {
      this.setState({
        status: 'downloading',
        version: this.state.version,
        downloadUrl,
        percent: 0,
        message: '正在下载更新...',
      });
      await this.driver.downloadUpdate();
      if (this.state.status === 'downloading') {
        this.setState({
          status: 'downloaded',
          version: this.state.version,
          downloadUrl,
          percent: 100,
          message: `更新包已就绪，可重启安装`,
        });
      }
      return this.getState();
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      this.options.logger?.logApp('updater.download.failed', msg, undefined, 'WARN');
      return this.setState({
        status: 'error',
        version: this.state.version,
        downloadUrl,
        message: `下载更新失败：${msg}`,
      });
    }
  }

  async installUpdate(options?: { confirm?: boolean }): Promise<{
    started: boolean;
    snapshotPath?: string;
    unsupportedUnsigned?: boolean;
    downloadUrl?: string;
  }> {
    if (options?.confirm === false) {
      throw new BeeclawError(
        ERROR_CODES.ERR_VALIDATION_FAILED,
        '请确认后再执行更新安装',
      );
    }

    // Gate 1: Cross-all-projects active & H1 guardrail tasks MUST block restart/install
    const blockingCount = this.options.reqRepo.countAllActiveAcrossAllProjects();
    if (blockingCount > 0) {
      this.options.logger?.logApp(
        'updater.install.blocked_active_tasks',
        `Blocked update installation due to ${blockingCount} active/H1 tasks across projects`,
        { blockingCount },
        'WARN',
      );
      throw new BeeclawError(
        ERROR_CODES.ERR_ACTIVE_TASKS_BLOCKING,
        `当前全部项目共有 ${blockingCount} 个活跃或 H1 挂起任务，请先暂停全部项目活跃任务后再升级`,
        { blockingCount },
      );
    }

    const targetVersion =
      this.state.version && this.state.version !== this.currentVersion
        ? this.state.version
        : undefined;
    const downloadUrl = this.state.downloadUrl ?? this.buildDownloadUrl(targetVersion);

    if (await this.isUnsignedMac()) {
      const { filePath: snapshotPath } = this.options.backupService.createPreUpdateSnapshot();
      this.setState({
        status: 'unsupported-unsigned',
        version: this.state.version,
        downloadUrl,
        message:
          '已为您创建升级前配置快照。当前 macOS 应用未签名公证，请前往 GitHub Releases 下载 DMG 手动替换。',
      });
      return {
        started: false,
        snapshotPath,
        unsupportedUnsigned: true,
        downloadUrl,
      };
    }

    // Gate 2: Ensure update package is downloaded before snapshot/teardown/quitAndInstall
    if (this.state.status !== 'downloaded') {
      throw new BeeclawError(
        ERROR_CODES.ERR_UPDATE_NOT_READY,
        '更新包尚未下载完成，请先下载更新后再安装',
      );
    }

    // Gate 3: Always write a pre-update global configuration snapshot before replacing/quitting
    const { filePath: snapshotPath } = this.options.backupService.createPreUpdateSnapshot();

    if (!this.driver) {
      return { started: false, snapshotPath };
    }

    this.options.logger?.logApp('updater.install.start', 'Starting quitAndInstall', {
      snapshotPath,
      targetVersion: this.state.version,
    });
    await this.options.beforeInstall?.();
    this.driver.quitAndInstall(false, true);
    return {
      started: true,
      snapshotPath,
    };
  }
}
