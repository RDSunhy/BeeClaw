import { describe, expect, it } from 'vitest';
import type {
  RequirementCardDto,
  RequirementStageDto,
  WorkerEventDto,
} from '../../../src/shared/domain';
import {
  formatElapsedTimer,
  formatStageDuration,
  formatWorkerEventActivity,
} from '../../../src/renderer/utils/live-activity';
import { buildPipelineStepperItems } from '../../../src/renderer/utils/pipeline-stepper';

function makeReq(overrides: Partial<RequirementCardDto> = {}): RequirementCardDto {
  return {
    id: 1,
    projectId: 'proj-1',
    sessionId: 'sess-1',
    title: '实现工作台',
    status: 'running',
    reviewKind: null,
    pauseReason: null,
    pausedFromStatus: null,
    currentStageId: 'stg-1',
    currentRoleId: 'role-dev',
    roleName: '开发工程师',
    assignee: '阿码',
    engine: 'mock',
    engineLabel: 'MockAdapter',
    model: 'mock-worker',
    branchName: null,
    worktreePath: null,
    workspaceMode: 'direct',
    baseBranch: 'main',
    baseCommitSha: null,
    finalCommitSha: null,
    priorityTier: 1,
    queueOrder: 1,
    autoRelayHops: 0,
    statusSubInfo: '',
    lastReportSummary: '',
    activeExecutionId: null,
    pendingInteractionId: null,
    pendingInteractionType: null,
    pendingDecision: null,
    pendingGuardrail: null,
    diffStats: null,
    diffViolations: [],
    usage: null,
    pendingFollowupCount: 0,
    lastActivityAt: '2026-01-01T00:05:00.000Z',
    stageStartedAt: '2026-01-01T00:04:00.000Z',
    pipeline: {
      templateId: 'quick_dev',
      requiresCommit: true,
      deliveryLevel: 'auto',
      nodes: [
        {
          nodeId: 'node-dev',
          roleId: 'role-dev',
          roleName: '开发工程师',
          accessMode: 'write',
          gateMode: 'auto',
          skippable: false,
          enabled: true,
        },
        {
          nodeId: 'node-review',
          roleId: 'role-review',
          roleName: '代码审核员',
          accessMode: 'read-only',
          gateMode: 'verdict_gate',
          skippable: true,
          enabled: true,
        },
      ],
    },
    pipelineTemplateId: 'quick_dev',
    currentNodeId: 'node-dev',
    reworkRound: 0,
    nextOwner: 'worker',
    sourceMessageId: null,
    sourceUserText: '',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:05:00.000Z',
    ...overrides,
  };
}

function makeStage(
  overrides: Partial<RequirementStageDto> & { id: string; stageIndex: number; roleId: string; roleName: string },
): RequirementStageDto {
  const { id, stageIndex, roleId, roleName, ...rest } = overrides;
  return {
    id,
    requirementId: 1,
    stageIndex,
    roleId,
    roleSnapshot: {
      roleId,
      roleName,
      assignee: '阿码',
      engine: 'mock',
      model: 'mock-worker',
      reasoningEffort: 'medium',
      accessMode: 'write',
      guideMarkdown: '',
      flowMode: 'auto',
      concurrencyLimit: 2,
    },
    codexThreadId: null,
    status: 'done',
    inputSource: 'router_dispatch',
    promptSummary: '',
    outputSummary: '',
    usage: null,
    nudgeCount: 0,
    grantedWritableRoots: [],
    diagnosis: null,
    startedAt: '2026-01-01T00:00:00.000Z',
    endedAt: '2026-01-01T00:00:30.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...rest,
  };
}

describe('v1.1.1 live-activity helpers', () => {
  it('formats worker events into single-line summaries and ignores empty/unknown types', () => {
    const base = {
      id: 1,
      requirementId: 1,
      stageId: 'stg-1',
      createdAt: '2026-01-01T00:00:10.000Z',
    };

    expect(
      formatWorkerEventActivity({
        ...base,
        eventType: 'command',
        payload: { command: 'npm run   test\n--filter foo' },
      } satisfies WorkerEventDto),
    ).toEqual({
      kind: 'command',
      text: '正在执行：npm run test --filter foo',
      updatedAt: base.createdAt,
    });

    expect(
      formatWorkerEventActivity({
        ...base,
        eventType: 'mcp_call',
        payload: { tool: 'report_stage' },
      } satisfies WorkerEventDto),
    ).toEqual({
      kind: 'tool',
      text: '调用工具：report_stage',
      updatedAt: base.createdAt,
    });

    expect(
      formatWorkerEventActivity({
        ...base,
        eventType: 'file_change',
        payload: { path: 'src/renderer/App.tsx' },
      } satisfies WorkerEventDto),
    ).toEqual({
      kind: 'file',
      text: '修改文件：src/renderer/App.tsx',
      updatedAt: base.createdAt,
    });

    expect(
      formatWorkerEventActivity({
        ...base,
        eventType: 'thinking',
        payload: { text: '检查状态机切换逻辑' },
      } satisfies WorkerEventDto),
    )?.toMatchObject({ kind: 'thinking', text: '思考中：检查状态机切换逻辑' });

    expect(
      formatWorkerEventActivity({
        ...base,
        eventType: 'message',
        payload: { text: '   ' },
      } satisfies WorkerEventDto),
    ).toBeNull();

    expect(
      formatWorkerEventActivity({
        ...base,
        eventType: 'direct_input',
        payload: { message: 'hi' },
      } satisfies WorkerEventDto),
    ).toBeNull();
  });

  it('formats elapsed timer and finished stage duration cleanly', () => {
    const start = '2026-01-01T00:00:00.000Z';
    expect(formatElapsedTimer(start, Date.parse('2026-01-01T00:01:05.000Z'))).toBe('01:05');
    expect(formatElapsedTimer(start, Date.parse('2026-01-01T01:02:03.000Z'))).toBe('01:02:03');
    expect(formatElapsedTimer(null, Date.now())).toBe('00:00');
    expect(formatStageDuration(start, '2026-01-01T00:01:30.000Z')).toBe('1m 30s');
    expect(formatStageDuration(start, null)).toBeNull();
  });
});

describe('v1.1.1 pipeline-stepper', () => {
  it('appends future unexecuted pipeline nodes while active and stops after completion', () => {
    const activeReq = makeReq({
      status: 'running',
      currentStageId: 'stg-1',
      currentNodeId: 'node-dev',
    });
    const stages = [
      makeStage({
        id: 'stg-1',
        stageIndex: 0,
        roleId: 'role-dev',
        roleName: '开发工程师',
        status: 'running',
        endedAt: null,
      }),
    ];

    const activeItems = buildPipelineStepperItems(stages, activeReq);
    expect(activeItems).toHaveLength(2);
    expect(activeItems[0]).toMatchObject({
      kind: 'executed',
      stageId: 'stg-1',
      roundNumber: null,
      displayBadge: 'running',
    });
    expect(activeItems[1]).toMatchObject({
      kind: 'future',
      stageId: null,
      roleId: 'role-review',
      displayBadge: 'future',
    });

    const completedItems = buildPipelineStepperItems(
      [
        { ...stages[0], status: 'done' },
        makeStage({
          id: 'stg-2',
          stageIndex: 1,
          roleId: 'role-review',
          roleName: '代码审核员',
          status: 'done',
          inputSource: 'pipeline_advance',
        }),
      ],
      makeReq({ status: 'completed', currentStageId: 'stg-2', currentNodeId: 'node-review' }),
    );
    expect(completedItems).toHaveLength(2);
    expect(completedItems.every((i) => i.kind === 'executed')).toBe(true);
  });

  it('numbers repeated role rounds (#1/#2) and marks returned rework stages', () => {
    const req = makeReq({
      status: 'review',
      reviewKind: 'final',
      currentStageId: 'stg-4',
      currentNodeId: 'node-review',
      reworkRound: 1,
    });
    const stages: RequirementStageDto[] = [
      makeStage({
        id: 'stg-1',
        stageIndex: 0,
        roleId: 'role-dev',
        roleName: '开发工程师',
        status: 'done',
        inputSource: 'router_dispatch',
      }),
      makeStage({
        id: 'stg-2',
        stageIndex: 1,
        roleId: 'role-review',
        roleName: '代码审核员',
        status: 'done',
        inputSource: 'pipeline_advance',
      }),
      makeStage({
        id: 'stg-3',
        stageIndex: 2,
        roleId: 'role-dev',
        roleName: '开发工程师',
        status: 'done',
        inputSource: 'review_rework',
      }),
      makeStage({
        id: 'stg-4',
        stageIndex: 3,
        roleId: 'role-review',
        roleName: '代码审核员',
        status: 'done',
        inputSource: 'pipeline_advance',
      }),
    ];

    const items = buildPipelineStepperItems(stages, req);
    expect(items.map((i) => `${i.roleName} #${i.roundNumber} (${i.displayBadge})`)).toEqual([
      '开发工程师 #1 (done)',
      '代码审核员 #1 (returned)',
      '开发工程师 #2 (done)',
      '代码审核员 #2 (done)',
    ]);
  });
});
