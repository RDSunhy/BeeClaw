import { describe, expect, it } from 'vitest';
import type { RequirementCardDto, StageBrief } from '../../../src/shared/domain';
import {
  TOPOLOGY_NODE_HEIGHT,
  TOPOLOGY_NODE_WIDTH,
  buildTopologyGraph,
  clampTopologyZoom,
  computeWheelTopologyZoom,
  formatTopologyDuration,
  stepTopologyZoom,
} from '../../../src/renderer/utils/topology-graph';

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

describe('topology-graph vertical builder and zoom helpers', () => {
  it('builds vertical top-to-bottom nodes with right-side rework arcs and duration labels', () => {
    const stageSummaries: StageBrief[] = [
      {
        id: 'st-dev-1',
        roleName: '开发工程师',
        assignee: '阿码',
        status: 'done',
        startedAt: '2026-01-01T00:00:00.000Z',
        endedAt: '2026-01-01T00:00:18.000Z',
      },
      {
        id: 'st-rev-1',
        roleName: '代码审核员',
        assignee: '墨鱼',
        status: 'returned',
        startedAt: '2026-01-01T00:00:20.000Z',
        endedAt: '2026-01-01T00:01:24.000Z',
      },
      {
        id: 'st-dev-2',
        roleName: '开发工程师',
        assignee: '阿码',
        status: 'running',
        startedAt: '2026-01-01T00:01:30.000Z',
        endedAt: null,
      },
      { id: 'st-rev-2', roleName: '代码审核员', assignee: '墨鱼', status: 'queued' },
    ];

    const nowMs = Date.parse('2026-01-01T00:01:42.000Z');
    const graph = buildTopologyGraph(
      makeReq({
        currentStageId: 'st-dev-2',
        status: 'running',
        stageSummaries,
      }),
      { nowMs },
    );

    expect(graph.orientation).toBe('vertical');
    expect(graph.nodes).toHaveLength(4);
    expect(graph.edges).toHaveLength(3);
    expect(graph.reworkArcs).toHaveLength(1);

    // Every node shares X and flows strictly downward with spacious card dimensions
    const xs = graph.nodes.map((n) => n.x);
    expect(new Set(xs).size).toBe(1);
    for (let i = 0; i < graph.nodes.length; i += 1) {
      expect(graph.nodes[i].width).toBe(TOPOLOGY_NODE_WIDTH);
      expect(graph.nodes[i].height).toBe(TOPOLOGY_NODE_HEIGHT);
      if (i > 0) {
        expect(graph.nodes[i].y).toBeGreaterThan(graph.nodes[i - 1].y + graph.nodes[i - 1].height);
      }
    }

    expect(graph.nodes[0]).toMatchObject({
      stageId: 'st-dev-1',
      label: '开发工程师 #1',
      durationLabel: '18s',
      visualState: 'done',
      clickable: true,
    });
    expect(graph.nodes[1]).toMatchObject({
      stageId: 'st-rev-1',
      label: '代码审核员 #1',
      durationLabel: '1m 04s',
      visualState: 'returned',
      clickable: true,
    });
    expect(graph.nodes[2]).toMatchObject({
      stageId: 'st-dev-2',
      label: '开发工程师 #2',
      durationLabel: '12s',
      visualState: 'active',
      clickable: true,
    });
    expect(graph.nodes[3]).toMatchObject({
      stageId: 'st-rev-2',
      label: '代码审核员 #2',
      durationLabel: null,
      visualState: 'pending',
      clickable: false,
    });

    // Vertical main-chain edges connect bottom center -> top center
    expect(graph.edges[0].x1).toBe(graph.edges[0].x2);
    expect(graph.edges[0].y1).toBe(graph.nodes[0].y + graph.nodes[0].height);
    expect(graph.edges[0].y2).toBe(graph.nodes[1].y);
    expect(graph.edges[2].dashed).toBe(true);

    // Rework arc sits cleanly in the dedicated right-hand lane
    const nodeRightEdge = graph.nodes[1].x + graph.nodes[1].width;
    expect(graph.reworkArcs[0].label).toContain('第 1 轮');
    expect(graph.reworkArcs[0].labelX).toBeGreaterThan(nodeRightEdge);
    expect(graph.viewBoxWidth).toBeGreaterThan(graph.reworkArcs[0].labelX);
  });

  it('falls back to a single vertical node when stageSummaries is empty', () => {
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
    expect(graph.viewBoxWidth).toBe(264);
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

  it('clamps, steps, and wheel-zooms topology scale within 50%-160%', () => {
    expect(clampTopologyZoom(0.2)).toBe(0.5);
    expect(clampTopologyZoom(2.5)).toBe(1.6);
    expect(clampTopologyZoom(1.15)).toBe(1.15);
    expect(clampTopologyZoom(Number.NaN)).toBe(1.0);

    expect(stepTopologyZoom(1.0, 1)).toBe(1.1);
    expect(stepTopologyZoom(1.0, -1)).toBe(0.9);
    expect(stepTopologyZoom(0.5, -1)).toBe(0.5);
    expect(stepTopologyZoom(1.6, 1)).toBe(1.6);

    expect(computeWheelTopologyZoom(1.0, -120)).toBeGreaterThan(1.0);
    expect(computeWheelTopologyZoom(1.0, 120)).toBeLessThan(1.0);
    expect(computeWheelTopologyZoom(1.0, 0)).toBe(1.0);

    expect(formatTopologyDuration(null, null)).toBeNull();
    expect(
      formatTopologyDuration('2026-01-01T00:00:00.000Z', '2026-01-01T01:05:00.000Z'),
    ).toBe('1h 05m');
  });
});
