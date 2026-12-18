import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  FileText,
  RotateCcw,
  Send,
  Square,
  XCircle,
} from 'lucide-react';
import type { BlockedAlertCardPayload, RequirementCardDto } from '@shared/domain';
import { MarkdownView } from '@renderer/components/common/MarkdownView';
import { Button } from '@renderer/components/ui/Button';
import { Textarea } from '@renderer/components/ui/Input';
import { RoleBadge } from '@renderer/components/ui/RoleBadge';
import { CardShell } from './CardShell';

interface BlockedAlertCardProps {
  payload: BlockedAlertCardPayload;
  liveRequirement?: RequirementCardDto;
  onRetry: () => Promise<void>;
  onRetryWithHint: (hint: string) => Promise<void>;
  onStop: () => Promise<void>;
  onOpenDrawer: () => void;
  onOpenDocument?: () => void;
}

/** CARD-13: Blocked or failed alert card in main chat with click-to-expand single-shot hint input. */
export function BlockedAlertCard({
  payload,
  liveRequirement,
  onRetry,
  onRetryWithHint,
  onStop,
  onOpenDrawer,
  onOpenDocument,
}: BlockedAlertCardProps) {
  const [hintExpanded, setHintExpanded] = useState(false);
  const [hintText, setHintText] = useState('');
  const [busyAction, setBusyAction] = useState<'retry' | 'hint' | 'stop' | null>(null);
  const [reasonExpanded, setReasonExpanded] = useState(false);
  const [canCollapseReason, setCanCollapseReason] = useState(false);
  const reasonBoxRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const lineCount = payload.reasonSummary.split(/\r?\n/).length;
    const heuristicLong = lineCount > 6 || payload.reasonSummary.length > 260;
    const el = reasonBoxRef.current;
    if (el) {
      const overflows = el.scrollHeight > el.clientHeight + 4;
      setCanCollapseReason(overflows || heuristicLong);
    } else {
      setCanCollapseReason(heuristicLong);
    }
  }, [payload.reasonSummary]);

  const isPending =
    payload.status === 'pending' &&
    (!liveRequirement || liveRequirement.status === 'blocked' || liveRequirement.status === 'failed');
  const isDanger = payload.severity === 'failed';
  const canReadDoc = Boolean(payload.stageId && payload.documentTitle && onOpenDocument);

  async function runAction(kind: 'retry' | 'hint' | 'stop', fn: () => Promise<void>) {
    setBusyAction(kind);
    try {
      await fn();
    } finally {
      setBusyAction(null);
    }
  }

  async function handleSubmitHint() {
    const trimmed = hintText.trim();
    if (!trimmed) return;
    await runAction('hint', async () => {
      await onRetryWithHint(trimmed);
      setHintText('');
      setHintExpanded(false);
    });
  }

  return (
    <CardShell
      testId={`card-13-${payload.requirementId}`}
      tone={isPending ? (isDanger ? 'danger' : 'warning') : 'neutral'}
      resolved={!isPending}
      onHeaderClick={onOpenDrawer}
      header={
        <>
          <div className="flex items-center gap-2 min-w-0 flex-1 flex-wrap">
            {isDanger ? (
              <XCircle className="w-4 h-4 text-status-danger shrink-0" />
            ) : (
              <AlertTriangle className="w-4 h-4 text-status-warning shrink-0" />
            )}
            <span className="mono font-bold text-[0.82rem] whitespace-nowrap shrink-0">
              #{payload.requirementId}
            </span>
            <span className="text-[0.84rem] font-semibold text-text-primary truncate min-w-0">
              {payload.requirementTitle}
            </span>
            <RoleBadge
              roleName={payload.roleName}
              assignee={payload.assignee}
              tone={isPending ? 'warning' : 'neutral'}
            />
          </div>
          <span
            className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[0.72rem] font-semibold border whitespace-nowrap shrink-0 ${
              isPending
                ? isDanger
                  ? 'bg-tint-danger text-status-danger border-status-danger/40'
                  : 'bg-tint-warning text-status-warning border-status-warning/40'
                : 'bg-tint-neutral text-text-secondary border-border-subtle'
            }`}
          >
            {payload.status === 'retried'
              ? '已重新入队重试'
              : payload.status === 'stopped'
                ? '已停止'
                : isPending
                  ? isDanger
                    ? '执行失败'
                    : '执行受阻'
                  : '已处理'}
          </span>
        </>
      }
      footer={
        isPending ? (
          <>
            <Button size="sm" variant="ghost" onClick={onOpenDrawer}>
              查看详情
            </Button>
            {canReadDoc ? (
              <Button
                size="sm"
                variant="secondary"
                data-testid={`card-13-read-doc-${payload.requirementId}`}
                icon={<FileText className="w-3.5 h-3.5" />}
                onClick={onOpenDocument}
              >
                阅读文档
              </Button>
            ) : null}
            <Button
              size="sm"
              variant="danger"
              icon={<Square className="w-3.5 h-3.5" />}
              loading={busyAction === 'stop'}
              disabled={busyAction !== null}
              onClick={() => void runAction('stop', onStop)}
            >
              停止任务
            </Button>
            <Button
              size="sm"
              variant="warning"
              data-testid={`card-13-expand-hint-${payload.requirementId}`}
              disabled={busyAction !== null}
              onClick={() => setHintExpanded((v) => !v)}
            >
              {hintExpanded ? '收起提示' : '补充提示并重试'}
            </Button>
            <Button
              size="sm"
              variant="primary"
              data-testid={`card-13-retry-${payload.requirementId}`}
              icon={<RotateCcw className="w-3.5 h-3.5" />}
              loading={busyAction === 'retry'}
              disabled={busyAction !== null}
              onClick={() => void runAction('retry', onRetry)}
            >
              一键重试
            </Button>
          </>
        ) : (
          <>
            <Button size="sm" variant="ghost" onClick={onOpenDrawer}>
              查看详情
            </Button>
            {canReadDoc ? (
              <Button
                size="sm"
                variant="secondary"
                data-testid={`card-13-read-doc-${payload.requirementId}`}
                icon={<FileText className="w-3.5 h-3.5" />}
                onClick={onOpenDocument}
              >
                阅读文档
              </Button>
            ) : null}
          </>
        )
      }
    >
      <div
        data-testid={`card-13-reason-${payload.requirementId}`}
        className="rounded-[0.45rem] bg-bg-surface/80 border border-border-subtle px-3 py-2 flex flex-col gap-1.5"
      >
        <div
          ref={reasonBoxRef}
          className={`relative ${!reasonExpanded ? 'max-h-[9rem] overflow-hidden' : ''}`}
        >
          <MarkdownView content={payload.reasonSummary} compact />
          {!reasonExpanded && canCollapseReason ? (
            <div className="pointer-events-none absolute inset-x-0 bottom-0 h-7 bg-gradient-to-t from-bg-surface to-transparent" />
          ) : null}
        </div>
        {canCollapseReason ? (
          <div className="flex justify-end">
            <button
              type="button"
              data-testid={`card-13-toggle-expand-${payload.requirementId}`}
              onClick={() => setReasonExpanded((v) => !v)}
              className="inline-flex items-center gap-1 text-[0.74rem] font-medium text-brand-primary hover:underline cursor-pointer whitespace-nowrap shrink-0"
            >
              {reasonExpanded ? (
                <>
                  <span>收起</span>
                  <ChevronUp className="w-3.5 h-3.5" />
                </>
              ) : (
                <>
                  <span>展开全部</span>
                  <ChevronDown className="w-3.5 h-3.5" />
                </>
              )}
            </button>
          </div>
        ) : null}
      </div>

      {payload.retryHint ? (
        <div className="flex items-center gap-1.5 text-[0.76rem] text-status-success">
          <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
          <span className="truncate">已附带纠偏提示：{payload.retryHint}</span>
        </div>
      ) : null}

      {isPending && hintExpanded ? (
        <div
          data-testid={`card-13-hint-form-${payload.requirementId}`}
          className="rounded-[0.5rem] bg-bg-surface border border-brand-primary p-2.5 flex flex-col gap-2"
        >
          <Textarea
            rows={2}
            value={hintText}
            onChange={(e) => setHintText(e.target.value)}
            placeholder="输入纠偏或补充说明，提交后将自动收起并重新插回队首执行…"
          />
          <div className="flex items-center justify-end gap-2">
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                setHintExpanded(false);
                setHintText('');
              }}
            >
              取消
            </Button>
            <Button
              size="sm"
              variant="primary"
              icon={<Send className="w-3.5 h-3.5" />}
              disabled={!hintText.trim() || busyAction !== null}
              loading={busyAction === 'hint'}
              onClick={() => void handleSubmitHint()}
            >
              提交并重试
            </Button>
          </div>
        </div>
      ) : null}
    </CardShell>
  );
}
