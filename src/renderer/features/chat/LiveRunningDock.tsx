import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowUpRight,
  ChevronUp,
  Clock,
  FileEdit,
  HelpCircle,
  Loader2,
  MessageSquareText,
  Sparkles,
  Terminal,
  Wrench,
} from 'lucide-react';
import { formatRoleWithAssignee } from '@shared/constants';
import type { RequirementCardDto } from '@shared/domain';
import { RoleBadge } from '@renderer/components/ui/RoleBadge';
import {
  formatElapsedTimer,
  type LiveActivityKind,
  type LiveActivitySnapshot,
} from '@renderer/utils/live-activity';

interface LiveRunningDockProps {
  requirements: RequirementCardDto[];
  liveActivityByReqId: Record<number, LiveActivitySnapshot>;
  liveActivityByStageId: Record<string, LiveActivitySnapshot>;
  suppressPopover?: boolean;
  onOpenStage: (reqId: number, stageId: string | null) => void;
}

const ACTIVE_STATUS_PRIORITY: Record<string, number> = {
  running: 0,
  decision: 1,
  queued: 2,
};

function renderActivityIcon(kind?: LiveActivityKind) {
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

function getFallbackActionText(req: RequirementCardDto): string {
  if (req.statusSubInfo.trim()) return req.statusSubInfo.trim();
  if (req.status === 'running') return '正在执行阶段任务…';
  if (req.status === 'decision') {
    return req.pendingDecision?.question || req.pendingGuardrail?.commandOrPath || '等待你人工决策…';
  }
  return '正在排队等待并发槽位…';
}

function renderStatusGlyph(status: RequirementCardDto['status']) {
  if (status === 'running') {
    return <Loader2 className="w-3.5 h-3.5 text-brand-primary animate-spin shrink-0" />;
  }
  if (status === 'decision') {
    return <HelpCircle className="w-3.5 h-3.5 text-status-warning shrink-0" />;
  }
  return <Clock className="w-3.5 h-3.5 text-text-muted shrink-0" />;
}

/** Integrated lightweight top bar embedded inside the Composer frame with hover upward popover. */
export function LiveRunningDock({
  requirements,
  liveActivityByReqId,
  liveActivityByStageId,
  suppressPopover = false,
  onOpenStage,
}: LiveRunningDockProps) {
  const activeTasks = useMemo(() => {
    return requirements
      .filter(
        (req) => req.status === 'running' || req.status === 'queued' || req.status === 'decision',
      )
      .sort((a, b) => {
        const pA = ACTIVE_STATUS_PRIORITY[a.status] ?? 9;
        const pB = ACTIVE_STATUS_PRIORITY[b.status] ?? 9;
        if (pA !== pB) return pA - pB;
        if (a.priorityTier !== b.priorityTier) return a.priorityTier - b.priorityTier;
        if (a.queueOrder !== b.queueOrder) return a.queueOrder - b.queueOrder;
        return a.id - b.id;
      });
  }, [requirements]);

  const hasRunningTask = useMemo(
    () => activeTasks.some((req) => req.status === 'running'),
    [activeTasks],
  );

  const [nowMs, setNowMs] = useState(() => Date.now());
  const [popoverOpen, setPopoverOpen] = useState(false);
  const openTimerRef = useRef<number | null>(null);
  const closeTimerRef = useRef<number | null>(null);

  useEffect(() => {
    if (!hasRunningTask) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [hasRunningTask]);

  useEffect(() => {
    if (suppressPopover || activeTasks.length === 0) {
      setPopoverOpen(false);
    }
  }, [suppressPopover, activeTasks.length]);

  useEffect(() => {
    return () => {
      if (openTimerRef.current !== null) window.clearTimeout(openTimerRef.current);
      if (closeTimerRef.current !== null) window.clearTimeout(closeTimerRef.current);
    };
  }, []);

  if (activeTasks.length === 0) return null;

  function clearTimers() {
    if (openTimerRef.current !== null) {
      window.clearTimeout(openTimerRef.current);
      openTimerRef.current = null;
    }
    if (closeTimerRef.current !== null) {
      window.clearTimeout(closeTimerRef.current);
      closeTimerRef.current = null;
    }
  }

  function handleMouseEnter() {
    if (suppressPopover) return;
    clearTimers();
    openTimerRef.current = window.setTimeout(() => {
      setPopoverOpen(true);
    }, 120);
  }

  function handleMouseLeave() {
    clearTimers();
    closeTimerRef.current = window.setTimeout(() => {
      setPopoverOpen(false);
    }, 180);
  }

  const resolveActivity = (req: RequirementCardDto): LiveActivitySnapshot | null => {
    if (req.currentStageId && liveActivityByStageId[req.currentStageId]) {
      return liveActivityByStageId[req.currentStageId];
    }
    return liveActivityByReqId[req.id] ?? null;
  };

  const singleTask = activeTasks.length === 1 ? activeTasks[0] : null;
  const runningCount = activeTasks.filter((r) => r.status === 'running').length;
  const decisionCount = activeTasks.filter((r) => r.status === 'decision').length;
  const queuedCount = activeTasks.filter((r) => r.status === 'queued').length;

  const compactSummary = (() => {
    if (singleTask) {
      const roleLabel = formatRoleWithAssignee(singleTask.roleName, singleTask.assignee);
      const statusText =
        singleTask.status === 'running'
          ? `运行中 · ${formatElapsedTimer(singleTask.stageStartedAt ?? singleTask.updatedAt, nowMs)}`
          : singleTask.status === 'decision'
            ? '待决策'
            : '排队中';
      return `#${singleTask.id} ${roleLabel} ${statusText}`;
    }
    const parts: string[] = [];
    if (runningCount > 0) parts.push(`${runningCount} 个运行中`);
    if (decisionCount > 0) parts.push(`${decisionCount} 个待决策`);
    if (queuedCount > 0) parts.push(`${queuedCount} 个排队`);
    return parts.join(' · ');
  })();

  const leadingStatus: RequirementCardDto['status'] = singleTask
    ? singleTask.status
    : runningCount > 0
      ? 'running'
      : decisionCount > 0
        ? 'decision'
        : 'queued';

  return (
    <div
      data-testid="live-running-dock"
      data-mode={singleTask ? 'single' : 'multi'}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
      className="relative shrink-0"
    >
      {/* Absolute-positioned Upward Popover on Hover/Click (zero layout shift on chat stream) */}
      {popoverOpen && !suppressPopover ? (
        <div
          data-testid="live-dock-popover"
          className="absolute left-0 right-0 bottom-full pb-1.5 z-30"
        >
          <div className="rounded-[0.62rem] bg-bg-surface border border-border-strong shadow-[var(--shadow-popover)] p-2 flex flex-col gap-1.5">
            <div className="px-1.5 flex items-center justify-between gap-2 text-[0.72rem] font-semibold text-text-muted">
              <span>当前会话活跃任务 ({activeTasks.length})</span>
              <span>点击任意任务打开阶段工作台</span>
            </div>
            <div className="max-h-[12.5rem] overflow-y-auto flex flex-col gap-1 pr-0.5">
              {activeTasks.map((req) => {
                const activity = resolveActivity(req);
                const actionText = activity?.text || getFallbackActionText(req);
                const tail =
                  req.status === 'running'
                    ? formatElapsedTimer(req.stageStartedAt ?? req.updatedAt, nowMs)
                    : req.status === 'decision'
                      ? '待决策'
                      : '排队中';
                return (
                  <button
                    key={req.id}
                    type="button"
                    data-testid={`live-dock-row-${req.id}`}
                    onClick={() => {
                      clearTimers();
                      setPopoverOpen(false);
                      onOpenStage(req.id, req.currentStageId);
                    }}
                    className="w-full text-left rounded-[0.45rem] bg-bg-elevated/80 border border-border-subtle hover:border-brand-primary px-2.5 py-1.5 flex items-center gap-2 cursor-pointer transition-colors group"
                  >
                    {renderStatusGlyph(req.status)}
                    <span className="mono font-bold text-[0.76rem] text-brand-primary whitespace-nowrap shrink-0">
                      #{req.id}
                    </span>
                    <span className="text-[0.78rem] font-semibold text-text-primary truncate max-w-[11rem] min-w-0">
                      {req.title}
                    </span>
                    <RoleBadge
                      roleName={req.roleName}
                      assignee={req.assignee}
                      tone={
                        req.status === 'decision'
                          ? 'warning'
                          : req.status === 'running'
                            ? 'info'
                            : 'neutral'
                      }
                    />
                    <span className="flex-1 min-w-0 inline-flex items-center gap-1 text-[0.74rem] text-text-secondary">
                      {req.status === 'running' ? renderActivityIcon(activity?.kind) : null}
                      <span className="truncate min-w-0">{actionText}</span>
                    </span>
                    <span
                      data-testid={`live-dock-timer-${req.id}`}
                      className="mono text-[0.72rem] text-text-muted whitespace-nowrap shrink-0"
                    >
                      {tail}
                    </span>
                    <ArrowUpRight className="w-3.5 h-3.5 text-text-muted group-hover:text-brand-primary shrink-0 transition-colors" />
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      ) : null}

      {/* Slim Integrated Top Bar (~2rem) */}
      <div
        role="button"
        tabIndex={0}
        aria-expanded={popoverOpen}
        data-testid="live-dock-trigger"
        onClick={() => {
          clearTimers();
          setPopoverOpen((prev) => !prev);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            clearTimers();
            setPopoverOpen((prev) => !prev);
          } else if (e.key === 'Escape' && popoverOpen) {
            e.preventDefault();
            setPopoverOpen(false);
          }
        }}
        className="h-[2rem] px-4 border-b border-border-subtle bg-bg-elevated/75 hover:bg-bg-hover rounded-t-[1.375rem] flex items-center justify-between gap-2 cursor-pointer select-none transition-colors"
      >
        <div className="flex items-center gap-2 min-w-0 flex-1">
          {leadingStatus === 'running' ? (
            <span className="w-1.5 h-1.5 rounded-full bg-brand-primary animate-pulse shrink-0" />
          ) : null}
          {renderStatusGlyph(leadingStatus)}
          <span className="text-[0.76rem] font-medium text-text-primary truncate min-w-0">
            {compactSummary}
          </span>
        </div>

        <span className="inline-flex items-center gap-1 text-[0.71rem] text-text-muted whitespace-nowrap shrink-0">
          <span>悬停查看详情</span>
          <ChevronUp
            className={`w-3.5 h-3.5 transition-transform duration-150 ${
              popoverOpen ? 'rotate-180 text-brand-primary' : ''
            }`}
          />
        </span>
      </div>
    </div>
  );
}
