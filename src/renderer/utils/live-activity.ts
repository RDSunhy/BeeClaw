import type { WorkerEventDto } from '@shared/domain';

export type LiveActivityKind = 'command' | 'thinking' | 'tool' | 'file' | 'message' | 'error';

export interface LiveActivitySnapshot {
  kind: LiveActivityKind;
  text: string;
  updatedAt: string;
}

const MAX_SNIPPET_LENGTH = 90;

function compactSnippet(raw: unknown): string {
  const normalized = String(raw ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!normalized) return '';
  if (normalized.length <= MAX_SNIPPET_LENGTH) return normalized;
  return `${normalized.slice(0, MAX_SNIPPET_LENGTH - 1)}…`;
}

/** Formats a worker event into a compact single-line live activity summary for the dock and CARD-12. */
export function formatWorkerEventActivity(ev: WorkerEventDto): LiveActivitySnapshot | null {
  switch (ev.eventType) {
    case 'command': {
      const cmd = compactSnippet(ev.payload.command);
      if (!cmd) return null;
      return {
        kind: 'command',
        text: `正在执行：${cmd}`,
        updatedAt: ev.createdAt,
      };
    }
    case 'mcp_call': {
      const toolName = compactSnippet(
        ev.payload.tool ?? ev.payload.toolName ?? ev.payload.name ?? ev.payload.summary,
      );
      if (!toolName) return null;
      return {
        kind: 'tool',
        text: `调用工具：${toolName}`,
        updatedAt: ev.createdAt,
      };
    }
    case 'file_change': {
      const filePath = compactSnippet(ev.payload.path ?? ev.payload.filePath);
      if (!filePath) return null;
      return {
        kind: 'file',
        text: `修改文件：${filePath}`,
        updatedAt: ev.createdAt,
      };
    }
    case 'thinking': {
      const snippet = compactSnippet(ev.payload.text);
      if (!snippet) return null;
      return {
        kind: 'thinking',
        text: `思考中：${snippet}`,
        updatedAt: ev.createdAt,
      };
    }
    case 'message': {
      const snippet = compactSnippet(ev.payload.text);
      if (!snippet) return null;
      return {
        kind: 'message',
        text: snippet,
        updatedAt: ev.createdAt,
      };
    }
    case 'error': {
      const msg = compactSnippet(ev.payload.message);
      if (!msg) return null;
      return {
        kind: 'error',
        text: `异常：${msg}`,
        updatedAt: ev.createdAt,
      };
    }
    default:
      return null;
  }
}

/** Formats elapsed time from an ISO start timestamp into mm:ss (or hh:mm:ss above 1h). */
export function formatElapsedTimer(startedAt: string | null | undefined, nowMs: number): string {
  if (!startedAt) return '00:00';
  const startMs = Date.parse(startedAt);
  if (!Number.isFinite(startMs)) return '00:00';
  const totalSeconds = Math.max(0, Math.floor((nowMs - startMs) / 1000));
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  const mm = String(minutes).padStart(2, '0');
  const ss = String(seconds).padStart(2, '0');
  if (hours > 0) {
    return `${String(hours).padStart(2, '0')}:${mm}:${ss}`;
  }
  return `${mm}:${ss}`;
}

/** Formats finished stage duration between ISO timestamps into compact human-readable text. */
export function formatStageDuration(
  startedAt: string | null | undefined,
  endedAt: string | null | undefined,
): string | null {
  if (!startedAt || !endedAt) return null;
  const startMs = Date.parse(startedAt);
  const endMs = Date.parse(endedAt);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) return null;
  const totalSeconds = Math.round((endMs - startMs) / 1000);
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const rem = totalSeconds % 60;
  return rem > 0 ? `${minutes}m ${rem}s` : `${minutes}m`;
}
