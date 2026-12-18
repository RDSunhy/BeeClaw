import type { RouterThoughtPayload, WorkerEventDto } from '@shared/domain';
import type { LogLevel } from './app-logger';

/** Classifies WorkerEventDto into INFO / DEBUG / WARN / ERROR so failed commands and MCP failures stand out. */
export function resolveWorkerEventLogLevel(ev: WorkerEventDto): LogLevel {
  if (ev.eventType === 'error') {
    return 'ERROR';
  }
  if (ev.eventType === 'mcp_call' && ev.payload.status === 'failed') {
    return 'ERROR';
  }
  if (
    ev.eventType === 'command' &&
    typeof ev.payload.exitCode === 'number' &&
    ev.payload.exitCode !== 0
  ) {
    return 'WARN';
  }
  if (ev.eventType === 'thinking' || ev.eventType === 'message') {
    return 'DEBUG';
  }
  return 'INFO';
}

export interface RouterToolLogEntry {
  tool: string;
  summary: string;
  status: 'completed' | 'failed';
}

/** Deduplicates streaming thought updates so router.log only records newly settled MCP tool calls once. */
export class RouterThoughtLogTracker {
  private readonly loggedKeysByMessage = new Map<string, Set<string>>();

  extractNewTerminalToolLogs(
    messageId: string,
    thought: RouterThoughtPayload | null | undefined,
  ): RouterToolLogEntry[] {
    if (!thought || thought.toolCalls.length === 0) {
      return [];
    }
    let seen = this.loggedKeysByMessage.get(messageId);
    if (!seen) {
      seen = new Set<string>();
      this.loggedKeysByMessage.set(messageId, seen);
    }

    const entries: RouterToolLogEntry[] = [];
    for (let i = 0; i < thought.toolCalls.length; i += 1) {
      const tc = thought.toolCalls[i];
      if (tc.status !== 'completed' && tc.status !== 'failed') {
        continue;
      }
      const key = `${i}:${tc.tool}:${tc.status}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      entries.push({
        tool: tc.tool,
        summary: tc.summary,
        status: tc.status,
      });
    }
    return entries;
  }

  clear(messageId: string): void {
    this.loggedKeysByMessage.delete(messageId);
  }
}
