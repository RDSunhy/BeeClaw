import { useEffect, useMemo, useState } from 'react';
import type {
  ConfirmCardPayload,
  DeliveryLevel,
  PipelineNodeSpec,
  PipelineTemplateId,
  RoleDto,
  WorkspaceMode,
} from '@shared/domain';
import { DELIVERY_LEVEL_OPTIONS } from '@shared/delivery-policy';
import {
  buildConfirmQuickPresets,
  resolveActiveConfirmPresetKey,
  type ConfirmQuickPresetOption,
} from '@shared/pipeline-presets';
import { Button } from '@renderer/components/ui/Button';
import { RoleBadge } from '@renderer/components/ui/RoleBadge';
import { Select } from '@renderer/components/ui/Select';
import { CardShell } from './CardShell';
import { InlineActionInput } from './InlineActionInput';

export type PipelineOverrideMap = Record<
  string,
  {
    templateId: PipelineTemplateId;
    steps: PipelineNodeSpec[];
  }
>;

interface RouterConfirmCardProps {
  msgId: string;
  payload: ConfirmCardPayload;
  enabledRoles?: readonly RoleDto[];
  defaultWorkspaceMode?: WorkspaceMode;
  onConfirm: (
    customNote?: string,
    stepToggles?: Record<string, Record<string, boolean>>,
    workspaceModes?: Record<string, WorkspaceMode>,
    pipelineOverrides?: PipelineOverrideMap,
    deliveryLevels?: Record<string, DeliveryLevel>,
  ) => Promise<void>;
  onRevise: (customNote?: string) => Promise<void>;
  onModifyFocus: () => void;
}

type StepToggles = Record<string, Record<string, boolean>>;

interface DraftPipelineState {
  templateId: PipelineTemplateId;
  steps: PipelineNodeSpec[];
  overridden: boolean;
}

function buildInitialPipelines(
  payload: ConfirmCardPayload,
): Record<string, DraftPipelineState> {
  const initial: Record<string, DraftPipelineState> = {};
  for (const requirement of payload.plannedRequirements) {
    initial[requirement.draftKey] = {
      templateId: requirement.templateId,
      steps: requirement.steps,
      overridden: false,
    };
  }
  return initial;
}

function buildInitialToggles(payload: ConfirmCardPayload): StepToggles {
  const initial: StepToggles = {};
  for (const requirement of payload.plannedRequirements) {
    initial[requirement.draftKey] = Object.fromEntries(
      requirement.steps.map((step) => [step.nodeId, step.enabled]),
    );
  }
  return initial;
}

function buildInitialWorkspaceModes(
  payload: ConfirmCardPayload,
  defaultWorkspaceMode: WorkspaceMode,
): Record<string, WorkspaceMode> {
  const initial: Record<string, WorkspaceMode> = {};
  for (const requirement of payload.plannedRequirements) {
    initial[requirement.draftKey] = requirement.workspaceMode ?? defaultWorkspaceMode;
  }
  return initial;
}

function buildInitialDeliveryLevels(payload: ConfirmCardPayload): Record<string, DeliveryLevel> {
  const initial: Record<string, DeliveryLevel> = {};
  for (const requirement of payload.plannedRequirements) {
    initial[requirement.draftKey] = requirement.deliveryLevel ?? 'auto';
  }
  return initial;
}

/** CARD-02: executable Router plan with 1-click preset quick-switch bar, stage toggles, and revision path. */
export function RouterConfirmCard({
  msgId,
  payload,
  enabledRoles = [],
  defaultWorkspaceMode = 'direct',
  onConfirm,
  onRevise,
  onModifyFocus,
}: RouterConfirmCardProps) {
  const [customNote, setCustomNote] = useState(payload.customNote ?? '');
  const [submitting, setSubmitting] = useState(false);
  const [draftPipelines, setDraftPipelines] = useState<Record<string, DraftPipelineState>>(() =>
    buildInitialPipelines(payload),
  );
  const [stepToggles, setStepToggles] = useState<StepToggles>(() => buildInitialToggles(payload));
  const [workspaceModes, setWorkspaceModes] = useState<Record<string, WorkspaceMode>>(() =>
    buildInitialWorkspaceModes(payload, defaultWorkspaceMode),
  );
  const [deliveryLevels, setDeliveryLevels] = useState<Record<string, DeliveryLevel>>(() =>
    buildInitialDeliveryLevels(payload),
  );
  const isLocked = payload.status !== 'pending';

  useEffect(() => {
    setDraftPipelines(buildInitialPipelines(payload));
    setStepToggles(buildInitialToggles(payload));
    setWorkspaceModes(buildInitialWorkspaceModes(payload, defaultWorkspaceMode));
    setDeliveryLevels(buildInitialDeliveryLevels(payload));
  }, [payload, defaultWorkspaceMode]);

  const quickPresets = useMemo(
    () => buildConfirmQuickPresets(enabledRoles),
    [enabledRoles],
  );

  async function runAction(action: () => Promise<void>) {
    setSubmitting(true);
    try {
      await action();
    } finally {
      setSubmitting(false);
    }
  }

  function updateStep(draftKey: string, nodeId: string, enabled: boolean) {
    setStepToggles((current: StepToggles) => ({
      ...current,
      [draftKey]: { ...current[draftKey], [nodeId]: enabled },
    }));
  }

  function handleSelectPreset(draftKey: string, preset: ConfirmQuickPresetOption) {
    if (isLocked || !preset.available || !preset.pipeline) return;
    const nextSteps = preset.pipeline.nodes;
    const nextTemplateId = preset.pipeline.templateId;
    setDraftPipelines((prev) => ({
      ...prev,
      [draftKey]: {
        templateId: nextTemplateId,
        steps: nextSteps,
        overridden: true,
      },
    }));
    setStepToggles((prev) => ({
      ...prev,
      [draftKey]: Object.fromEntries(nextSteps.map((step) => [step.nodeId, step.enabled])),
    }));
  }

  async function handleConfirmClick() {
    const pipelineOverrides: PipelineOverrideMap = {};
    for (const requirement of payload.plannedRequirements) {
      const draft = draftPipelines[requirement.draftKey];
      if (!draft?.overridden) continue;
      pipelineOverrides[requirement.draftKey] = {
        templateId: draft.templateId,
        steps: draft.steps.map((step) => ({
          ...step,
          enabled: stepToggles[requirement.draftKey]?.[step.nodeId] ?? step.enabled,
        })),
      };
    }

    await onConfirm(
      customNote.trim() || undefined,
      stepToggles,
      workspaceModes,
      Object.keys(pipelineOverrides).length > 0 ? pipelineOverrides : undefined,
      deliveryLevels,
    );
  }

  const titleLabel =
    payload.confirmType === 'role_gap'
      ? '请确认 · 角色替代建议'
      : payload.confirmType === 'scope_split'
        ? '请确认 · 多需求拆分计划'
        : '请确认 · 任务与流程规划';

  return (
    <CardShell
      testId={`card-02-${msgId}`}
      tone="primary"
      resolved={isLocked}
      className="max-w-[38rem]"
      header={
        <>
          <span className="text-[0.82rem] font-bold text-brand-primary">{titleLabel}</span>
          {payload.status === 'confirmed' ? (
            <span className="text-[0.74rem] text-status-success font-semibold">已确认执行</span>
          ) : payload.status === 'revised' ? (
            <span className="text-[0.74rem] text-status-info font-semibold">已提交重新规划</span>
          ) : payload.status === 'stale' ? (
            <span className="text-[0.74rem] text-text-muted">已失效（有新消息）</span>
          ) : null}
        </>
      }
      footer={
        <>
          <Button size="sm" variant="ghost" disabled={isLocked || submitting} onClick={onModifyFocus}>
            修改原需求
          </Button>
          <Button
            size="sm"
            variant="secondary"
            disabled={isLocked || submitting || !customNote.trim()}
            loading={submitting}
            onClick={() => void runAction(() => onRevise(customNote.trim()))}
          >
            带意见重规划
          </Button>
          <Button
            size="sm"
            variant="primary"
            disabled={isLocked}
            loading={submitting}
            onClick={() => void runAction(handleConfirmClick)}
          >
            确认执行
          </Button>
        </>
      }
    >
      <div className="text-[0.88rem] font-medium text-text-primary">{payload.summary}</div>
      {payload.rationale ? (
        <div className="text-[0.78rem] text-text-muted whitespace-pre-wrap break-words [overflow-wrap:anywhere] min-w-0">
          {payload.rationale}
        </div>
      ) : null}

      {payload.plannedRequirements.map((requirement, reqIdx) => {
        const draft = draftPipelines[requirement.draftKey];
        const activeTemplateId = draft?.templateId ?? requirement.templateId;
        const activeSteps = draft?.steps ?? requirement.steps;
        const togglesForReq = stepToggles[requirement.draftKey] ?? {};
        const effectiveSteps = activeSteps.map((step) => ({
          ...step,
          enabled: togglesForReq[step.nodeId] ?? step.enabled,
        }));
        const enabledStepCount = effectiveSteps.filter((s) => s.enabled).length;
        const activePresetKey = resolveActiveConfirmPresetKey(
          activeTemplateId,
          effectiveSteps,
          enabledRoles,
        );

        const currentWsMode =
          workspaceModes[requirement.draftKey] ??
          requirement.workspaceMode ??
          defaultWorkspaceMode;
        const isWritablePlan = effectiveSteps.some(
          (step) => step.enabled && step.accessMode === 'write',
        );
        const earlierDirectClaim =
          isWritablePlan &&
          currentWsMode === 'direct' &&
          payload.plannedRequirements.slice(0, reqIdx).some((prev) => {
            const prevDraft = draftPipelines[prev.draftKey];
            const prevSteps = prevDraft?.steps ?? prev.steps;
            const prevWs = workspaceModes[prev.draftKey] ?? prev.workspaceMode ?? defaultWorkspaceMode;
            const prevWritable = prevSteps.some(
              (s) => (stepToggles[prev.draftKey]?.[s.nodeId] ?? s.enabled) && s.accessMode === 'write',
            );
            return prevWs === 'direct' && prevWritable;
          });
        const conflictHint = earlierDirectClaim
          ? '同批前序直改需求已选择主工作区，本需求若选直改将入队等待主工作区释放。'
          : requirement.workspaceConflictHint;

        return (
          <div
            key={requirement.draftKey}
            className="rounded-[0.5rem] bg-bg-inset border border-border-subtle p-2.5 flex flex-col gap-2"
          >
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <div className="text-[0.84rem] font-semibold text-text-primary min-w-0">
                {requirement.title}
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <span
                  data-testid={`card-02-template-${requirement.draftKey}`}
                  className="text-[0.72rem] text-text-muted whitespace-nowrap mono"
                >
                  {activeTemplateId}
                </span>
                {!requirement.targetRequirementId ? (
                  <>
                    <Select
                      value={deliveryLevels[requirement.draftKey] ?? requirement.deliveryLevel ?? 'auto'}
                      disabled={isLocked}
                      ariaLabel="交付级别"
                      testId={`card-02-delivery-${requirement.draftKey}`}
                      onValueChange={(val) =>
                        setDeliveryLevels((prev) => ({
                          ...prev,
                          [requirement.draftKey]: val as DeliveryLevel,
                        }))
                      }
                      options={[...DELIVERY_LEVEL_OPTIONS]}
                      className="min-w-[8.2rem]"
                    />
                    <Select
                      value={currentWsMode}
                      disabled={isLocked}
                      ariaLabel="工作区模式"
                      testId={`card-02-ws-${requirement.draftKey}`}
                      onValueChange={(val) =>
                        setWorkspaceModes((prev) => ({
                          ...prev,
                          [requirement.draftKey]: val as WorkspaceMode,
                        }))
                      }
                      options={[
                        { value: 'direct', label: '主工作区直改' },
                        { value: 'worktree', label: '独立 Worktree' },
                      ]}
                      className="min-w-[8.5rem]"
                    />
                  </>
                ) : null}
              </div>
            </div>
            {conflictHint ? (
              <div className="text-[0.74rem] text-status-warning bg-tint-warning border border-status-warning/40 rounded-[0.38rem] px-2 py-1">
                {conflictHint}
              </div>
            ) : null}
            <div className="text-[0.78rem] text-text-secondary whitespace-pre-wrap break-words [overflow-wrap:anywhere] min-w-0">
              {requirement.initialBrief}
            </div>

            {!requirement.targetRequirementId && enabledRoles.length > 0 ? (
              <div
                data-testid={`card-02-presets-${requirement.draftKey}`}
                role="group"
                aria-label="流水线档位快切"
                className="inline-flex items-center gap-1 p-0.5 rounded-[0.5rem] bg-bg-canvas border border-border-subtle flex-wrap w-fit"
              >
                {quickPresets.map((preset) => {
                  const selected = activePresetKey === preset.key;
                  const disabled = isLocked || !preset.available;
                  return (
                    <button
                      key={preset.key}
                      type="button"
                      data-testid={`card-02-preset-${requirement.draftKey}-${preset.key}`}
                      aria-pressed={selected}
                      disabled={disabled}
                      title={
                        preset.disabledReason ??
                        `切换为「${preset.icon} ${preset.label}」`
                      }
                      onClick={() => handleSelectPreset(requirement.draftKey, preset)}
                      className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-[0.4rem] text-[0.73rem] border transition-colors whitespace-nowrap shrink-0 ${
                        selected
                          ? 'bg-bg-surface text-brand-primary border-brand-primary/50 font-semibold shadow-artifact'
                          : 'bg-transparent text-text-secondary border-transparent hover:text-text-primary hover:bg-bg-hover'
                      } ${disabled ? 'opacity-45 cursor-not-allowed hover:bg-transparent hover:text-text-secondary' : 'cursor-pointer'}`}
                    >
                      <span aria-hidden="true">{preset.icon}</span>
                      <span>{preset.label}</span>
                    </button>
                  );
                })}
              </div>
            ) : null}

            <div className="flex flex-col gap-1">
              {activeSteps.map((step) => {
                const checked = stepToggles[requirement.draftKey]?.[step.nodeId] ?? step.enabled;
                const disableToggle =
                  isLocked || !step.skippable || (checked && enabledStepCount <= 1);
                return (
                  <label
                    key={step.nodeId}
                    className="flex items-start gap-2 text-[0.76rem] text-text-secondary"
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={disableToggle}
                      onChange={(event) =>
                        updateStep(requirement.draftKey, step.nodeId, event.target.checked)
                      }
                    />
                    <span className="flex items-center gap-1.5 flex-wrap min-w-0">
                      <RoleBadge roleName={step.roleName} />
                      <span>{step.accessMode === 'read-only' ? '只读' : '可写'}</span>
                      {step.stageGoal ? ` · ${step.stageGoal}` : ''}
                    </span>
                  </label>
                );
              })}
            </div>
            {requirement.acceptanceCriteria.length > 0 ? (
              <div className="text-[0.74rem] text-text-muted">
                验收标准：{requirement.acceptanceCriteria.join('；')}
              </div>
            ) : null}
          </div>
        );
      })}

      <InlineActionInput
        testId={`card-02-input-${msgId}`}
        value={customNote}
        disabled={isLocked || submitting}
        onChange={setCustomNote}
        onSubmit={() => {
          const note = customNote.trim();
          if (note) void runAction(() => onRevise(note));
        }}
        placeholder="补充范围、阶段意见或执行约束…"
      />
    </CardShell>
  );
}
