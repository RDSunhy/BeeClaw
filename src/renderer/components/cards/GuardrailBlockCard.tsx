import { useState } from 'react';
import { ShieldAlert } from 'lucide-react';
import type { RequirementCardDto } from '@shared/domain';
import { Button } from '@renderer/components/ui/Button';
import { RoleBadge } from '@renderer/components/ui/RoleBadge';
import { Select } from '@renderer/components/ui/Select';
import { CardShell } from './CardShell';
import { InlineActionInput } from './InlineActionInput';

interface GuardrailBlockCardProps {
  requirement: RequirementCardDto;
  onAllow: (grantScope: 'stage' | 'project') => Promise<void>;
  onDeny: (reason: string) => Promise<void>;
  onStop: () => Promise<void>;
  onOpenDrawer?: () => void;
}

/** CARD-06: PreToolUse H1 high-risk guardrail card. Never offers permanent allow (D29/D61). */
export function GuardrailBlockCard({
  requirement,
  onAllow,
  onDeny,
  onStop,
  onOpenDrawer,
}: GuardrailBlockCardProps) {
  const guardrail = requirement.pendingGuardrail;
  const [reason, setReason] = useState('');
  const [grantScope, setGrantScope] = useState<'stage' | 'project'>(
    guardrail?.accessRequest?.scope ?? 'stage',
  );
  const [submitting, setSubmitting] = useState(false);

  if (!guardrail) return null;

  async function runAction(fn: () => Promise<void>) {
    setSubmitting(true);
    try {
      await fn();
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <CardShell
      testId={`card-06-${requirement.id}`}
      tone="danger"
      onHeaderClick={onOpenDrawer}
      header={
        <div className="flex items-center gap-2 flex-wrap min-w-0 flex-1">
          <ShieldAlert className="w-4 h-4 text-status-danger shrink-0" />
          <span className="mono font-bold text-[0.82rem] text-brand-primary whitespace-nowrap shrink-0">
            #{requirement.id}
          </span>
          <span className="text-[0.84rem] font-semibold text-text-primary truncate min-w-0">
            {requirement.title}
          </span>
          <span className="text-[0.82rem] font-bold text-status-danger whitespace-nowrap shrink-0">
            {guardrail.accessRequest ? '📁 外部目录可写权限申请' : '⚠ 高危操作拦截'}
          </span>
          <RoleBadge roleName={requirement.roleName} assignee={requirement.assignee} tone="warning" />
          <span className="text-[0.76rem] text-text-secondary whitespace-nowrap shrink-0">
            命中规则：{guardrail.ruleName}
          </span>
        </div>
      }
      footer={
        <>
          <Button
            size="sm"
            variant="danger"
            loading={submitting}
            onClick={() => void runAction(onStop)}
          >
            停止任务
          </Button>
          <Button
            size="sm"
            variant="secondary"
            loading={submitting}
            onClick={() =>
              void runAction(() =>
                onDeny(reason.trim() || '请勿执行该高危操作，请使用安全替代方案'),
              )
            }
          >
            拒绝并告知 Worker
          </Button>
          <Button
            size="sm"
            variant="success"
            loading={submitting}
            onClick={() => void runAction(() => onAllow(grantScope))}
          >
            {guardrail.accessRequest
              ? grantScope === 'project'
                ? '授权项目并继续'
                : '授权本阶段并继续'
              : '允许本次执行'}
          </Button>
        </>
      }
    >
      <div className="rounded-[0.42rem] bg-bg-inset border border-border-subtle px-2.5 py-2 mono text-[0.8rem] text-text-primary overflow-x-auto">
        {guardrail.commandOrPath}
      </div>
      <div className="text-[0.74rem] text-text-muted">
        {guardrail.accessRequest
          ? 'Worker 已结束当前轮次，等待你授权目录后重新排队执行。'
          : '当前执行实例正在原地挂起等待审批（保留槽位，锁定重试；最长等待 30 分钟）。'}
      </div>
      {guardrail.accessRequest ? (
        <div className="flex flex-col gap-2 text-[0.76rem] text-text-secondary">
          <div>申请目录：{guardrail.accessRequest.paths.join('、')}</div>
          <div>申请原因：{guardrail.accessRequest.reason}</div>
          <div className="flex items-center gap-2 flex-wrap">
            <span>允许范围</span>
            <Select
              value={grantScope}
              ariaLabel="高危操作允许范围"
              disabled={submitting}
              onValueChange={(value) => setGrantScope(value as 'stage' | 'project')}
              options={[
                { value: 'stage', label: '仅当前阶段' },
                { value: 'project', label: '当前项目后续阶段' },
              ]}
            />
          </div>
        </div>
      ) : null}
      <InlineActionInput
        testId={`card-06-reason-input-${requirement.id}`}
        value={reason}
        disabled={submitting}
        onChange={setReason}
        placeholder="拒绝原因 / 替代方案说明（选填）"
      />
    </CardShell>
  );
}
