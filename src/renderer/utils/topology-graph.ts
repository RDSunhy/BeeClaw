import type { RequirementCardDto, StageBrief, StageStatus } from '@shared/domain';

export type TopologyNodeVisualState =
  | 'active'
  | 'done'
  | 'returned'
  | 'failed'
  | 'stopped'
  | 'current_wait'
  | 'pending';

export interface TopologyNode {
  stageId: string;
  roleName: string;
  assignee: string;
  round: number;
  label: string;
  sublabel: string;
  status: StageStatus;
  visualState: TopologyNodeVisualState;
  clickable: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface TopologyEdge {
  id: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  dashed: boolean;
}

export interface TopologyReworkArc {
  id: string;
  path: string;
  labelX: number;
  labelY: number;
  label: string;
}

export interface TopologyGraph {
  reqId: number;
  viewBoxWidth: number;
  viewBoxHeight: number;
  nodes: TopologyNode[];
  edges: TopologyEdge[];
  reworkArcs: TopologyReworkArc[];
}

function getCurrentWaitSublabel(req: RequirementCardDto): string {
  switch (req.status) {
    case 'decision':
      return req.pendingInteractionType === 'guardrail' ? '高危拦截' : '等你决策';
    case 'review':
      return req.reviewKind === 'stage' ? '阶段待验收' : '最终待验收';
    case 'blocked':
      return '受阻待处理';
    case 'failed':
      return '失败';
    case 'interrupted':
      return '已中断';
    case 'paused':
      return '已暂停';
    case 'queued':
      return '⏳ 排队中';
    case 'completed':
      return '✓ 已完成';
    case 'stopped':
      return '已停止';
    default:
      return '执行中';
  }
}

function resolveVisualState(
  stage: StageBrief,
  req: RequirementCardDto,
): { visualState: TopologyNodeVisualState; sublabel: string; clickable: boolean } {
  const isCurrent = stage.id === req.currentStageId;

  if (stage.status === 'running' || (isCurrent && req.status === 'running')) {
    return { visualState: 'active', sublabel: '⟳ 运行中', clickable: true };
  }
  if (stage.status === 'returned') {
    return { visualState: 'returned', sublabel: '↩ 打回修改', clickable: true };
  }
  if (stage.status === 'failed') {
    return { visualState: 'failed', sublabel: '✕ 异常失败', clickable: true };
  }
  if (stage.status === 'done') {
    return { visualState: 'done', sublabel: '✓ 已完成', clickable: true };
  }
  if (stage.status === 'stopped') {
    return { visualState: 'stopped', sublabel: '■ 已停止', clickable: true };
  }
  if (isCurrent) {
    return {
      visualState: 'current_wait',
      sublabel: getCurrentWaitSublabel(req),
      clickable: true,
    };
  }
  return { visualState: 'pending', sublabel: '待执行', clickable: false };
}

/** Builds a read-only SVG pipeline topology layout from RequirementCardDto stage summaries. */
export function buildTopologyGraph(req: RequirementCardDto): TopologyGraph {
  const stages: StageBrief[] =
    req.stageSummaries && req.stageSummaries.length > 0
      ? req.stageSummaries
      : [
          {
            id: req.currentStageId || `req-${req.id}-stage`,
            roleName: req.roleName,
            assignee: req.assignee,
            status:
              req.status === 'running'
                ? 'running'
                : req.status === 'completed'
                  ? 'done'
                  : req.status === 'failed'
                    ? 'failed'
                    : req.status === 'stopped'
                      ? 'stopped'
                      : 'queued',
          },
        ];

  const totalByRole = new Map<string, number>();
  const firstIdxByRole = new Map<string, number>();
  stages.forEach((st, idx) => {
    totalByRole.set(st.roleName, (totalByRole.get(st.roleName) ?? 0) + 1);
    if (!firstIdxByRole.has(st.roleName)) {
      firstIdxByRole.set(st.roleName, idx);
    }
  });

  const seenByRole = new Map<string, number>();
  const nodeWidth = stages.length <= 3 ? 114 : 96;
  const nodeHeight = 42;
  const gap = stages.length <= 3 ? 34 : 22;
  const startX = 6;
  const nodeY = 10;

  const nodes: TopologyNode[] = stages.map((st, idx) => {
    const round = (seenByRole.get(st.roleName) ?? 0) + 1;
    seenByRole.set(st.roleName, round);
    const hasMultiple = (totalByRole.get(st.roleName) ?? 1) > 1;
    const nextStage = stages[idx + 1];
    const currentFirstIdx = firstIdxByRole.get(st.roleName) ?? idx;
    const nextFirstIdx = nextStage ? (firstIdxByRole.get(nextStage.roleName) ?? idx + 1) : idx + 1;
    const inferredReworkReturn =
      st.status === 'done' &&
      Boolean(nextStage) &&
      nextFirstIdx < currentFirstIdx;
    const { visualState, sublabel, clickable } = inferredReworkReturn
      ? { visualState: 'returned' as const, sublabel: '↩ 打回修改', clickable: true }
      : resolveVisualState(st, req);
    return {
      stageId: st.id,
      roleName: st.roleName,
      assignee: st.assignee,
      round,
      label: hasMultiple ? `${st.roleName} #${round}` : st.roleName,
      sublabel,
      status: st.status,
      visualState,
      clickable,
      x: startX + idx * (nodeWidth + gap),
      y: nodeY,
      width: nodeWidth,
      height: nodeHeight,
    };
  });

  const edges: TopologyEdge[] = [];
  for (let i = 0; i < nodes.length - 1; i += 1) {
    const from = nodes[i];
    const to = nodes[i + 1];
    edges.push({
      id: `edge-${from.stageId}-${to.stageId}`,
      x1: from.x + from.width,
      y1: from.y + from.height / 2,
      x2: to.x,
      y2: to.y + to.height / 2,
      dashed: to.visualState === 'pending',
    });
  }

  const reworkArcs: TopologyReworkArc[] = [];
  let reworkCount = 0;
  for (let i = 0; i < nodes.length - 1; i += 1) {
    const curr = nodes[i];
    const next = nodes[i + 1];
    if (curr.visualState === 'returned') {
      reworkCount += 1;
      const x1 = curr.x + curr.width / 2;
      const x2 = next.x + next.width / 2;
      const yBase = curr.y + curr.height;
      const controlY = yBase + 28;
      reworkArcs.push({
        id: `rework-${curr.stageId}-${next.stageId}`,
        path: `M ${x1} ${yBase} C ${x1} ${controlY}, ${x2} ${controlY}, ${x2} ${yBase}`,
        labelX: (x1 + x2) / 2,
        labelY: yBase + 34,
        label: `审查打回 · 第 ${reworkCount} 轮`,
      });
    }
  }

  const contentRight = nodes.length > 0 ? nodes[nodes.length - 1].x + nodeWidth + 6 : 430;
  const viewBoxWidth = Math.max(430, contentRight);
  const viewBoxHeight = reworkArcs.length > 0 ? 96 : 64;

  return {
    reqId: req.id,
    viewBoxWidth,
    viewBoxHeight,
    nodes,
    edges,
    reworkArcs,
  };
}
