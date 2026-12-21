import { useEffect, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, Loader2, Wrench } from 'lucide-react';
import type { RouterThoughtPayload } from '@shared/domain';

interface RouterThoughtBlockProps {
  thought: RouterThoughtPayload | null;
}

/** CARD-10: Collapsible Router reasoning & scheduling tool call block (D59). Hidden when empty. */
export function RouterThoughtBlock({ thought }: RouterThoughtBlockProps) {
  const [expanded, setExpanded] = useState(false);
  const thoughtStatus = thought?.status;
  const backendDurationMs = thought?.durationMs ?? 0;
  const [liveElapsedMs, setLiveElapsedMs] = useState(() => backendDurationMs);
  const anchorTimeRef = useRef<number | null>(null);

  useEffect(() => {
    if (thoughtStatus !== 'thinking') {
      anchorTimeRef.current = null;
      return;
    }

    const baseAnchor = Date.now() - Math.max(0, backendDurationMs);
    if (anchorTimeRef.current === null || baseAnchor < anchorTimeRef.current) {
      anchorTimeRef.current = baseAnchor;
    }

    const syncElapsed = () => {
      if (anchorTimeRef.current === null) return;
      setLiveElapsedMs(Math.max(0, Date.now() - anchorTimeRef.current));
    };

    const immediate = window.setTimeout(syncElapsed, 0);
    const timer = window.setInterval(syncElapsed, 1000);
    return () => {
      window.clearTimeout(immediate);
      window.clearInterval(timer);
    };
  }, [thoughtStatus, backendDurationMs]);

  if (!thought) return null;
  const hasReasoning = thought.reasoningText.trim().length > 0;
  const hasTools = thought.toolCalls.length > 0;
  if (!hasReasoning && !hasTools && thought.status !== 'thinking') {
    return null;
  }

  const elapsedSeconds = Math.floor(Math.max(thought.durationMs, liveElapsedMs) / 1000);
  const completedSeconds = (thought.durationMs / 1000).toFixed(1);
  const headerText =
    thought.status === 'thinking'
      ? `Router 思考中（已耗时 ${elapsedSeconds}s）`
      : `已思考 ${completedSeconds}s · 调度 ${thought.toolCalls.length} 个工具`;

  return (
    <div
      data-testid="card-10-thought"
      className="text-[0.78rem]"
    >
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="inline-flex items-center gap-1.5 px-2 py-1 rounded-[0.45rem] text-left text-text-muted hover:text-text-primary hover:bg-bg-hover/70 cursor-pointer transition-colors"
      >
        {thought.status === 'thinking' ? (
          <Loader2 className="w-3.5 h-3.5 animate-spin text-brand-primary" />
        ) : expanded ? (
          <ChevronDown className="w-3.5 h-3.5" />
        ) : (
          <ChevronRight className="w-3.5 h-3.5" />
        )}
        <span className="font-medium">{headerText}</span>
      </button>

      {expanded ? (
        <div className="ml-2 mt-1 pl-3 border-l-2 border-border-strong py-1 flex flex-col gap-1.5 text-text-secondary">
          {hasReasoning ? (
            <div className="whitespace-pre-wrap break-words [overflow-wrap:anywhere] min-w-0 leading-relaxed">
              {thought.reasoningText}
            </div>
          ) : null}
          {hasTools ? (
            <div className="flex flex-col gap-1">
              {thought.toolCalls.map((tc, idx) => (
                <div
                  key={`${tc.tool}-${idx}`}
                  className="flex items-center gap-1.5 mono text-[0.74rem] text-text-primary"
                >
                  <Wrench className="w-3 h-3 text-brand-primary shrink-0" />
                  <span className="font-semibold">{tc.tool}</span>
                  <span className="text-text-muted truncate">{tc.summary}</span>
                </div>
              ))}
            </div>
          ) : null}
          {!hasReasoning && !hasTools ? (
            <div className="text-text-muted text-[0.74rem]">
              {thought.status === 'thinking'
                ? '正在分析需求与规划调度步骤…'
                : '（当前模型未返回可展示的思考摘要）'}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
