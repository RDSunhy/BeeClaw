import {
  AlertTriangle,
  Check,
  CheckCircle2,
  Clock,
  HelpCircle,
  Loader2,
  PauseCircle,
  ShieldAlert,
  Square,
  XCircle,
} from 'lucide-react';
import type { PendingInteractionType, RequirementStatus, ReviewKind } from '@shared/domain';

interface StatusPillProps {
  status: RequirementStatus;
  reviewKind?: ReviewKind | null;
  pendingInteractionType?: PendingInteractionType | null;
  labelOverride?: string;
  className?: string;
}

export function StatusPill({
  status,
  reviewKind,
  pendingInteractionType,
  labelOverride,
  className = '',
}: StatusPillProps) {
  let label = '';
  let toneClass = 'bg-tint-neutral text-text-secondary border-border-subtle';
  let icon = <Clock className="w-3 h-3" />;

  switch (status) {
    case 'queued':
      label = '排队中';
      toneClass = 'bg-tint-neutral text-text-secondary border-border-subtle';
      icon = <Clock className="w-3 h-3" />;
      break;
    case 'running':
      label = '进行中';
      toneClass = 'bg-brand-primary-tint text-brand-primary border-brand-primary/25';
      icon = <Loader2 className="w-3 h-3 animate-spin" />;
      break;
    case 'decision':
      if (pendingInteractionType === 'guardrail') {
        label = '高危拦截';
        toneClass = 'bg-tint-danger text-status-danger border-status-danger/30';
        icon = <ShieldAlert className="w-3 h-3" />;
      } else {
        label = '等你决策';
        toneClass = 'bg-tint-warning text-status-warning border-status-warning/25';
        icon = <HelpCircle className="w-3 h-3" />;
      }
      break;
    case 'review':
      label = reviewKind === 'stage' ? '阶段待验收' : '最终待验收';
      toneClass = 'bg-tint-success text-status-success border-status-success/25';
      icon = <CheckCircle2 className="w-3 h-3" />;
      break;
    case 'blocked':
      label = '受阻';
      toneClass = 'bg-tint-danger text-status-danger border-status-danger/30';
      icon = <AlertTriangle className="w-3 h-3" />;
      break;
    case 'failed':
      label = '失败';
      toneClass = 'bg-tint-danger text-status-danger border-status-danger/30';
      icon = <XCircle className="w-3 h-3" />;
      break;
    case 'interrupted':
      label = '已中断';
      toneClass = 'bg-tint-danger text-status-danger border-status-danger/30';
      icon = <PauseCircle className="w-3 h-3" />;
      break;
    case 'paused':
      label = '已暂停';
      toneClass = 'bg-tint-warning text-status-warning border-status-warning/25';
      icon = <PauseCircle className="w-3 h-3" />;
      break;
    case 'completed':
      label = '已完成';
      toneClass = 'bg-tint-success text-status-success border-status-success/25';
      icon = <Check className="w-3 h-3" />;
      break;
    case 'stopped':
      label = '已停止';
      toneClass = 'bg-tint-neutral text-text-muted border-border-subtle';
      icon = <Square className="w-3 h-3" />;
      break;
  }

  const finalLabel = labelOverride?.trim() ? labelOverride : label;

  return (
    <span
      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[0.72rem] font-medium whitespace-nowrap shrink-0 border ${toneClass} ${className}`}
    >
      {icon}
      {finalLabel}
    </span>
  );
}
