import { useState } from 'react';
import {
  Check,
  CheckCircle2,
  Clock,
  FileCode2,
  GitCommitHorizontal,
  RotateCcw,
  Send,
} from 'lucide-react';
import type { RequirementCardDto, RoleDto, StageDeliveryCardPayload } from '@shared/domain';
import { formatRoleWithAssignee } from '@shared/constants';
import { ArtifactBlock } from '@renderer/components/common/ArtifactBlock';
import { MarkdownView } from '@renderer/components/common/MarkdownView';
import { Button } from '@renderer/components/ui/Button';
import { Textarea } from '@renderer/components/ui/Input';
import { RoleBadge } from '@renderer/components/ui/RoleBadge';
import { Select } from '@renderer/components/ui/Select';
import { CardShell } from './CardShell';

interface StageDeliveryCardProps {
  payload: StageDeliveryCardPayload;
  liveRequirement?: RequirementCardDto;
  reworkRoleOptions?: RoleDto[];
  defaultReworkRoleId?: string;
  onOpenDocument: () => void;
  onExportDocument?: () => Promise<void>;
  onOpenDiff: () => void;
  onOpenDrawer: () => void;
  onApproveStage: () => Promise<void>;
  onRework: (message: string, targetRoleId: string, forceReadonly: boolean) => Promise<void>;
  onCommitFinal: () => void;
  onArchiveFinal: (allowDirtyDirect: boolean) => Promise<void>;
}

const STATUS_BADGE: Record<
  StageDeliveryCardPayload['status'],
  { label: string; className: string }
> = {
  completed: {
    label: '阶段完成 · 自动交接',
    className: 'bg-tint-info text-status-info border-status-info/40',
  },
  pending_stage_review: {
    label: '待阶段验收',
    className: 'bg-tint-success text-status-success border-status-success/40',
  },
  pending_final_review: {
    label: '最终待验收',
    className: 'bg-tint-success text-status-success border-status-success/40',
  },
  verdict_pass: {
    label: '审查通过',
    className: 'bg-tint-success text-status-success border-status-success/40',
  },
  verdict_changes_requested: {
    label: '审查打回返工',
    className: 'bg-tint-warning text-status-warning border-status-warning/40',
  },
  approved_handoff: {
    label: '已确认推进',
    className: 'bg-tint-neutral text-text-secondary border-border-subtle',
  },
  rework_requested: {
    label: '已发起返工',
    className: 'bg-tint-neutral text-text-secondary border-border-subtle',
  },
  committed: {
    label: '已本地提交',
    className: 'bg-tint-neutral text-text-secondary border-border-subtle',
  },
  archived: {
    label: '已标记完成',
    className: 'bg-tint-neutral text-text-secondary border-border-subtle',
  },
  stopped: {
    label: '已停止',
    className: 'bg-tint-neutral text-text-muted border-border-subtle',
  },
};

function formatDuration(ms: number | null): string | null {
  if (ms === null || ms < 0) return null;
  const secs = Math.round(ms / 1000);
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
}

/** CARD-11: Stage delivery & review card in main chat with click-to-expand single-shot rework form. */
export function StageDeliveryCard({
  payload,
  liveRequirement,
  reworkRoleOptions = [],
  defaultReworkRoleId,
  onOpenDocument,
  onExportDocument,
  onOpenDiff,
  onOpenDrawer,
  onApproveStage,
  onRework,
  onCommitFinal,
  onArchiveFinal,
}: StageDeliveryCardProps) {
  const [reworkExpanded, setReworkExpanded] = useState(false);
  const [reworkText, setReworkText] = useState('');
  const [selectedRoleId, setSelectedRoleId] = useState<string>(
    defaultReworkRoleId || payload.roleId,
  );
  const [busyAction, setBusyAction] = useState<'approve' | 'rework' | 'archive' | 'export' | null>(null);

  const isPendingReview =
    (payload.status === 'pending_stage_review' || payload.status === 'pending_final_review') &&
    (!liveRequirement || liveRequirement.status === 'review');
  const isTerminalResolved =
    payload.status === 'approved_handoff' ||
    payload.status === 'rework_requested' ||
    payload.status === 'committed' ||
    payload.status === 'archived' ||
    payload.status === 'stopped';

  const statusMeta = STATUS_BADGE[payload.status];
  const durationLabel = formatDuration(payload.durationMs);
  const diffStats = liveRequirement?.diffStats ?? payload.diffStats;
  const workspaceMode = liveRequirement?.workspaceMode ?? payload.workspaceMode;

  const effectiveRoleId = selectedRoleId || payload.roleId;
  const chosenRole = reworkRoleOptions.find((r) => r.id === effectiveRoleId);
  const isFinalReadonlyGuard =
    payload.reviewKind === 'final' &&
    Boolean(chosenRole && chosenRole.accessMode === 'read-only');

  async function runBusy(
    kind: 'approve' | 'rework' | 'archive' | 'export',
    fn: () => Promise<void>,
  ) {
    setBusyAction(kind);
    try {
      await fn();
    } finally {
      setBusyAction(null);
    }
  }

  async function handleSubmitRework(forceReadonlyOverride = false) {
    const trimmed = reworkText.trim();
    if (!trimmed) return;
    if (isFinalReadonlyGuard && !forceReadonlyOverride) {
      return;
    }
    const forceReadonly =
      payload.reviewKind === 'stage'
        ? Boolean(!chosenRole || chosenRole.accessMode === 'read-only')
        : Boolean(forceReadonlyOverride);

    await runBusy('rework', async () => {
      await onRework(trimmed, effectiveRoleId, forceReadonly);
      setReworkText('');
      setReworkExpanded(false);
    });
  }

  const nextRoleLabel = payload.nextRoleName
    ? formatRoleWithAssignee(payload.nextRoleName, payload.nextAssignee ?? '')
    : null;

  return (
    <CardShell
      testId={`card-11-${payload.stageId}`}
      tone={isPendingReview ? 'primary' : 'neutral'}
      resolved={isTerminalResolved}
      onHeaderClick={onOpenDrawer}
      header={
        <>
          <div className="flex items-center gap-2 min-w-0 flex-1 flex-wrap">
            <CheckCircle2
              className={`w-4 h-4 shrink-0 ${
                isPendingReview ? 'text-status-success' : 'text-brand-primary'
              }`}
            />
            <span className="mono font-bold text-[0.82rem] text-brand-primary whitespace-nowrap shrink-0">
              #{payload.requirementId}
            </span>
            <span className="text-[0.84rem] font-semibold text-text-primary truncate min-w-0">
              {payload.requirementTitle}
            </span>
            <RoleBadge
              roleName={payload.roleName}
              assignee={payload.assignee}
              tone={isPendingReview ? 'success' : 'info'}
            />
            {durationLabel ? (
              <span className="inline-flex items-center gap-1 text-[0.72rem] text-text-muted whitespace-nowrap shrink-0">
                <Clock className="w-3 h-3" />
                <span>{durationLabel}</span>
              </span>
            ) : null}
          </div>
          <span
            className={`inline-flex items-center px-2 py-0.5 rounded-full text-[0.72rem] font-semibold border whitespace-nowrap shrink-0 ${statusMeta.className}`}
          >
            {statusMeta.label}
          </span>
        </>
      }
      footer={
        isPendingReview ? (
          <>
            <Button size="sm" variant="ghost" onClick={onOpenDrawer}>
              详情
            </Button>
            <Button
              size="sm"
              variant="ghost"
              data-testid={`card-11-expand-rework-${payload.stageId}`}
              icon={<RotateCcw className="w-3.5 h-3.5" />}
              disabled={busyAction !== null}
              onClick={() => setReworkExpanded((v) => !v)}
            >
              {reworkExpanded ? '收起返工' : '要求返工'}
            </Button>

            {payload.status === 'pending_stage_review' ? (
              <Button
                size="sm"
                variant="primary"
                data-testid={`card-11-approve-${payload.stageId}`}
                icon={<Check className="w-3.5 h-3.5" />}
                loading={busyAction === 'approve'}
                disabled={busyAction !== null}
                onClick={() => void runBusy('approve', onApproveStage)}
              >
                {nextRoleLabel ? `通过并推进「${payload.nextRoleName}」` : '确认通过'}
              </Button>
            ) : !payload.requiresCommit ? (
              <Button
                size="sm"
                variant="primary"
                data-testid={`card-11-archive-${payload.stageId}`}
                icon={<Check className="w-3.5 h-3.5" />}
                loading={busyAction === 'archive'}
                disabled={busyAction !== null}
                onClick={() => void runBusy('archive', () => onArchiveFinal(false))}
              >
                确认归档
              </Button>
            ) : (
              <>
                <Button size="sm" variant="ghost" onClick={onOpenDiff}>
                  查看 Diff
                </Button>
                {workspaceMode === 'direct' ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    data-testid={`card-11-mark-done-direct-${payload.stageId}`}
                    loading={busyAction === 'archive'}
                    disabled={busyAction !== null}
                    onClick={() => void runBusy('archive', () => onArchiveFinal(true))}
                  >
                    仅标记完成（暂不提交）
                  </Button>
                ) : null}
                <Button
                  size="sm"
                  variant="primary"
                  data-testid={`card-11-commit-${payload.stageId}`}
                  icon={<GitCommitHorizontal className="w-3.5 h-3.5" />}
                  disabled={busyAction !== null}
                  onClick={onCommitFinal}
                >
                  完成并提交
                </Button>
              </>
            )}
          </>
        ) : (
          <Button size="sm" variant="ghost" onClick={onOpenDrawer}>
            查看详情
          </Button>
        )
      }
    >
      {/* Claude Artifact Deliverable Block (hidden when deliveryMode === 'none') */}
      {payload.hasDocument !== false && payload.documentTitle ? (
        <ArtifactBlock
          openTestId={`card-11-doc-chip-${payload.stageId}`}
          exportTestId={onExportDocument ? `card-11-export-doc-${payload.stageId}` : undefined}
          title={payload.documentTitle}
          subtitle={`${payload.documentFormat.toUpperCase()} · ${formatRoleWithAssignee(payload.roleName, payload.assignee)}交付物 · 点击阅读`}
          onOpen={onOpenDocument}
          onExport={
            onExportDocument ? () => void runBusy('export', onExportDocument) : undefined
          }
          exporting={busyAction === 'export'}
        />
      ) : null}

      {(diffStats && diffStats.filesCount > 0) || payload.verdict ? (
        <div className="flex items-center gap-2 flex-wrap">
          {diffStats && diffStats.filesCount > 0 ? (
            <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-[0.38rem] bg-bg-inset border border-border-subtle mono text-[0.73rem] text-text-secondary whitespace-nowrap shrink-0">
              <FileCode2 className="w-3.5 h-3.5 text-text-muted shrink-0" />
              <span>{diffStats.filesCount} 文件</span>
              <span className="text-status-success">+{diffStats.additions}</span>
              <span className="text-status-danger">-{diffStats.deletions}</span>
            </span>
          ) : null}

          {payload.verdict ? (
            <span
              className={`inline-flex items-center px-2 py-0.5 rounded-full text-[0.72rem] font-medium border whitespace-nowrap shrink-0 ${
                payload.verdict === 'pass'
                  ? 'bg-tint-success text-status-success border-status-success/30'
                  : 'bg-tint-warning text-status-warning border-status-warning/30'
              }`}
            >
              {payload.verdict === 'pass'
                ? '审查 Verdict: PASS'
                : `审查发现 ${payload.findingsCount} 项问题`}
            </span>
          ) : null}
        </div>
      ) : null}

      {/* Bullet Summary */}
      {payload.summaryPoints.length > 0 ? (
        <ul className="m-0 pl-4 list-disc space-y-0.5 text-[0.8rem] text-text-primary">
          {payload.summaryPoints.map((pt, idx) => (
            <li key={idx} className="break-words">
              <MarkdownView content={pt} compact />
            </li>
          ))}
        </ul>
      ) : null}

      {nextRoleLabel && payload.status === 'completed' ? (
        <div className="text-[0.75rem] text-text-muted">
          已自动交接下一阶段：{nextRoleLabel}
        </div>
      ) : null}

      {payload.resolvedSummary ? (
        <div className="rounded-[0.42rem] bg-bg-surface/70 border border-border-subtle px-2.5 py-1.5 text-[0.76rem] text-text-secondary">
          处理记录：{payload.resolvedSummary}
        </div>
      ) : null}

      {/* Click-to-expand single-shot rework form */}
      {isPendingReview && reworkExpanded ? (
        <div
          data-testid={`card-11-rework-form-${payload.stageId}`}
          className="rounded-[0.5rem] bg-bg-surface border border-brand-primary p-2.5 flex flex-col gap-2"
        >
          {reworkRoleOptions.length > 0 ? (
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-[0.75rem] text-text-secondary whitespace-nowrap shrink-0">
                指定返工角色：
              </span>
              <Select
                ariaLabel="选择返工目标角色"
                testId={`card-11-rework-role-${payload.stageId}`}
                value={selectedRoleId}
                onValueChange={setSelectedRoleId}
                options={reworkRoleOptions.map((r) => ({
                  value: r.id,
                  label: `${r.name}${r.accessMode === 'read-only' ? ' (只读)' : ''}`,
                }))}
                className="min-w-[10rem]"
              />
            </div>
          ) : null}
          {isFinalReadonlyGuard ? (
            <div
              data-testid={`card-11-readonly-warning-${payload.stageId}`}
              className="text-[0.76rem] text-status-danger bg-tint-danger border border-status-danger rounded-[0.38rem] px-2.5 py-1.5"
            >
              ⚠ 该角色为只读权限，无法修改代码。请切回可写角色（如「开发」），或确认仅需补充只读分析。
            </div>
          ) : null}
          <Textarea
            rows={2}
            value={reworkText}
            onChange={(e) => setReworkText(e.target.value)}
            placeholder="输入返工修改意见，提交后将自动收起并重新排入队首…"
          />
          <div className="flex items-center justify-end gap-2 flex-wrap">
            <Button
              size="sm"
              variant="ghost"
              onClick={() => {
                setReworkExpanded(false);
                setReworkText('');
              }}
            >
              取消
            </Button>
            {isFinalReadonlyGuard ? (
              <Button
                size="sm"
                variant="danger"
                data-testid={`card-11-rework-force-readonly-${payload.stageId}`}
                disabled={!reworkText.trim() || busyAction !== null}
                loading={busyAction === 'rework'}
                onClick={() => void handleSubmitRework(true)}
              >
                仍发给只读角色
              </Button>
            ) : null}
            <Button
              size="sm"
              variant="warning"
              data-testid={`card-11-rework-submit-${payload.stageId}`}
              icon={<Send className="w-3.5 h-3.5" />}
              disabled={!reworkText.trim() || busyAction !== null || isFinalReadonlyGuard}
              loading={busyAction === 'rework'}
              onClick={() => void handleSubmitRework(false)}
            >
              提交返工指令
            </Button>
          </div>
        </div>
      ) : null}
    </CardShell>
  );
}
