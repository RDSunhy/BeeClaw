import fs from 'node:fs';
import path from 'node:path';
import { redactText, redactValue } from './redaction';

export type LogLevel = 'DEBUG' | 'INFO' | 'WARN' | 'ERROR';
export type LogChannel = 'app' | 'router' | 'worker';

export interface LogEntryInput {
  level?: LogLevel;
  channel: LogChannel;
  reqId?: number;
  stageId?: string;
  roleSlug?: string;
  event: string;
  msg: string;
  meta?: Record<string, unknown>;
}

export interface AppLoggerOptions {
  logsDir: string;
  level?: 'INFO' | 'DEBUG';
  maxFileBytes?: number;
  maxBackups?: number;
}

const DEFAULT_MAX_FILE_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_BACKUPS = 5;
const WORKER_DEBUG_FLUSH_INTERVAL_MS = 50;
const WORKER_DEBUG_BATCH_MAX_LINES = 64;
const WORKER_DEBUG_BATCH_MAX_BYTES = 64 * 1024;

export function resolvePlatformLogsDir(options: {
  platform?: NodeJS.Platform;
  userDataDir: string;
  electronLogsDir?: string;
  hasCustomUserDataDir?: boolean;
}): string {
  if (options.hasCustomUserDataDir) {
    return path.join(options.userDataDir, 'logs');
  }
  const platform = options.platform ?? process.platform;
  if (platform === 'darwin' && options.electronLogsDir) {
    return options.electronLogsDir;
  }
  return path.join(options.userDataDir, 'logs');
}

function formatLocalDateStamp(now = new Date()): string {
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function sanitizeRoleSlug(roleSlug?: string): string {
  const cleaned = (roleSlug ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return cleaned || 'worker';
}

export class AppLogger {
  private readonly logsDir: string;
  private level: 'INFO' | 'DEBUG';
  private readonly maxFileBytes: number;
  private readonly maxBackups: number;
  private readonly bufferedLines = new Map<string, { lines: string[]; bytes: number }>();
  private readonly activeAsyncFiles = new Set<string>();
  private flushTimer: NodeJS.Timeout | null = null;
  private flushChain: Promise<void> = Promise.resolve();

  constructor(options: AppLoggerOptions) {
    this.logsDir = options.logsDir;
    this.level = options.level ?? 'INFO';
    this.maxFileBytes = Math.max(128, options.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES);
    this.maxBackups = Math.max(1, options.maxBackups ?? DEFAULT_MAX_BACKUPS);
  }

  getLogsDir(): string {
    return this.logsDir;
  }

  getLevel(): 'INFO' | 'DEBUG' {
    return this.level;
  }

  setLevel(level: 'INFO' | 'DEBUG'): void {
    this.level = level;
  }

  resolveLogFilePath(entry: Pick<LogEntryInput, 'channel' | 'reqId' | 'roleSlug'>, now = new Date()): string {
    if (entry.channel === 'worker') {
      const reqPart = typeof entry.reqId === 'number' && Number.isFinite(entry.reqId) ? entry.reqId : 0;
      const rolePart = sanitizeRoleSlug(entry.roleSlug);
      return path.join(this.logsDir, 'workers', `req-${reqPart}-${rolePart}.log`);
    }
    const dateStamp = formatLocalDateStamp(now);
    const prefix = entry.channel === 'router' ? 'router' : 'app';
    return path.join(this.logsDir, `${prefix}-${dateStamp}.log`);
  }

  private rotateIfNeeded(filePath: string, incomingBytes: number): void {
    if (!fs.existsSync(filePath)) return;
    let currentSize = 0;
    try {
      currentSize = fs.statSync(filePath).size;
    } catch {
      return;
    }
    if (currentSize + incomingBytes <= this.maxFileBytes) {
      return;
    }

    for (let idx = this.maxBackups; idx >= 1; idx -= 1) {
      const src = idx === 1 ? filePath : `${filePath}.${idx - 1}`;
      const dest = `${filePath}.${idx}`;
      if (!fs.existsSync(src)) continue;
      if (idx === this.maxBackups && fs.existsSync(dest)) {
        fs.rmSync(dest, { force: true });
      }
      fs.renameSync(src, dest);
    }
  }

  log(entry: LogEntryInput): void {
    const level: LogLevel = entry.level ?? 'INFO';
    if (level === 'DEBUG' && this.level !== 'DEBUG') {
      return;
    }

    const now = new Date();
    const record: Record<string, unknown> = {
      ts: now.toISOString(),
      level,
      channel: entry.channel,
      ...(entry.reqId !== undefined ? { reqId: entry.reqId } : {}),
      ...(entry.stageId !== undefined ? { stageId: entry.stageId } : {}),
      event: redactText(entry.event),
      msg: redactText(entry.msg),
      ...(entry.meta !== undefined ? { meta: redactValue(entry.meta) } : {}),
    };

    const sanitizedLine = `${JSON.stringify(record)}\n`;
    const filePath = this.resolveLogFilePath(entry, now);
    const shouldBuffer =
      (entry.channel === 'worker' && level === 'DEBUG') || this.activeAsyncFiles.has(filePath);
    if (shouldBuffer) {
      this.enqueueBufferedLine(filePath, sanitizedLine);
      return;
    }

    const pending = this.bufferedLines.get(filePath);
    let combined = sanitizedLine;
    if (pending && pending.lines.length > 0) {
      this.bufferedLines.delete(filePath);
      combined = `${pending.lines.join('')}${sanitizedLine}`;
    }
    this.writeChunkSync(filePath, combined);
  }

  private writeChunkSync(filePath: string, chunk: string): void {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    this.rotateIfNeeded(filePath, Buffer.byteLength(chunk, 'utf8'));
    fs.appendFileSync(filePath, chunk, 'utf8');
  }

  private enqueueBufferedLine(filePath: string, line: string): void {
    const lineBytes = Buffer.byteLength(line, 'utf8');
    let entry = this.bufferedLines.get(filePath);
    if (!entry) {
      entry = { lines: [], bytes: 0 };
      this.bufferedLines.set(filePath, entry);
    }
    entry.lines.push(line);
    entry.bytes += lineBytes;

    if (
      entry.lines.length >= WORKER_DEBUG_BATCH_MAX_LINES ||
      entry.bytes >= WORKER_DEBUG_BATCH_MAX_BYTES
    ) {
      if (this.flushTimer) {
        clearTimeout(this.flushTimer);
        this.flushTimer = null;
      }
      void this.flush();
      return;
    }

    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null;
        void this.flush();
      }, WORKER_DEBUG_FLUSH_INTERVAL_MS);
      this.flushTimer.unref();
    }
  }

  /** Flushes all buffered worker debug log lines asynchronously in FIFO order. */
  async flush(): Promise<void> {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }

    const nextFlush = this.flushChain.then(async () => {
      while (this.bufferedLines.size > 0) {
        const snapshot = Array.from(this.bufferedLines.entries());
        this.bufferedLines.clear();
        for (const [filePath, bucket] of snapshot) {
          if (bucket.lines.length === 0) continue;
          const payload = bucket.lines.join('');
          this.activeAsyncFiles.add(filePath);
          try {
            await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
            this.rotateIfNeeded(filePath, Buffer.byteLength(payload, 'utf8'));
            await fs.promises.appendFile(filePath, payload, 'utf8');
          } finally {
            this.activeAsyncFiles.delete(filePath);
          }
        }
      }
    });

    this.flushChain = nextFlush.catch(() => undefined);
    await nextFlush;
  }

  /** Synchronously flushes any un-dispatched buffered log lines (used during shutdown/cleanup). */
  flushSync(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.bufferedLines.size === 0) return;
    const snapshot = Array.from(this.bufferedLines.entries());
    this.bufferedLines.clear();
    for (const [filePath, bucket] of snapshot) {
      if (bucket.lines.length === 0) continue;
      this.writeChunkSync(filePath, bucket.lines.join(''));
    }
  }

  info(channel: LogChannel, event: string, msg: string, meta?: Record<string, unknown>): void {
    this.log({ level: 'INFO', channel, event, msg, meta });
  }

  debug(channel: LogChannel, event: string, msg: string, meta?: Record<string, unknown>): void {
    this.log({ level: 'DEBUG', channel, event, msg, meta });
  }

  warn(channel: LogChannel, event: string, msg: string, meta?: Record<string, unknown>): void {
    this.log({ level: 'WARN', channel, event, msg, meta });
  }

  error(channel: LogChannel, event: string, msg: string, meta?: Record<string, unknown>): void {
    this.log({ level: 'ERROR', channel, event, msg, meta });
  }

  logApp(
    event: string,
    msg: string,
    meta?: Record<string, unknown>,
    level: LogLevel = 'INFO',
  ): void {
    this.log({ level, channel: 'app', event, msg, meta });
  }

  logRouter(
    event: string,
    msg: string,
    meta?: Record<string, unknown>,
    level: LogLevel = 'INFO',
  ): void {
    this.log({ level, channel: 'router', event, msg, meta });
  }

  logWorker(params: {
    reqId: number;
    stageId?: string;
    roleSlug?: string;
    level?: LogLevel;
    event: string;
    msg: string;
    meta?: Record<string, unknown>;
  }): void {
    this.log({
      level: params.level ?? 'INFO',
      channel: 'worker',
      reqId: params.reqId,
      stageId: params.stageId,
      roleSlug: params.roleSlug,
      event: params.event,
      msg: params.msg,
      meta: params.meta,
    });
  }

  cleanupExpiredLogs(retentionDays: number, nowMs = Date.now()): number {
    this.flushSync();
    if (!fs.existsSync(this.logsDir)) return 0;
    const maxAgeMs = Math.max(1, retentionDays) * 86_400_000;
    const cutoffMs = nowMs - maxAgeMs;
    const scanDirs = [this.logsDir, path.join(this.logsDir, 'workers')];
    let deleted = 0;

    for (const dir of scanDirs) {
      if (!fs.existsSync(dir)) continue;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        if (!/\.log(\.\d+)?$/.test(entry.name)) continue;
        const fullPath = path.join(dir, entry.name);
        try {
          const stat = fs.statSync(fullPath);
          if (stat.mtimeMs < cutoffMs) {
            fs.rmSync(fullPath, { force: true });
            deleted += 1;
          }
        } catch {
          // Ignore disappeared files during log cleanup
        }
      }
    }

    return deleted;
  }
}
