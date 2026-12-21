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
  durationLabel: string | null;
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
  orientation: 'vertical';
  viewBoxWidth: number;
  viewBoxHeight: number;
  nodes: TopologyNode[];
  edges: TopologyEdge[];
  reworkArcs: TopologyReworkArc[];
}

export const TOPOLOGY_NODE_WIDTH = 232;
export const TOPOLOGY_NODE_HEIGHT = 48;
export const TOPOLOGY_VERTICAL_GAP = 28;
export const TOPOLOGY_START_X = 16;
export const TOPOLOGY_START_Y = 12;

export const TOPOLOGY_ZOOM_MIN = 0.5;
export const TOPOLOGY_ZOOM_MAX = 1.6;
export const TOPOLOGY_ZOOM_DEFAULT = 1.0;
export const TOPOLOGY_ZOOM_STEP = 0.1;

export function clampTopologyZoom(scale: number): number {
  if (!Number.isFinite(scale)) return TOPOLOGY_ZOOM_DEFAULT;
  const clamped = Math.max(TOPOLOGY_ZOOM_MIN, Math.min(TOPOLOGY_ZOOM_MAX, scale));
  return Math.round(clamped * 100) / 100;
}

export function stepTopologyZoom(current: number, deltaSteps: number): number {
  const next = current + deltaSteps * TOPOLOGY_ZOOM_STEP;
  return clampTopologyZoom(Math.round(next * 10) / 10);
}

export function computeWheelTopologyZoom(current: number, deltaY: number): number {
  if (!Number.isFinite(deltaY) || deltaY === 0) {
    return clampTopologyZoom(current);
  }
  const factor = deltaY < 0 ? 1 : -1;
  return clampTopologyZoom(current + factor * 0.08);
}

export function formatTopologyDuration(
  startedAt?: string | null,
  endedAt?: string | null,
  nowMs: number = Date.now(),
): string | null {
  if (!startedAt) return null;
  const startMs = Date.parse(startedAt);
  if (!Number.isFinite(startMs)) return null;
  const endMs = endedAt ? Date.parse(endedAt) : nowMs;
  if (!Number.isFinite(endMs)) return null;
  const elapsedSec = Math.max(0, Math.floor((endMs - startMs) / 1000));
  if (elapsedSec < 60) {
    return `${elapsedSec}s`;
  }
  const mins = Math.floor(elapsedSec / 60);
  const secs = elapsedSec % 60;
  if (mins < 60) {
    return `${mins}m ${String(secs).padStart(2, '0')}s`;
  }
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hours}h ${String(remMins).padStart(2, '0')}m`;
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

/** Builds a read-only vertical SVG pipeline topology layout with right-side rework lane. */
export function buildTopologyGraph(
  req: RequirementCardDto,
  options?: { nowMs?: number },
): TopologyGraph {
  const nowMs = options?.nowMs ?? Date.now();
  const stages: StageBrief[] =
    req.stageSummaries && req.stageSummaries.length > 0
      ? req.stageSummaries
      : [
          {
            id: req.currentStageId || `req-${req.id}-stage`,
            roleName: req.roleName,
            assignee: req.assignee,
            startedAt: req.stageStartedAt,
            endedAt:
              req.status === 'completed' || req.status === 'stopped' || req.status === 'failed'
                ? req.updatedAt
                : null,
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
    const durationStart =
      st.startedAt ?? (st.id === req.currentStageId ? req.stageStartedAt : null);
    const durationEnd =
      st.endedAt ??
      (visualState === 'active'
        ? null
        : st.status === 'done' || st.status === 'failed' || st.status === 'stopped'
          ? req.updatedAt
          : null);
    const durationLabel =
      visualState === 'pending' ? null : formatTopologyDuration(durationStart, durationEnd, nowMs);

    return {
      stageId: st.id,
      roleName: st.roleName,
      assignee: st.assignee,
      round,
      label: hasMultiple ? `${st.roleName} #${round}` : st.roleName,
      sublabel,
      durationLabel,
      status: st.status,
      visualState,
      clickable,
      x: TOPOLOGY_START_X,
      y: TOPOLOGY_START_Y + idx * (TOPOLOGY_NODE_HEIGHT + TOPOLOGY_VERTICAL_GAP),
      width: TOPOLOGY_NODE_WIDTH,
      height: TOPOLOGY_NODE_HEIGHT,
    };
  });

  const edges: TopologyEdge[] = [];
  for (let i = 0; i < nodes.length - 1; i += 1) {
    const from = nodes[i];
    const to = nodes[i + 1];
    const cx = from.x + from.width / 2;
    edges.push({
      id: `edge-${from.stageId}-${to.stageId}`,
      x1: cx,
      y1: from.y + from.height,
      x2: cx,
      y2: to.y,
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
      const xEdge = curr.x + curr.width;
      const y1 = curr.y + curr.height / 2;
      const y2 = next.y + next.height / 2;
      const ctrlX = xEdge + 36;
      reworkArcs.push({
        id: `rework-${curr.stageId}-${next.stageId}`,
        path: `M ${xEdge} ${y1} C ${ctrlX} ${y1}, ${ctrlX} ${y2}, ${xEdge} ${y2}`,
        labelX: ctrlX + 6,
        labelY: (y1 + y2) / 2 + 4,
        label: `审查打回 · 第 ${reworkCount} 轮`,
      });
    }
  }

  const lastBottom =
    nodes.length > 0
      ? nodes[nodes.length - 1].y + TOPOLOGY_NODE_HEIGHT + TOPOLOGY_START_Y
      : 72;
  const viewBoxWidth = reworkArcs.length > 0 ? 416 : 264;
  const viewBoxHeight = Math.max(72, lastBottom);

  return {
    reqId: req.id,
    orientation: 'vertical',
    viewBoxWidth,
    viewBoxHeight,
    nodes,
    edges,
    reworkArcs,
  };
}
