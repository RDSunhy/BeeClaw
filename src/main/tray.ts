import { Menu, Tray, nativeImage, type NativeImage } from 'electron';
import zlib from 'node:zlib';

export interface TrayCountsSnapshot {
  runningCount: number;
  queuedCount: number;
  pausedCount: number;
  activeBlockingCount: number;
  activeProjectPausedCount?: number;
}

export interface TrayMenuState {
  statusLabel: string;
  actionKind: 'pause' | 'resume' | 'none';
  actionLabel: string;
  resumeScope?: 'active' | 'all';
}

export function shouldMinimizeToTrayOnClose(
  closeBehavior: 'tray' | 'quit',
  isQuitting: boolean,
  isTrayAvailable = true,
): boolean {
  return closeBehavior === 'tray' && !isQuitting && isTrayAvailable;
}

export function buildTrayMenuState(counts: TrayCountsSnapshot): TrayMenuState {
  const activeCount = counts.activeBlockingCount;
  const statusLabel = `运行 ${counts.runningCount} · 排队 ${counts.queuedCount} · 暂停 ${counts.pausedCount}`;
  if (activeCount > 0) {
    return {
      statusLabel,
      actionKind: 'pause',
      actionLabel: '全局暂停全部活跃任务',
    };
  }
  if (counts.pausedCount > 0) {
    const hasActivePaused = (counts.activeProjectPausedCount ?? counts.pausedCount) > 0;
    return {
      statusLabel,
      actionKind: 'resume',
      actionLabel: hasActivePaused ? '恢复当前项目已暂停任务' : '恢复全部项目已暂停任务',
      resumeScope: hasActivePaused ? 'active' : 'all',
    };
  }
  return {
    statusLabel,
    actionKind: 'none',
    actionLabel: '当前无运行中或已暂停任务',
  };
}

function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Buffer): Buffer {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

/** Creates an in-memory 16x16 hexagon/bee-dot PNG tray icon without external image assets. */
export function createTrayNativeImage(): NativeImage {
  const width = 16;
  const height = 16;
  const raw = Buffer.alloc(height * (1 + width * 4), 0);
  const cx = 7.5;
  const cy = 7.5;

  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (1 + width * 4);
    raw[rowStart] = 0;
    for (let x = 0; x < width; x += 1) {
      const dx = Math.abs(x - cx);
      const dy = Math.abs(y - cy);
      const hexDist = Math.max(dx * 0.866 + dy * 0.5, dy);
      const inOuter = hexDist <= 6.2;
      const inInnerHole = dx * dx + dy * dy <= 2.3;
      const offset = rowStart + 1 + x * 4;
      if (inOuter && !inInnerHole) {
        raw[offset] = 0xf5;
        raw[offset + 1] = 0x9e;
        raw[offset + 2] = 0x0b;
        raw[offset + 3] = 0xff;
      }
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const compressed = zlib.deflateSync(raw);
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', compressed),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);

  const img = nativeImage.createFromBuffer(png);
  if (process.platform === 'darwin') {
    img.setTemplateImage(true);
  }
  return img;
}

export interface TrayManagerOptions {
  getCounts: () => TrayCountsSnapshot;
  onShowWindow: () => void;
  onPauseAllProjects: () => Promise<void>;
  onResumeActiveProject: () => Promise<void>;
  onResumeAllPausedProjects?: () => Promise<void>;
  onRequestQuit: () => Promise<void>;
}

export class TrayManager {
  private tray: Tray | null = null;

  constructor(private readonly options: TrayManagerOptions) {}

  isAvailable(): boolean {
    return this.tray !== null;
  }

  init(): void {
    if (this.tray) return;
    try {
      this.tray = new Tray(createTrayNativeImage());
      this.tray.setToolTip('BeeClaw');
      this.tray.on('click', () => {
        this.options.onShowWindow();
      });
      this.tray.on('double-click', () => {
        this.options.onShowWindow();
      });
      this.refreshMenu();
    } catch {
      // Headless or restricted desktop environments may disallow Tray creation
      this.tray = null;
    }
  }

  refreshMenu(): void {
    if (!this.tray) return;
    const state = buildTrayMenuState(this.options.getCounts());
    const menu = Menu.buildFromTemplate([
      {
        label: '显示 BeeClaw 主窗口',
        click: () => this.options.onShowWindow(),
      },
      { type: 'separator' },
      {
        label: state.statusLabel,
        enabled: false,
      },
      {
        label: state.actionLabel,
        enabled: state.actionKind !== 'none',
        click: () => {
          if (state.actionKind === 'pause') {
            void this.options.onPauseAllProjects();
          } else if (state.actionKind === 'resume') {
            if (state.resumeScope === 'all' && this.options.onResumeAllPausedProjects) {
              void this.options.onResumeAllPausedProjects();
            } else {
              void this.options.onResumeActiveProject();
            }
          }
        },
      },
      { type: 'separator' },
      {
        label: '退出应用',
        click: () => {
          void this.options.onRequestQuit();
        },
      },
    ]);
    this.tray.setContextMenu(menu);
  }

  destroy(): void {
    if (!this.tray) return;
    this.tray.destroy();
    this.tray = null;
  }
}
