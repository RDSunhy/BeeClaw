import { Pin, Zap } from 'lucide-react';
import type { RequirementCardDto } from '@shared/domain';
import { Button } from '@renderer/components/ui/Button';
import { RoleBadge } from '@renderer/components/ui/RoleBadge';
import { StatusPill } from '@renderer/components/ui/StatusPill';
import { formatRelativeAgo, formatRelativeDuration } from '@renderer/utils/ux-helpers';
import { WorkerDecisionCard } from './WorkerDecisionCard';

interface TaskStatusCardProps {
  requirement: RequirementCardDto;
  queuePosition?: number;
  nowMs?: number;
  onOpen: () => void;
  onPin?: () => void;
  onSubmitDecision?: (answer: string, remember: boolean) => Promise<void>;
}

/** CARD-07: Right TaskPanel card supporting 4 morphologies (abnormal, review, running, queued). No inputs (D61). */
export function TaskStatusCard({
  requirement,
  queuePosition,
  nowMs,
  onOpen,
  onPin,
  onSubmitDecision,
}: TaskStatusCardProps) {
  const isAbnormal =
    requirement.status === 'blocked' ||
    requirement.status === 'failed' ||
    requirement.status === 'interrupted' ||
    (requirement.status === 'decision' && requirement.pendingInteractionType === 'guardrail');
  const isReview = requirement.status === 'review';
  const isQueued = requirement.status === 'queued';

  const cardToneClass = isAbnormal
    ? 'bg-tint-danger border-status-danger'
    : requirement.status === 'decision'
      ? 'bg-bg-elevated border-status-warning'
      : isReview
        ? 'bg-bg-elevated border-status-success'
        : isQueued
          ? 'bg-bg-inset border-border-subtle'
          : 'bg-bg-elevated border-border-subtle';

  const tokenText =
    requirement.usage && requirement.usage.totalTokens > 0
      ? `${(requirement.usage.totalTokens / 1000).toFixed(1)}k${
          requirement.usage.contextPercent !== null
            ? ` · ${requirement.usage.contextPercent}%`
            : ''
        }`
      : null;

  const durationText =
    requirement.status === 'running'
      ? formatRelativeDuration(requirement.stageStartedAt, nowMs)
      : null;
  const activityText =
    requirement.status === 'running'
      ? formatRelativeAgo(requirement.lastActivityAt, nowMs)
      : null;

  return (
    <article
      data-testid={`task-card-${requirement.id}`}
      className={`rounded-[0.55rem] border p-2.5 flex flex-col gap-1.5 transition-colors hover:border-brand-primary ${cardToneClass}`}
    >
      <button
        type="button"
        onClick={onOpen}
        className="w-full text-left flex flex-col gap-1.5 cursor-pointer bg-transparent border-0 p-0 text-inherit"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5 min-w-0">
            <span className="mono font-bold text-[0.8rem] text-brand-primary shrink-0">
              #{requirement.id}
            </span>
            <RoleBadge
              roleName={requirement.roleName}
              assignee={requirement.assignee}
              tone={isAbnormal ? 'warning' : isReview ? 'success' : 'info'}
            />
            <span className="text-[0.84rem] font-semibold text-text-primary truncate">
              {requirement.title}
            </span>
          </div>
          <StatusPill
            status={requirement.status}
            reviewKind={requirement.reviewKind}
            pendingInteractionType={requirement.pendingInteractionType}
          />
        </div>

        {!isQueued ? (
          <div className="flex items-center justify-between gap-2 text-[0.76rem] text-text-secondary">
            <span className="truncate">
              {isReview && requirement.diffStats
                ? `+${requirement.diffStats.additions} −${requirement.diffStats.deletions} · ${requirement.diffStats.filesCount} 文件`
                : requirement.statusSubInfo || requirement.lastReportSummary}
            </span>
            <div className="flex items-center gap-1.5 shrink-0 text-[0.72rem] text-text-muted mono">
              {durationText ? <span>{durationText}</span> : null}
              {activityText ? <span>· {activityText}</span> : null}
              {tokenText ? (
                <span className="inline-flex items-center gap-0.5">
                  <Zap className="w-3 h-3 text-brand-amber" />
                  {tokenText}
                </span>
              ) : null}
            </div>
          </div>
        ) : null}

        {requirement.diffViolations.length > 0 ? (
          <div className="text-[0.74rem] text-status-danger font-semibold">
            ⚠ 越界 {requirement.diffViolations.length} 项
          </div>
        ) : null}
      </button>

      {requirement.status === 'decision' &&
      requirement.pendingInteractionType === 'decision' &&
      requirement.pendingDecision &&
      onSubmitDecision ? (
        <WorkerDecisionCard
          requirement={requirement}
          compact
          onSubmit={onSubmitDecision}
          onOpenMore={onOpen}
        />
      ) : null}

      {isQueued ? (
        <div className="flex items-center justify-between gap-2 text-[0.76rem] text-text-secondary">
          <button
            type="button"
            onClick={onOpen}
            className="text-left bg-transparent border-0 p-0 text-inherit cursor-pointer flex-1 truncate"
          >
            {queuePosition ? `第 ${queuePosition} 位` : '等待槽位'}
            {requirement.priorityTier === 0 ? ' · 优先队列' : ''}
          </button>
          {onPin ? (
            <Button
              size="sm"
              variant="ghost"
              icon={<Pin className="w-3 h-3" />}
              onClick={onPin}
            >
              置顶
            </Button>
          ) : null}
        </div>
      ) : null}
    </article>
  );
}
