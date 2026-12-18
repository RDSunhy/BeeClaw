import { useState } from 'react';
import { HelpCircle, Star } from 'lucide-react';
import type { RequirementCardDto } from '@shared/domain';
import { MarkdownView } from '@renderer/components/common/MarkdownView';
import { Button } from '@renderer/components/ui/Button';
import { RoleBadge } from '@renderer/components/ui/RoleBadge';
import { CardShell } from './CardShell';
import { InlineActionInput } from './InlineActionInput';

interface WorkerDecisionCardProps {
  requirement: RequirementCardDto;
  compact?: boolean;
  onSubmit: (answer: string, remember: boolean) => Promise<void>;
  onOpenMore?: () => void;
  onOpenDrawer?: () => void;
}

/** CARD-05: Worker ask_decision card (compact task panel + full drawer mode with D61 custom input). */
export function WorkerDecisionCard({
  requirement,
  compact = false,
  onSubmit,
  onOpenMore,
  onOpenDrawer,
}: WorkerDecisionCardProps) {
  const decision = requirement.pendingDecision;
  const [selectedOption, setSelectedOption] = useState<string>(
    decision?.options.find((o) => o.recommended)?.label ?? decision?.options[0]?.label ?? '',
  );
  const [useCustom, setUseCustom] = useState(false);
  const [customText, setCustomText] = useState('');
  const [remember, setRemember] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  if (!decision) return null;

  if (compact) {
    return (
      <div
        data-testid={`card-05-compact-${requirement.id}`}
        className="flex flex-col gap-1.5 pt-1"
      >
        <div className="text-[0.8rem] text-text-primary font-medium">{decision.question}</div>
        <div className="flex flex-wrap items-center gap-1.5">
          {decision.options.slice(0, 2).map((opt) => (
            <Button
              key={opt.label}
              size="sm"
              variant={opt.recommended ? 'primary' : 'secondary'}
              disabled={submitting}
              onClick={(e) => {
                e.stopPropagation();
                setSubmitting(true);
                void onSubmit(opt.label, false).finally(() => setSubmitting(false));
              }}
            >
              {opt.label}
            </Button>
          ))}
          {onOpenMore ? (
            <Button
              size="sm"
              variant="ghost"
              onClick={(e) => {
                e.stopPropagation();
                onOpenMore();
              }}
            >
              更多…
            </Button>
          ) : null}
        </div>
      </div>
    );
  }

  async function handleFullSubmit() {
    const answer = useCustom ? customText.trim() : selectedOption.trim();
    if (!answer) return;
    setSubmitting(true);
    try {
      await onSubmit(answer, remember);
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <CardShell
      testId={`card-05-full-${requirement.id}`}
      tone="warning"
      onHeaderClick={onOpenDrawer}
      header={
        <div className="flex items-center gap-2 flex-wrap min-w-0 flex-1">
          <HelpCircle className="w-4 h-4 text-status-warning shrink-0" />
          <span className="mono font-bold text-[0.84rem] text-brand-primary whitespace-nowrap shrink-0">
            #{requirement.id}
          </span>
          <span className="text-[0.84rem] font-semibold text-text-primary truncate min-w-0">
            {requirement.title}
          </span>
          <RoleBadge roleName={requirement.roleName} assignee={requirement.assignee} tone="warning" />
          <span className="text-[0.82rem] font-semibold text-status-warning whitespace-nowrap shrink-0">
            需要你决定
          </span>
        </div>
      }
      footer={
        <Button
          size="sm"
          variant="primary"
          loading={submitting}
          disabled={useCustom ? !customText.trim() : !selectedOption}
          onClick={() => void handleFullSubmit()}
        >
          提交选择
        </Button>
      }
    >
      <div className="text-[0.9rem] font-semibold text-text-primary">{decision.question}</div>
      {decision.context ? (
        <div className="max-h-[6.5rem] overflow-y-auto pr-0.5">
          <MarkdownView content={decision.context} compact className="text-text-secondary" />
        </div>
      ) : null}

      <div className="flex flex-col gap-1.5">
        {decision.options.map((opt) => (
          <label
            key={opt.label}
            className={`flex items-start gap-2 rounded-[0.42rem] border px-2.5 py-2 cursor-pointer text-[0.82rem] ${
              !useCustom && selectedOption === opt.label
                ? 'bg-tint-primary border-brand-primary'
                : 'bg-bg-inset border-border-subtle hover:border-border-strong'
            }`}
          >
            <input
              type="radio"
              name={`dec-${decision.interactionId}`}
              checked={!useCustom && selectedOption === opt.label}
              onChange={() => {
                setUseCustom(false);
                setSelectedOption(opt.label);
              }}
              className="mt-1"
            />
            <div className="flex-1 min-w-0">
              <div className="font-semibold text-text-primary flex items-center gap-1.5">
                <span>{opt.label}</span>
                {opt.recommended ? (
                  <span className="inline-flex items-center gap-0.5 text-[0.72rem] text-brand-amber">
                    <Star className="w-3 h-3 fill-current" /> 推荐
                  </span>
                ) : null}
              </div>
              {opt.description ? (
                <div className="text-[0.76rem] text-text-secondary">{opt.description}</div>
              ) : null}
            </div>
          </label>
        ))}

        <div
          className={`flex items-center gap-2 rounded-[0.42rem] border px-2.5 py-2 ${
            useCustom ? 'bg-tint-primary border-brand-primary' : 'bg-bg-inset border-border-subtle'
          }`}
        >
          <input
            type="radio"
            name={`dec-${decision.interactionId}`}
            checked={useCustom}
            onChange={() => setUseCustom(true)}
          />
          <span className="text-[0.82rem] font-medium shrink-0">其他：</span>
          <InlineActionInput
            testId={`card-05-custom-input-${requirement.id}`}
            value={customText}
            onChange={(val) => {
              setUseCustom(true);
              setCustomText(val);
            }}
            onSubmit={() => void handleFullSubmit()}
            placeholder="输入你的自定义答案…"
          />
        </div>
      </div>

      <label className="inline-flex items-center gap-2 text-[0.8rem] text-text-secondary cursor-pointer">
        <input
          type="checkbox"
          checked={remember}
          onChange={(e) => setRemember(e.target.checked)}
        />
        <span>记住这个选择（写入当前项目决策记忆）</span>
      </label>
    </CardShell>
  );
}
