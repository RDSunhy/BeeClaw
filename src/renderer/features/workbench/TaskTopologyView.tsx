import { useEffect, useMemo, useRef, useState } from 'react';
import { Minus, Plus } from 'lucide-react';
import type { RequirementCardDto } from '@shared/domain';
import {
  TOPOLOGY_ZOOM_DEFAULT,
  TOPOLOGY_ZOOM_MAX,
  TOPOLOGY_ZOOM_MIN,
  buildTopologyGraph,
  clampTopologyZoom,
  computeWheelTopologyZoom,
  stepTopologyZoom,
  type TopologyNode,
} from '@renderer/utils/topology-graph';

interface TaskTopologyViewProps {
  requirements: RequirementCardDto[];
  onSelectStageNode: (reqId: number, stageId: string) => void;
}

function getStatusDotClass(status: RequirementCardDto['status']): string {
  switch (status) {
    case 'running':
      return 'bg-brand-primary animate-pulse';
    case 'decision':
    case 'paused':
      return 'bg-status-warning';
    case 'blocked':
    case 'failed':
    case 'interrupted':
      return 'bg-status-danger';
    case 'review':
    case 'completed':
      return 'bg-status-success';
    default:
      return 'bg-text-muted';
  }
}

function getWorkModeHint(req: RequirementCardDto): string {
  if (req.status === 'completed') return '✓ 已完成';
  if (req.status === 'queued') return '排队等待中';
  if (req.status === 'stopped') return '已停止';
  return req.workspaceMode === 'direct' ? '主工作区直改' : '独立 Worktree';
}

function getNodeColors(node: TopologyNode): {
  fill: string;
  stroke: string;
  strokeWidth: number;
  strokeDasharray?: string;
  titleFill: string;
  subFill: string;
} {
  switch (node.visualState) {
    case 'active':
      return {
        fill: 'var(--brand-primary)',
        stroke: 'var(--brand-primary)',
        strokeWidth: 1.5,
        titleFill: 'var(--brand-primary-fg)',
        subFill: 'var(--brand-primary-fg)',
      };
    case 'returned':
      return {
        fill: 'var(--bg-surface)',
        stroke: 'var(--status-warning)',
        strokeWidth: 1.3,
        titleFill: 'var(--text-primary)',
        subFill: 'var(--status-warning)',
      };
    case 'failed':
      return {
        fill: 'var(--bg-surface)',
        stroke: 'var(--status-danger)',
        strokeWidth: 1.3,
        titleFill: 'var(--text-primary)',
        subFill: 'var(--status-danger)',
      };
    case 'done':
      return {
        fill: 'var(--bg-surface)',
        stroke: 'var(--border-strong)',
        strokeWidth: 1,
        titleFill: 'var(--text-primary)',
        subFill: 'var(--status-success)',
      };
    case 'current_wait':
      return {
        fill: 'var(--bg-surface)',
        stroke: 'var(--border-strong)',
        strokeWidth: 1.2,
        titleFill: 'var(--text-primary)',
        subFill: 'var(--status-warning)',
      };
    case 'stopped':
      return {
        fill: 'var(--bg-surface)',
        stroke: 'var(--border-strong)',
        strokeWidth: 1,
        titleFill: 'var(--text-secondary)',
        subFill: 'var(--text-muted)',
      };
    case 'pending':
    default:
      return {
        fill: 'var(--bg-inset)',
        stroke: 'var(--border-strong)',
        strokeWidth: 1,
        strokeDasharray: '3 2',
        titleFill: 'var(--text-secondary)',
        subFill: 'var(--text-muted)',
      };
  }
}

function formatNodeTitle(node: TopologyNode): string {
  const full = node.assignee ? `${node.label} · ${node.assignee}` : node.label;
  return full.length > 16 ? `${full.slice(0, 15)}…` : full;
}

function formatNodeSubtitle(node: TopologyNode): string {
  return node.durationLabel ? `${node.sublabel} · ${node.durationLabel}` : node.sublabel;
}

export function TaskTopologyView({
  requirements,
  onSelectStageNode,
}: TaskTopologyViewProps) {
  const canvasRef = useRef<HTMLDivElement | null>(null);
  const [zoom, setZoom] = useState(TOPOLOGY_ZOOM_DEFAULT);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const hasActiveStage = useMemo(
    () =>
      requirements.some(
        (req) =>
          req.status === 'running' ||
          Boolean(req.stageSummaries?.some((st) => st.status === 'running')),
      ),
    [requirements],
  );

  useEffect(() => {
    if (!hasActiveStage) return;
    const timer = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [hasActiveStage]);

  // Non-passive wheel listener so Ctrl/Cmd + wheel zooms smoothly while plain wheel scrolls normally
  useEffect(() => {
    const el = canvasRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      setZoom((prev) => computeWheelTopologyZoom(prev, e.deltaY));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [requirements.length]);

  const graphs = useMemo(
    () => requirements.map((req) => ({ req, graph: buildTopologyGraph(req, { nowMs }) })),
    [nowMs, requirements],
  );

  function handleFitZoom() {
    const containerWidth = canvasRef.current?.clientWidth ?? 0;
    const maxGraphWidth = graphs.reduce(
      (max, item) => Math.max(max, item.graph.viewBoxWidth),
      0,
    );
    if (containerWidth <= 0 || maxGraphWidth <= 0) {
      setZoom(TOPOLOGY_ZOOM_DEFAULT);
      return;
    }
    const usableWidth = Math.max(120, containerWidth - 32);
    setZoom(clampTopologyZoom(Math.min(1, usableWidth / maxGraphWidth)));
  }

  if (requirements.length === 0) {
    return (
      <div
        data-testid="workbench-topology-empty"
        className="text-[0.82rem] text-text-muted text-center py-8"
      >
        当前会话暂无任务流，在左侧对话输入需求即可生成执行拓扑。
      </div>
    );
  }

  return (
    <div data-testid="workbench-topology-view" className="flex flex-col gap-3 min-h-0">
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <span className="text-[0.74rem] text-text-muted min-w-0">
          纵向进度流 · ⌘/Ctrl + 滚轮缩放
        </span>

        <div
          className="inline-flex items-center gap-0.5 p-0.5 rounded-[0.45rem] bg-bg-inset border border-border-subtle shrink-0"
          role="group"
          aria-label="拓扑图缩放控制"
        >
          <button
            type="button"
            data-testid="topology-zoom-out"
            aria-label="缩小拓扑图"
            disabled={zoom <= TOPOLOGY_ZOOM_MIN}
            onClick={() => setZoom((z) => stepTopologyZoom(z, -1))}
            className="w-6 h-6 rounded-[0.35rem] inline-flex items-center justify-center text-text-secondary hover:text-text-primary hover:bg-bg-hover cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed whitespace-nowrap shrink-0 transition-colors"
          >
            <Minus className="w-3 h-3" />
          </button>
          <span
            data-testid="topology-zoom-value"
            className="mono text-[0.71rem] text-text-primary px-1.5 min-w-[2.9rem] text-center whitespace-nowrap shrink-0"
          >
            {Math.round(zoom * 100)}%
          </span>
          <button
            type="button"
            data-testid="topology-zoom-in"
            aria-label="放大拓扑图"
            disabled={zoom >= TOPOLOGY_ZOOM_MAX}
            onClick={() => setZoom((z) => stepTopologyZoom(z, 1))}
            className="w-6 h-6 rounded-[0.35rem] inline-flex items-center justify-center text-text-secondary hover:text-text-primary hover:bg-bg-hover cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed whitespace-nowrap shrink-0 transition-colors"
          >
            <Plus className="w-3 h-3" />
          </button>
          <span aria-hidden="true" className="w-px h-3.5 bg-border-subtle mx-0.5 shrink-0" />
          <button
            type="button"
            data-testid="topology-zoom-fit"
            onClick={handleFitZoom}
            className="px-2 h-6 rounded-[0.35rem] text-[0.71rem] text-text-secondary hover:text-text-primary hover:bg-bg-hover cursor-pointer whitespace-nowrap shrink-0 transition-colors"
          >
            适应
          </button>
        </div>
      </div>

      <div
        ref={canvasRef}
        data-testid="workbench-topology-canvas"
        className="flex flex-col gap-3 min-h-0"
      >
        {graphs.map(({ req, graph }) => {
          const isInactive = req.status === 'completed' || req.status === 'stopped';
          const scaledWidth = Math.round(graph.viewBoxWidth * zoom);
          const scaledHeight = Math.round(graph.viewBoxHeight * zoom);
          const arrowMarkerId = `topo-arrow-${req.id}`;

          return (
            <div
              key={req.id}
              data-testid={`topology-card-${req.id}`}
              className={`rounded-[0.75rem] border border-border-subtle bg-bg-elevated p-3 flex flex-col gap-2 ${
                isInactive ? 'opacity-75' : ''
              }`}
            >
              <div className="flex items-center justify-between gap-2 min-w-0">
                <div className="flex items-center gap-2 min-w-0 flex-1">
                  <span
                    className={`w-1.5 h-1.5 rounded-full shrink-0 ${getStatusDotClass(req.status)}`}
                  />
                  <span className="text-[0.82rem] font-semibold text-text-primary truncate min-w-0">
                    <span className="mono">#{req.id}</span> {req.title}
                  </span>
                </div>
                <span
                  className={`text-[0.72rem] whitespace-nowrap shrink-0 ${
                    req.status === 'completed' ? 'text-status-success' : 'text-text-muted'
                  }`}
                >
                  {getWorkModeHint(req)}
                </span>
              </div>

              <div className="w-full overflow-x-auto overflow-y-hidden py-1">
                <svg
                  width={scaledWidth}
                  height={scaledHeight}
                  viewBox={`0 0 ${graph.viewBoxWidth} ${graph.viewBoxHeight}`}
                  className="mx-auto block shrink-0 transition-[width,height] duration-100"
                  role="img"
                  aria-label={`需求 #${req.id} 纵向执行进度拓扑`}
                >
                  <defs>
                    <marker
                      id={arrowMarkerId}
                      viewBox="0 0 8 8"
                      refX="4"
                      refY="6"
                      markerWidth="6"
                      markerHeight="6"
                      orient="auto"
                    >
                      <path d="M 1 1 L 4 6.5 L 7 1" fill="none" stroke="var(--border-strong)" strokeWidth="1.2" />
                    </marker>
                  </defs>

                  {graph.edges.map((edge) => (
                    <line
                      key={edge.id}
                      x1={edge.x1}
                      y1={edge.y1}
                      x2={edge.x2}
                      y2={edge.y2 - 2}
                      stroke={edge.dashed ? 'var(--border-subtle)' : 'var(--border-strong)'}
                      strokeWidth={1.5}
                      strokeDasharray={edge.dashed ? '4 3' : undefined}
                      markerEnd={`url(#${arrowMarkerId})`}
                    />
                  ))}

                  {graph.reworkArcs.map((arc) => (
                    <g key={arc.id}>
                      <path
                        d={arc.path}
                        fill="none"
                        stroke="var(--status-warning)"
                        strokeWidth={1.4}
                        strokeDasharray="4 3"
                      />
                      <text
                        x={arc.labelX}
                        y={arc.labelY}
                        textAnchor="start"
                        fontSize={10.5}
                        fontWeight={500}
                        fill="var(--status-warning)"
                      >
                        {arc.label}
                      </text>
                    </g>
                  ))}

                  {graph.nodes.map((node) => {
                    const colors = getNodeColors(node);
                    const cx = node.x + node.width / 2;
                    const titleText = formatNodeTitle(node);
                    const subText = formatNodeSubtitle(node);

                    return (
                      <g
                        key={node.stageId}
                        data-testid={`topology-node-${req.id}-${node.stageId}`}
                        role={node.clickable ? 'button' : undefined}
                        tabIndex={node.clickable ? 0 : undefined}
                        onClick={() => {
                          if (node.clickable) {
                            onSelectStageNode(req.id, node.stageId);
                          }
                        }}
                        onKeyDown={(e) => {
                          if (node.clickable && (e.key === 'Enter' || e.key === ' ')) {
                            e.preventDefault();
                            onSelectStageNode(req.id, node.stageId);
                          }
                        }}
                        className={
                          node.clickable
                            ? 'cursor-pointer transition-opacity hover:opacity-90'
                            : 'opacity-55 cursor-default'
                        }
                      >
                        <rect
                          x={node.x}
                          y={node.y}
                          width={node.width}
                          height={node.height}
                          rx={9}
                          fill={colors.fill}
                          stroke={colors.stroke}
                          strokeWidth={colors.strokeWidth}
                          strokeDasharray={colors.strokeDasharray}
                        />
                        <text
                          x={cx}
                          y={node.y + 19}
                          textAnchor="middle"
                          fontSize={12}
                          fontWeight={600}
                          fill={colors.titleFill}
                        >
                          {titleText}
                        </text>
                        <text
                          x={cx}
                          y={node.y + 36}
                          textAnchor="middle"
                          fontSize={11}
                          fill={colors.subFill}
                          opacity={node.visualState === 'active' ? 0.9 : 1}
                        >
                          {subText}
                        </text>
                      </g>
                    );
                  })}
                </svg>
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}
