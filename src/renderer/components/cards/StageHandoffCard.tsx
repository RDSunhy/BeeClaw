import { useEffect, useState } from 'react';
import {
  AlertCircle,
  ArrowRight,
  CheckCircle2,
  Clock,
  FileEdit,
  FileText,
  FolderGit2,
  Layers,
  Loader2,
  MessageSquareText,
  PauseCircle,
  Sparkles,
  Terminal,
  Wrench,
  XCircle,
} from 'lucide-react';
import type {
  RequirementCardDto,
  StageHandoffCardPayload,
  UpstreamDocumentChip,
} from '@shared/domain';
import { ArtifactBlock } from '@renderer/components/common/ArtifactBlock';
import { MarkdownView } from '@renderer/components/common/MarkdownView';
import { Button } from '@renderer/components/ui/Button';
import { RoleBadge } from '@renderer/components/ui/RoleBadge';
import {
  formatElapsedTimer,
  type LiveActivityKind,
  type LiveActivitySnapshot,
} from '@renderer/utils/live-activity';
import { CardShell } from './CardShell';

interface StageHandoffCardProps {
  payload: StageHandoffCardPayload;
  liveRequirement?: RequirementCardDto;
  liveActivity?: LiveActivitySnapshot | null;
  stageStartedAt?: string | null;
  createdAt?: string;
  onOpenUpstreamDoc: (doc: UpstreamDocumentChip) => void;
  onOpenHandoffDoc: () => void;
  onOpenDrawer: () => void;
}

const HANDOFF_KIND_LABELS: Record<StageHandoffCardPayload['handoffKind'], string> = {
  initial: '首棒启动',
  advance: '阶段交接',
  rework: '返工交接',
  review_rework: '审查打回',
};

const STATUS_BADGES: Record<
  StageHandoffCardPayload['status'],
  { label: string; className: string; icon: typeof Clock }
> = {
  running: {
    label: '执行中',
    className: 'bg-tint-info text-status-info border-status-info/40',
    icon: Clock,
  },
  queued: {
    label: '排队中',
    className: 'bg-tint-neutral text-text-secondary border-border-subtle',
    icon: Clock,
  },
  completed: {
    label: '已交出',
    className: 'bg-tint-success text-status-success border-status-success/40',
    icon: CheckCircle2,
  },
  returned: {
    label: '已退回',
    className: 'bg-tint-warning text-status-warning border-status-warning/40',
    icon: PauseCircle,
  },
  blocked: {
    label: '已受阻',
    className: 'bg-tint-warning text-status-warning border-status-warning/40',
    icon: PauseCircle,
  },
  failed: {
    label: '执行失败',
    className: 'bg-tint-danger text-status-danger border-status-danger/40',
    icon: XCircle,
  },
  stopped: {
    label: '已停止',
    className: 'bg-tint-neutral text-text-muted border-border-subtle',
    icon: XCircle,
  },
};

function renderLiveActivityIcon(kind?: LiveActivityKind) {
  switch (kind) {
    case 'command':
      return <Terminal className="w-3.5 h-3.5 text-status-info shrink-0" />;
    case 'tool':
      return <Wrench className="w-3.5 h-3.5 text-brand-primary shrink-0" />;
    case 'file':
      return <FileEdit className="w-3.5 h-3.5 text-status-success shrink-0" />;
    case 'thinking':
      return <Sparkles className="w-3.5 h-3.5 text-brand-amber shrink-0" />;
    case 'error':
      return <AlertCircle className="w-3.5 h-3.5 text-status-danger shrink-0" />;
    default:
      return <MessageSquareText className="w-3.5 h-3.5 text-text-muted shrink-0" />;
  }
}

/** CARD-12: Stage handoff status card showing upstream context, workspace mode, and deliverable links. */
export function StageHandoffCard({
  payload,
  liveRequirement,
  liveActivity,
  stageStartedAt,
  createdAt,
  onOpenUpstreamDoc,
  onOpenHandoffDoc,
  onOpenDrawer,
}: StageHandoffCardProps) {
  const effectiveStatus = (() => {
    if (
      liveRequirement &&
      liveRequirement.currentStageId === payload.stageId &&
      (payload.status === 'queued' || payload.status === 'running')
    ) {
      if (liveRequirement.status === 'running') return 'running';
      if (liveRequirement.status === 'queued') return 'queued';
      if (liveRequirement.status === 'blocked') return 'blocked';
      if (liveRequirement.status === 'failed') return 'failed';
      if (liveRequirement.status === 'stopped') return 'stopped';
    }
    return payload.status;
  })();

  const isRunning = effectiveStatus === 'running';
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!isRunning) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [isRunning]);

  const statusMeta = STATUS_BADGES[effectiveStatus];
  const StatusIcon = isRunning ? Loader2 : statusMeta.icon;
  const isActive = isRunning || effectiveStatus === 'queued';
  const elapsedLabel = isRunning
    ? formatElapsedTimer(
        stageStartedAt ??
          (liveRequirement?.currentStageId === payload.stageId
            ? liveRequirement.stageStartedAt
            : null) ??
          createdAt,
        nowMs,
      )
    : null;
  const runningSummaryText =
    liveActivity?.text ||
    (liveRequirement?.currentStageId === payload.stageId ? liveRequirement.statusSubInfo : '') ||
    '正在初始化执行环境…';

  return (
    <CardShell
      testId={`card-12-${payload.stageId}`}
      tone={isActive ? 'primary' : 'neutral'}
      resolved={!isActive}
      onHeaderClick={onOpenDrawer}
      header={
        <>
          <div className="flex items-center gap-2 min-w-0 flex-1 flex-wrap">
            <Layers className="w-4 h-4 text-brand-primary shrink-0" />
            <span className="mono font-bold text-[0.82rem] text-brand-primary whitespace-nowrap shrink-0">
              #{payload.requirementId}
            </span>
            <span className="text-[0.84rem] font-semibold text-text-primary truncate min-w-0">
              {payload.requirementTitle}
            </span>
            <span className="px-1.5 py-0.5 rounded-full bg-bg-inset border border-border-subtle text-text-secondary text-[0.7rem] font-medium whitespace-nowrap shrink-0">
              {HANDOFF_KIND_LABELS[payload.handoffKind]}
            </span>
          </div>
          <span
            data-testid={isRunning ? `card-12-running-timer-${payload.stageId}` : undefined}
            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[0.72rem] font-semibold border whitespace-nowrap shrink-0 ${statusMeta.className}`}
          >
            <StatusIcon className={`w-3 h-3 shrink-0 ${isRunning ? 'animate-spin' : ''}`} />
            <span>
              {isRunning && elapsedLabel ? `${statusMeta.label} · ${elapsedLabel}` : statusMeta.label}
            </span>
          </span>
        </>
      }
      footer={
        <>
          <Button size="sm" variant="ghost" onClick={onOpenDrawer}>
            查看详情
          </Button>
          <Button
            size="sm"
            variant="secondary"
            data-testid={`card-12-handoff-doc-${payload.stageId}`}
            icon={<FileText className="w-3.5 h-3.5" />}
            onClick={onOpenHandoffDoc}
          >
            查看完整交接说明
          </Button>
        </>
      }
    >
      {/* Role transition & workspace pill */}
      <div className="flex items-center gap-2 flex-wrap">
        {payload.fromRoleName ? (
          <>
            <RoleBadge roleName={payload.fromRoleName} assignee={payload.fromAssignee} tone="neutral" />
            <ArrowRight className="w-3.5 h-3.5 text-text-muted shrink-0" />
          </>
        ) : null}
        <RoleBadge
          roleName={payload.toRoleName}
          assignee={payload.toAssignee}
          tone={isActive ? 'info' : 'neutral'}
        />
        <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-[0.3rem] bg-bg-surface border border-border-subtle text-[0.72rem] text-text-secondary whitespace-nowrap shrink-0">
          <FolderGit2 className="w-3 h-3 text-text-muted shrink-0" />
          <span>{payload.workspaceLabel}</span>
        </span>
      </div>

      {/* Upstream Deliverable Artifacts */}
      {payload.upstreamDocuments.length > 0 ? (
        <div className="flex flex-col gap-1.5">
          <span className="text-[0.73rem] text-text-muted">上游交付物：</span>
          {payload.upstreamDocuments.map((doc) => (
            <ArtifactBlock
              key={doc.stageId}
              compact
              openTestId={`card-12-upstream-${doc.stageId}`}
              title={doc.title}
              subtitle={`${doc.format.toUpperCase()} · 点击阅读上游交付`}
              onOpen={() => onOpenUpstreamDoc(doc)}
            />
          ))}
        </div>
      ) : null}

      {/* Concise Stage Goals */}
      {payload.stageGoals.length > 0 ? (
        <ul className="m-0 pl-4 list-disc space-y-0.5 text-[0.8rem] text-text-secondary">
          {payload.stageGoals.map((goal, idx) => (
            <li key={idx} className="break-words">
              <MarkdownView content={goal} compact className="text-text-secondary" />
            </li>
          ))}
        </ul>
      ) : null}

      {/* Single-line live activity summary bar while stage is running */}
      {isRunning ? (
        <div
          data-testid={`card-12-live-activity-${payload.stageId}`}
          className="rounded-[0.42rem] bg-tint-info/60 border border-status-info/35 px-2.5 py-1.5 flex items-center gap-2 text-[0.76rem] text-text-primary min-w-0"
        >
          {renderLiveActivityIcon(liveActivity?.kind)}
          <span className="truncate min-w-0 flex-1">{runningSummaryText}</span>
        </div>
      ) : null}
    </CardShell>
  );
}
