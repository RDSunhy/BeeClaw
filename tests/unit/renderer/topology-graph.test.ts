import { describe, expect, it } from 'vitest';
import type { RequirementCardDto, StageBrief } from '../../../src/shared/domain';
import { buildTopologyGraph } from '../../../src/renderer/utils/topology-graph';

function makeReq(overrides: Partial<RequirementCardDto> = {}): RequirementCardDto {
  return {
    id: 3,
    projectId: 'proj-1',
    sessionId: 'sess-1',
    title: '优化主会话输入框默认提示文案',
    currentStageId: 'stage-dev-2',
    currentRoleId: 'role-dev',
    roleName: '开发工程师',
    assignee: '阿码',
    engine: 'mock',
    engineLabel: 'MockAdapter',
    model: 'mock-worker',
    status: 'running',
    reviewKind: null,
    pauseReason: null,
    pausedFromStatus: null,
    pendingInteractionId: null,
    pendingInteractionType: null,
    pendingDecision: null,
    pendingGuardrail: null,
    activeExecutionId: 'exec-1',
    priorityTier: 0,
    queueOrder: 1,
    autoRelayHops: 0,
    branchName: null,
    worktreePath: null,
    workspaceMode: 'direct',
    baseBranch: 'main',
    baseCommitSha: null,
    finalCommitSha: null,
    lastReportSummary: '',
    statusSubInfo: '执行中',
    diffViolations: [],
    usage: null,
    pendingFollowupCount: 0,
    diffStats: null,
    lastActivityAt: null,
    stageStartedAt: '2026-01-01T00:00:00.000Z',
    stageSummaries: [],
    sourceMessageId: null,
    sourceUserText: '优化提示文案',
    pipelineTemplateId: null,
    pipeline: null,
    currentNodeId: null,
    reworkRound: 0,
    nextOwner: 'worker',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:01:00.000Z',
    ...overrides,
  };
}

describe('topology-graph builder', () => {
  it('builds linear nodes and rework arcs with multi-round labels', () => {
    const stageSummaries: StageBrief[] = [
      { id: 'st-dev-1', roleName: '开发工程师', assignee: '阿码', status: 'done' },
      { id: 'st-rev-1', roleName: '代码审核员', assignee: '墨鱼', status: 'returned' },
      { id: 'st-dev-2', roleName: '开发工程师', assignee: '阿码', status: 'running' },
      { id: 'st-rev-2', roleName: '代码审核员', assignee: '墨鱼', status: 'queued' },
    ];

    const graph = buildTopologyGraph(
      makeReq({
        currentStageId: 'st-dev-2',
        status: 'running',
        stageSummaries,
      }),
    );

    expect(graph.nodes).toHaveLength(4);
    expect(graph.edges).toHaveLength(3);
    expect(graph.reworkArcs).toHaveLength(1);

    expect(graph.nodes[0]).toMatchObject({
      stageId: 'st-dev-1',
      label: '开发工程师 #1',
      visualState: 'done',
      clickable: true,
    });
    expect(graph.nodes[1]).toMatchObject({
      stageId: 'st-rev-1',
      label: '代码审核员 #1',
      visualState: 'returned',
      clickable: true,
    });
    expect(graph.nodes[2]).toMatchObject({
      stageId: 'st-dev-2',
      label: '开发工程师 #2',
      visualState: 'active',
      clickable: true,
    });
    expect(graph.nodes[3]).toMatchObject({
      stageId: 'st-rev-2',
      label: '代码审核员 #2',
      visualState: 'pending',
      clickable: false,
    });

    expect(graph.edges[2].dashed).toBe(true);
    expect(graph.reworkArcs[0].label).toContain('第 1 轮');
  });

  it('falls back to a single node when stageSummaries is empty', () => {
    const graph = buildTopologyGraph(
      makeReq({
        status: 'queued',
        currentStageId: 'st-only',
        stageSummaries: [],
      }),
    );

    expect(graph.nodes).toHaveLength(1);
    expect(graph.nodes[0]).toMatchObject({
      stageId: 'st-only',
      label: '开发工程师',
      visualState: 'current_wait',
      clickable: true,
    });
    expect(graph.reworkArcs).toHaveLength(0);
  });

  it('infers rework return arc when a completed review stage precedes a repeated earlier role', () => {
    const graph = buildTopologyGraph(
      makeReq({
        status: 'review',
        currentStageId: 'st-rev-2',
        stageSummaries: [
          { id: 'st-dev-1', roleName: '开发工程师', assignee: '阿码', status: 'done' },
          { id: 'st-rev-1', roleName: '代码审核员', assignee: '墨鱼', status: 'done' },
          { id: 'st-dev-2', roleName: '开发工程师', assignee: '阿码', status: 'done' },
          { id: 'st-rev-2', roleName: '代码审核员', assignee: '墨鱼', status: 'done' },
        ],
      }),
    );

    expect(graph.nodes[1].visualState).toBe('returned');
    expect(graph.reworkArcs).toHaveLength(1);
    expect(graph.reworkArcs[0].label).toContain('第 1 轮');
  });
});
