import { formatRoleWithAssignee } from '@shared/constants';

export interface RoleBadgeProps {
  roleName: string;
  assignee?: string | null;
  tone?: 'primary' | 'info' | 'success' | 'warning' | 'neutral';
  className?: string;
}

const TONE_CLASSES: Record<NonNullable<RoleBadgeProps['tone']>, string> = {
  primary: 'bg-bg-inset text-text-primary border-border-strong',
  info: 'bg-bg-inset text-text-secondary border-border-subtle',
  success: 'bg-bg-inset text-text-primary border-border-subtle',
  warning: 'bg-tint-warning text-status-warning border-status-warning/25',
  neutral: 'bg-bg-inset text-text-muted border-border-subtle',
};

/** D60: Sole canonical role label component. Always renders role before assignee (e.g. 开发 · 阿码). */
export function RoleBadge({
  roleName,
  assignee,
  tone = 'info',
  className = '',
}: RoleBadgeProps) {
  return (
    <span
      data-testid="role-badge"
      className={`inline-flex items-center px-2 py-0.5 rounded-[0.38rem] text-[0.73rem] font-medium whitespace-nowrap shrink-0 border ${TONE_CLASSES[tone]} ${className}`}
    >
      {formatRoleWithAssignee(roleName, assignee)}
    </span>
  );
}
