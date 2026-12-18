import type { RequirementCardDto } from '@shared/domain';
import { buildTopologyGraph, type TopologyNode } from '@renderer/utils/topology-graph';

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

export function TaskTopologyView({
  requirements,
  onSelectStageNode,
}: TaskTopologyViewProps) {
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
    <div data-testid="workbench-topology-view" className="flex flex-col gap-3">
      <div className="text-[0.76rem] text-text-muted">
        实时进度拓扑 · 点击已启动节点直接查看该角色交付文档与执行过程
      </div>

      {requirements.map((req) => {
        const graph = buildTopologyGraph(req);
        const isInactive = req.status === 'completed' || req.status === 'stopped';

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
                <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${getStatusDotClass(req.status)}`} />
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

            <div className="w-full overflow-x-auto">
              <svg
                className="w-full min-w-[23rem] h-auto block"
                viewBox={`0 0 ${graph.viewBoxWidth} ${graph.viewBoxHeight}`}
                role="img"
                aria-label={`需求 #${req.id} 执行进度拓扑`}
              >
                {graph.edges.map((edge) => (
                  <line
                    key={edge.id}
                    x1={edge.x1}
                    y1={edge.y1}
                    x2={edge.x2}
                    y2={edge.y2}
                    stroke={edge.dashed ? 'var(--border-subtle)' : 'var(--border-strong)'}
                    strokeWidth={1.5}
                    strokeDasharray={edge.dashed ? '3 3' : undefined}
                  />
                ))}

                {graph.reworkArcs.map((arc) => (
                  <g key={arc.id}>
                    <path
                      d={arc.path}
                      fill="none"
                      stroke="var(--status-warning)"
                      strokeWidth={1.3}
                      strokeDasharray="3 2"
                    />
                    <text
                      x={arc.labelX}
                      y={arc.labelY}
                      textAnchor="middle"
                      fontSize={10}
                      fill="var(--status-warning)"
                    >
                      {arc.label}
                    </text>
                  </g>
                ))}

                {graph.nodes.map((node) => {
                  const colors = getNodeColors(node);
                  const cx = node.x + node.width / 2;
                  const clippedLabel =
                    node.label.length > 8 ? `${node.label.slice(0, 7)}…` : node.label;
                  const clippedSub =
                    node.sublabel.length > 9 ? `${node.sublabel.slice(0, 8)}…` : node.sublabel;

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
                        rx={8}
                        fill={colors.fill}
                        stroke={colors.stroke}
                        strokeWidth={colors.strokeWidth}
                        strokeDasharray={colors.strokeDasharray}
                      />
                      <text
                        x={cx}
                        y={node.y + 17}
                        textAnchor="middle"
                        fontSize={11}
                        fontWeight={600}
                        fill={colors.titleFill}
                      >
                        {clippedLabel}
                      </text>
                      <text
                        x={cx}
                        y={node.y + 32}
                        textAnchor="middle"
                        fontSize={10}
                        fill={colors.subFill}
                        opacity={node.visualState === 'active' ? 0.88 : 1}
                      >
                        {clippedSub}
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
  );
}
