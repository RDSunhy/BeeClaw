import { describe, expect, it } from 'vitest';
import {
  RouterThoughtLogTracker,
  resolveWorkerEventLogLevel,
} from '../../../src/main/logging/log-level-helpers';
import type { RouterThoughtPayload, WorkerEventDto } from '../../../src/shared/domain';

function makeEvent(
  eventType: WorkerEventDto['eventType'],
  payload: Record<string, unknown>,
): WorkerEventDto {
  return {
    id: 1,
    requirementId: 1,
    stageId: 'stg-1',
    eventType,
    payload,
    createdAt: '2026-12-03T00:00:00.000Z',
  };
}

describe('logging/log-level-helpers', () => {
  it('classifies worker event log levels by failure status and event type', () => {
    expect(resolveWorkerEventLogLevel(makeEvent('thinking', { text: 'a' }))).toBe('DEBUG');
    expect(resolveWorkerEventLogLevel(makeEvent('message', { text: 'b' }))).toBe('DEBUG');
    expect(
      resolveWorkerEventLogLevel(makeEvent('command', { command: 'npm test', exitCode: 0 })),
    ).toBe('INFO');
    expect(
      resolveWorkerEventLogLevel(makeEvent('command', { command: 'lark-cli', exitCode: 2 })),
    ).toBe('WARN');
    expect(
      resolveWorkerEventLogLevel(makeEvent('mcp_call', { tool: 'report_stage', status: 'completed' })),
    ).toBe('INFO');
    expect(
      resolveWorkerEventLogLevel(makeEvent('mcp_call', { tool: 'report_stage', status: 'failed' })),
    ).toBe('ERROR');
    expect(resolveWorkerEventLogLevel(makeEvent('error', { message: 'boom' }))).toBe('ERROR');
  });

  it('deduplicates RouterThoughtLogTracker entries across streaming thought updates', () => {
    const tracker = new RouterThoughtLogTracker();
    const baseThought: RouterThoughtPayload = {
      status: 'thinking',
      durationMs: 120,
      reasoningText: 'Thinking...',
      toolCalls: [{ tool: 'query_session_tasks', summary: 'running', status: 'running' }],
    };

    expect(tracker.extractNewTerminalToolLogs('msg-1', baseThought)).toEqual([]);

    const step2: RouterThoughtPayload = {
      ...baseThought,
      reasoningText: 'Thinking... more',
      toolCalls: [{ tool: 'query_session_tasks', summary: 'completed', status: 'completed' }],
    };
    expect(tracker.extractNewTerminalToolLogs('msg-1', step2)).toEqual([
      { tool: 'query_session_tasks', summary: 'completed', status: 'completed' },
    ]);

    // Subsequent thinking delta with same tool state does not emit duplicate log
    expect(
      tracker.extractNewTerminalToolLogs('msg-1', { ...step2, reasoningText: 'Thinking... even more' }),
    ).toEqual([]);

    // New tool failure emits WARN-worthy entry once
    const step3: RouterThoughtPayload = {
      ...step2,
      toolCalls: [
        ...step2.toolCalls,
        { tool: 'create_requirement', summary: 'ERR_NO_ROLES', status: 'failed' },
      ],
    };
    expect(tracker.extractNewTerminalToolLogs('msg-1', step3)).toEqual([
      { tool: 'create_requirement', summary: 'ERR_NO_ROLES', status: 'failed' },
    ]);

    tracker.clear('msg-1');
    expect(tracker.extractNewTerminalToolLogs('msg-1', step3)).toHaveLength(2);
  });
});
