import { useState } from 'react';
import type { MemoryCardPayload } from '@shared/domain';
import { Button } from '@renderer/components/ui/Button';
import { CardShell } from './CardShell';
import { InlineActionInput } from './InlineActionInput';

interface MemorySuggestCardProps {
  msgId: string;
  payload: MemoryCardPayload;
  onAccept: (editedContent: string) => Promise<void>;
  onReject: () => Promise<void>;
}

/** CARD-03: Decision memory suggestion card with D61 inline rule editor. */
export function MemorySuggestCard({
  msgId,
  payload,
  onAccept,
  onReject,
}: MemorySuggestCardProps) {
  const [ruleText, setRuleText] = useState(payload.editedContent ?? payload.ruleText);
  const [submitting, setSubmitting] = useState(false);
  const isLocked = payload.status !== 'pending';

  async function handleAccept() {
    if (!ruleText.trim()) return;
    setSubmitting(true);
    try {
      await onAccept(ruleText.trim());
    } finally {
      setSubmitting(false);
    }
  }

  async function handleReject() {
    setSubmitting(true);
    try {
      await onReject();
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <CardShell
      testId={`card-03-${msgId}`}
      tone="neutral"
      resolved={isLocked}
      className="max-w-[36rem]"
      header={
        <>
          <span className="text-[0.8rem] font-bold text-text-primary">
            写入项目决策记忆 ·{' '}
            <span
              className={
                payload.memoryType === 'must_do' ? 'text-status-success' : 'text-status-danger'
              }
            >
              {payload.memoryType === 'must_do' ? '定了的事' : '不做的事'}
            </span>
          </span>
          {payload.status === 'accepted' ? (
            <span className="text-[0.74rem] text-status-success font-semibold">已记住</span>
          ) : payload.status === 'rejected' ? (
            <span className="text-[0.74rem] text-text-muted">仅本轮生效</span>
          ) : null}
        </>
      }
      footer={
        <>
          <Button
            size="sm"
            variant="ghost"
            disabled={isLocked}
            loading={submitting}
            onClick={() => void handleReject()}
          >
            不用记住
          </Button>
          <Button
            size="sm"
            variant="primary"
            disabled={isLocked || !ruleText.trim()}
            loading={submitting}
            onClick={() => void handleAccept()}
          >
            记住
          </Button>
        </>
      }
    >
      <InlineActionInput
        testId={`card-03-input-${msgId}`}
        value={ruleText}
        disabled={isLocked || submitting}
        onChange={setRuleText}
        onSubmit={() => void handleAccept()}
        placeholder="微调记忆规则文案…"
      />
    </CardShell>
  );
}
