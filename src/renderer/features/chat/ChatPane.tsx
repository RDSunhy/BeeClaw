import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { ArrowDown } from 'lucide-react';
import type {
  BlockedAlertCardPayload,
  ErrorCardPayload,
  GuardrailBlockCardMessagePayload,
  MemoryCardPayload,
  RequirementCardDto,
  StageDeliveryCardPayload,
  StageHandoffCardPayload,
  WorkerDecisionCardMessagePayload,
} from '@shared/domain';
import { BlockedAlertCard } from '@renderer/components/cards/BlockedAlertCard';
import { CardShell } from '@renderer/components/cards/CardShell';
import { GuardrailBlockCard } from '@renderer/components/cards/GuardrailBlockCard';
import { MemorySuggestCard } from '@renderer/components/cards/MemorySuggestCard';
import { RequirementChipsCard } from '@renderer/components/cards/RequirementChipsCard';
import { RouterConfirmCard } from '@renderer/components/cards/RouterConfirmCard';
import { RouterErrorBanner } from '@renderer/components/cards/RouterErrorBanner';
import { RouterThoughtBlock } from '@renderer/components/cards/RouterThoughtBlock';
import { StageDeliveryCard } from '@renderer/components/cards/StageDeliveryCard';
import { StageHandoffCard } from '@renderer/components/cards/StageHandoffCard';
import { WorkerDecisionCard } from '@renderer/components/cards/WorkerDecisionCard';
import { AttachmentBar } from '@renderer/components/common/AttachmentBar';
import { ErrorBoundary } from '@renderer/components/common/ErrorBoundary';
import { MarkdownView } from '@renderer/components/common/MarkdownView';
import { Button } from '@renderer/components/ui/Button';
import { RoleBadge } from '@renderer/components/ui/RoleBadge';
import { useChatStore } from '@renderer/stores/use-chat-store';
import { useDrawerStore } from '@renderer/stores/use-drawer-store';
import { useOverlayStore } from '@renderer/stores/use-overlay-store';
import { useSettingsStore } from '@renderer/stores/use-settings-store';
import { useTaskStore } from '@renderer/stores/use-task-store';
import { useWorkspaceStore } from '@renderer/stores/use-workspace-store';
import { normalizeConfirmCardPayload } from '@renderer/utils/ux-helpers';
import { Composer } from './Composer';
import { OnboardingChecklist } from './OnboardingChecklist';

interface ChatPaneProps {
  composerInputRef: RefObject<HTMLTextAreaElement | null>;
}

const STARTER_PROMPTS: Array<{ title: string; summary: string; prompt: string }> = [
  {
    title: '代码调研',
    summary: '快速摸清目录结构与核心入口',
    prompt: '梳理当前项目的核心目录结构与主要入口模块，输出一份简明说明',
  },
  {
    title: '问题排查',
    summary: '定位根因修复并补最小回归测试',
    prompt: '排查并修复一个具体问题，补充最小回归测试并说明改动原因',
  },
  {
    title: '功能开发',
    summary: '先确认范围与阶段再编码交付',
    prompt: '规划并实现一个新功能：先确认需求范围与阶段，再按方案编码交付',
  },
  {
    title: '提交审查',
    summary: '只读核验最近提交的质量与风险',
    prompt: '对当前分支最近一次提交做只读代码审查，列出潜在风险与优化建议',
  },
];

const ONBOARDING_DISMISSED_KEY = 'beeclaw.onboarding.dismissed';

export function ChatPane({ composerInputRef }: ChatPaneProps) {
  const activeProject = useWorkspaceStore((s) => s.activeProject);
  const engineHealth = useWorkspaceStore((s) => s.engineHealth);
  const settings = useSettingsStore((s) => s.settings);
  const roles = useSettingsStore((s) => s.roles);
  const openSettings = useSettingsStore((s) => s.openSettings);
  const openDocumentViewerModal = useOverlayStore((s) => s.openDocumentViewerModal);
  const openDiffViewerModal = useOverlayStore((s) => s.openDiffViewerModal);
  const openCommitModal = useOverlayStore((s) => s.openCommitModal);
  const pushToast = useOverlayStore((s) => s.pushToast);

  const sessions = useChatStore((s) => s.sessions);
  const activeSessionId = useChatStore((s) => s.activeSessionId);
  const messagesBySession = useChatStore((s) => s.messagesBySession);
  const messagesMetaBySession = useChatStore((s) => s.messagesMetaBySession);
  const highlightedMessageId = useChatStore((s) => s.highlightedMessageId);
  const clearHighlightedMessage = useChatStore((s) => s.clearHighlightedMessage);
  const loadOlderMessages = useChatStore((s) => s.loadOlderMessages);
  const resolveConfirmCard = useChatStore((s) => s.resolveConfirmCard);
  const resolveMemoryCard = useChatStore((s) => s.resolveMemoryCard);
  const retryChat = useChatStore((s) => s.retryChat);
  const updateLocalDraft = useChatStore((s) => s.updateLocalDraft);
  const openDrawer = useDrawerStore((s) => s.openDrawer);
  const requirementsBySession = useTaskStore((s) => s.requirementsBySession);
  const projectRequirements = useTaskStore((s) => s.projectRequirements);
  const liveActivityByReqId = useTaskStore((s) => s.liveActivityByReqId);
  const liveActivityByStageId = useTaskStore((s) => s.liveActivityByStageId);
  const upsertRequirement = useTaskStore((s) => s.upsertRequirement);
  const approveStage = useTaskStore((s) => s.approveStage);
  const archiveFinal = useTaskStore((s) => s.archiveFinal);
  const retryRequirement = useTaskStore((s) => s.retryRequirement);
  const stopRequirement = useTaskStore((s) => s.stopRequirement);
  const submitDecision = useTaskStore((s) => s.submitDecision);
  const resolveGuardrail = useTaskStore((s) => s.resolveGuardrail);

  const liveRequirementsById = useMemo(() => {
    const map = new Map<number, RequirementCardDto>();
    for (const req of projectRequirements) {
      map.set(req.id, req);
    }
    if (activeSessionId) {
      for (const req of requirementsBySession[activeSessionId] ?? []) {
        map.set(req.id, req);
      }
    }
    return map;
  }, [projectRequirements, requirementsBySession, activeSessionId]);

  const streamRef = useRef<HTMLDivElement | null>(null);
  const pinnedToBottomRef = useRef(true);
  const prevMsgCountRef = useRef(0);
  const prependingAnchorRef = useRef<{ prevScrollHeight: number; prevScrollTop: number } | null>(
    null,
  );

  const [pinnedToBottom, setPinnedToBottom] = useState(true);
  const [unseenCount, setUnseenCount] = useState(0);
  const [onboardingDismissed, setOnboardingDismissed] = useState(() => {
    try {
      return typeof localStorage !== 'undefined'
        ? localStorage.getItem(ONBOARDING_DISMISSED_KEY) === '1'
        : false;
    } catch {
      return false;
    }
  });

  const activeSession = sessions.find((s) => s.id === activeSessionId) ?? null;
  const enabledProjectRoles = useMemo(() => {
    if (!activeProject) return [];
    const allowed = new Set(activeProject.enabledRoleIds);
    return roles
      .filter((r) => r.enabled && allowed.has(r.id))
      .sort((a, b) => a.sortOrder - b.sortOrder);
  }, [activeProject, roles]);
  const messages = activeSessionId ? (messagesBySession[activeSessionId] ?? []) : [];
  const pageMeta = activeSessionId ? messagesMetaBySession[activeSessionId] : undefined;

  // Reset scroll pin on session switch
  useEffect(() => {
    pinnedToBottomRef.current = true;
    setPinnedToBottom(true);
    setUnseenCount(0);
    prevMsgCountRef.current = 0;
  }, [activeSessionId]);

  // Preserve scroll position when prepending older page messages; otherwise scroll to bottom only if pinned
  useLayoutEffect(() => {
    const el = streamRef.current;
    if (!el) return;

    if (prependingAnchorRef.current) {
      const { prevScrollHeight, prevScrollTop } = prependingAnchorRef.current;
      prependingAnchorRef.current = null;
      const delta = el.scrollHeight - prevScrollHeight;
      el.scrollTop = prevScrollTop + delta;
      prevMsgCountRef.current = messages.length;
      return;
    }

    const addedCount = messages.length - prevMsgCountRef.current;
    prevMsgCountRef.current = messages.length;

    if (highlightedMessageId) {
      return;
    }

    if (pinnedToBottomRef.current) {
      el.scrollTop = el.scrollHeight;
      setUnseenCount(0);
    } else if (addedCount > 0) {
      setUnseenCount((c) => c + addedCount);
    }
  }, [messages.length, highlightedMessageId]);

  // Scroll highlighted search/source message into view and fade highlight after 2.5s
  useEffect(() => {
    if (!highlightedMessageId || !streamRef.current) return;
    const target = streamRef.current.querySelector<HTMLElement>(
      `[data-message-id="${highlightedMessageId}"]`,
    );
    if (target) {
      pinnedToBottomRef.current = false;
      setPinnedToBottom(false);
      target.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
    const timer = setTimeout(() => {
      clearHighlightedMessage();
    }, 2500);
    return () => clearTimeout(timer);
  }, [highlightedMessageId, messages.length, clearHighlightedMessage]);

  function handleStreamScroll() {
    const el = streamRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
    pinnedToBottomRef.current = nearBottom;
    setPinnedToBottom(nearBottom);
    if (nearBottom) {
      setUnseenCount(0);
    }
  }

  function handleScrollToBottom() {
    const el = streamRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    pinnedToBottomRef.current = true;
    setPinnedToBottom(true);
    setUnseenCount(0);
  }

  async function handleLoadOlder() {
    if (!activeProject || !activeSessionId || !streamRef.current) return;
    prependingAnchorRef.current = {
      prevScrollHeight: streamRef.current.scrollHeight,
      prevScrollTop: streamRef.current.scrollTop,
    };
    await loadOlderMessages(activeProject.id, activeSessionId);
  }

  function handleDismissOnboarding() {
    setOnboardingDismissed(true);
    try {
      localStorage.setItem(ONBOARDING_DISMISSED_KEY, '1');
    } catch {
      // Ignore storage error
    }
  }

  const routerTitle = settings.routerNickname.trim()
    ? `Router · ${settings.routerNickname.trim()}`
    : 'Router';

  const canShowExamples =
    Boolean(activeProject && engineHealth?.routerReady && activeSession) &&
    messages.length === 0;
  const remainingOlderCount = pageMeta
    ? Math.max(0, pageMeta.totalCount - messages.length)
    : 0;

  return (
    <main
      data-testid="chat-pane"
      className="flex-1 min-w-[26rem] flex flex-col bg-bg-canvas min-h-0 relative"
    >
      <div
        ref={streamRef}
        data-testid="chat-stream"
        onScroll={handleStreamScroll}
        className="flex-1 overflow-y-auto px-5 py-6 relative"
      >
        <div className="w-full max-w-[48rem] min-w-0 mx-auto flex flex-col gap-4 min-h-full">
        {pageMeta?.hasMore ? (
          <div className="flex justify-center">
            <Button
              size="sm"
              variant="ghost"
              data-testid="chat-load-older"
              loading={pageMeta.loadingOlder}
              onClick={() => void handleLoadOlder()}
            >
              加载更早消息（剩余 {remainingOlderCount} 条）
            </Button>
          </div>
        ) : null}

        {!onboardingDismissed && messages.length === 0 ? (
          <OnboardingChecklist onDismiss={handleDismissOnboarding} />
        ) : null}

        {canShowExamples && activeProject ? (
          <div className="m-auto w-full max-w-[40rem] flex flex-col items-center gap-6 px-4 py-8">
            <div className="flex flex-col items-center text-center gap-2">
              <h1 className="m-0 text-[1.45rem] font-semibold tracking-tight text-text-primary">
                今天想推进什么需求？
              </h1>
              <div className="text-[0.8rem] text-text-muted flex items-center justify-center gap-2 flex-wrap">
                <span>
                  {activeProject.name}
                  {activeProject.baseBranch ? ` (${activeProject.baseBranch})` : ''}
                </span>
                <span>·</span>
                <span>
                  已启用{' '}
                  {
                    roles.filter(
                      (r) => r.enabled && activeProject.enabledRoleIds.includes(r.id),
                    ).length
                  }{' '}
                  个协作角色
                </span>
                <span>·</span>
                <span>
                  {activeProject.defaultWorkspaceMode === 'worktree'
                    ? '独立 Worktree 模式'
                    : '主工作区直改模式'}
                </span>
              </div>
            </div>

            <div className="w-full grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              {STARTER_PROMPTS.map((item) => (
                <button
                  key={item.title}
                  type="button"
                  onClick={() => {
                    if (activeProject && activeSessionId) {
                      updateLocalDraft(activeProject.id, activeSessionId, {
                        textContent: item.prompt,
                      });
                      composerInputRef.current?.focus();
                    }
                  }}
                  className="px-4 py-3 rounded-[0.875rem] bg-bg-elevated border border-border-subtle hover:border-border-strong hover:bg-bg-surface text-left flex flex-col gap-1 transition-colors cursor-pointer"
                >
                  <span className="text-[0.84rem] font-semibold text-text-primary">
                    {item.title}
                  </span>
                  <span className="text-[0.76rem] text-text-muted leading-snug">
                    {item.summary}
                  </span>
                </button>
              ))}
            </div>
          </div>
        ) : null}

        {messages.map((msg) => {
          const isHighlighted = highlightedMessageId === msg.id;
          const highlightClass = isHighlighted ? 'ring-2 ring-brand-primary' : '';

          if (msg.kind === 'user') {
            return (
              <div key={msg.id} data-message-id={msg.id} className="flex justify-end min-w-0">
                <div
                  className={`min-w-0 max-w-[min(36rem,100%)] overflow-hidden px-4 py-2.5 rounded-[1.125rem] bg-bg-inset border border-border-subtle text-text-primary flex flex-col gap-1.5 ${highlightClass}`}
                >
                  {msg.attachments ? (
                    <AttachmentBar
                      readonly
                      images={msg.attachments.images}
                      files={msg.attachments.files}
                      pastes={msg.attachments.pastes}
                    />
                  ) : null}
                  <div className="whitespace-pre-wrap break-words [overflow-wrap:anywhere] min-w-0 text-[0.88rem] leading-relaxed">
                    {msg.contentText}
                  </div>
                </div>
              </div>
            );
          }

          if (msg.kind === 'system_notice') {
            return (
              <div
                key={msg.id}
                data-message-id={msg.id}
                data-testid="chat-system-notice"
                className={`mx-auto max-w-full px-3 py-1 rounded-full bg-bg-inset border border-border-subtle text-[0.75rem] text-text-muted break-words [overflow-wrap:anywhere] ${highlightClass}`}
              >
                {msg.contentText}
              </div>
            );
          }

          if (msg.kind === 'confirm' && msg.cardPayload && activeProject && activeSessionId) {
            const payload = normalizeConfirmCardPayload(msg.cardPayload);
            if (!payload) {
              return (
                <div
                  key={msg.id}
                  data-message-id={msg.id}
                  className={`px-3.5 py-2.5 rounded-[0.55rem] bg-bg-elevated border border-border-subtle text-[0.8rem] text-text-secondary ${highlightClass}`}
                >
                  {msg.contentText || '（该确认卡片数据结构已过期或损坏，无法展开操作）'}
                </div>
              );
            }
            return (
              <div key={msg.id} data-message-id={msg.id} className={highlightClass}>
                <ErrorBoundary compact sectionName="确认计划卡片">
                  <RouterConfirmCard
                    msgId={msg.id}
                    payload={payload}
                    enabledRoles={enabledProjectRoles}
                    defaultWorkspaceMode={activeProject.defaultWorkspaceMode}
                    onConfirm={async (
                      customNote,
                      stepToggles,
                      workspaceModes,
                      pipelineOverrides,
                      deliveryLevels,
                    ) => {
                      await resolveConfirmCard({
                        projectId: activeProject.id,
                        sessionId: activeSessionId,
                        msgId: msg.id,
                        cardVersion: payload.cardVersion,
                        action: 'confirm',
                        customNote,
                        stepToggles,
                        workspaceModes,
                        deliveryLevels,
                        pipelineOverrides,
                      });
                    }}
                    onRevise={async (customNote) => {
                      await resolveConfirmCard({
                        projectId: activeProject.id,
                        sessionId: activeSessionId,
                        msgId: msg.id,
                        cardVersion: payload.cardVersion,
                        action: 'revise',
                        customNote,
                      });
                    }}
                    onModifyFocus={() => composerInputRef.current?.focus()}
                  />
                </ErrorBoundary>
              </div>
            );
          }

          if (msg.kind === 'memory' && msg.cardPayload && activeProject && activeSessionId) {
            const payload = msg.cardPayload as unknown as MemoryCardPayload;
            return (
              <div key={msg.id} data-message-id={msg.id} className={highlightClass}>
                <ErrorBoundary compact sectionName="决策记忆卡片">
                  <MemorySuggestCard
                    msgId={msg.id}
                    payload={payload}
                    onAccept={async (editedContent) => {
                      await resolveMemoryCard({
                        projectId: activeProject.id,
                        sessionId: activeSessionId,
                        msgId: msg.id,
                        cardVersion: payload.cardVersion,
                        action: 'accept',
                        editedContent,
                      });
                    }}
                    onReject={async () => {
                      await resolveMemoryCard({
                        projectId: activeProject.id,
                        sessionId: activeSessionId,
                        msgId: msg.id,
                        cardVersion: payload.cardVersion,
                        action: 'reject',
                      });
                    }}
                  />
                </ErrorBoundary>
              </div>
            );
          }

          if (msg.kind === 'error' && msg.cardPayload && activeProject && activeSessionId) {
            const payload = msg.cardPayload as unknown as ErrorCardPayload;
            return (
              <div key={msg.id} data-message-id={msg.id} className={highlightClass}>
                <ErrorBoundary compact sectionName="错误提示卡片">
                  <RouterErrorBanner
                    payload={payload}
                    onRetry={() => void retryChat(activeProject.id, activeSessionId, msg.id)}
                    onGoSettings={() => openSettings(payload.settingsTarget ?? 'router')}
                  />
                </ErrorBoundary>
              </div>
            );
          }

          if (msg.kind === 'stage_handoff' && msg.cardPayload && activeProject && activeSessionId) {
            const payload = msg.cardPayload as unknown as StageHandoffCardPayload;
            const liveReq = liveRequirementsById.get(payload.requirementId);
            return (
              <div key={msg.id} data-message-id={msg.id} className={highlightClass}>
                <ErrorBoundary compact sectionName="阶段交接卡片">
                  <StageHandoffCard
                    payload={payload}
                    liveRequirement={liveReq}
                    liveActivity={
                      liveActivityByStageId[payload.stageId] ??
                      (liveReq?.currentStageId === payload.stageId
                        ? liveActivityByReqId[payload.requirementId]
                        : null)
                    }
                    stageStartedAt={
                      liveReq?.currentStageId === payload.stageId ? liveReq.stageStartedAt : null
                    }
                    createdAt={msg.createdAt}
                    onOpenUpstreamDoc={(doc) =>
                      openDocumentViewerModal({
                        projectId: activeProject.id,
                        sessionId: activeSessionId,
                        reqId: payload.requirementId,
                        stageId: doc.stageId,
                        source: 'deliverable',
                        title: doc.title,
                        format: doc.format,
                      })
                    }
                    onOpenHandoffDoc={() =>
                      openDocumentViewerModal({
                        projectId: activeProject.id,
                        sessionId: activeSessionId,
                        reqId: payload.requirementId,
                        stageId: payload.stageId,
                        source: 'handoff',
                        title: `交接说明 · ${payload.toRoleName}`,
                        format: 'md',
                      })
                    }
                    onOpenDrawer={() =>
                      void openDrawer(activeProject.id, activeSessionId, payload.requirementId, {
                        initialStageId: payload.stageId,
                      })
                    }
                  />
                </ErrorBoundary>
              </div>
            );
          }

          if (msg.kind === 'stage_delivery' && msg.cardPayload && activeProject && activeSessionId) {
            const payload = msg.cardPayload as unknown as StageDeliveryCardPayload;
            const liveReq = liveRequirementsById.get(payload.requirementId);
            const reworkRoleOptions = roles.filter(
              (r) =>
                r.enabled &&
                (activeProject.enabledRoleIds.includes(r.id) || r.id === payload.roleId),
            );
            const defaultReworkRoleId =
              payload.reviewKind === 'final' && payload.roleId === 'role-review'
                ? reworkRoleOptions.find((r) => r.accessMode === 'write')?.id ?? payload.roleId
                : payload.roleId;

            return (
              <div key={msg.id} data-message-id={msg.id} className={highlightClass}>
                <ErrorBoundary compact sectionName="阶段交付卡片">
                  <StageDeliveryCard
                    payload={payload}
                    liveRequirement={liveReq}
                    reworkRoleOptions={reworkRoleOptions}
                    defaultReworkRoleId={defaultReworkRoleId}
                    onOpenDocument={() =>
                      openDocumentViewerModal({
                        projectId: activeProject.id,
                        sessionId: activeSessionId,
                        reqId: payload.requirementId,
                        stageId: payload.stageId,
                        source: 'deliverable',
                        title: payload.documentTitle,
                        format: payload.documentFormat,
                      })
                    }
                    onExportDocument={async () => {
                      const res = await window.beeclaw.exportDocument({
                        projectId: activeProject.id,
                        sessionId: activeSessionId,
                        reqId: payload.requirementId,
                        stageId: payload.stageId,
                        source: 'deliverable',
                        exportFormat: payload.documentFormat,
                      });
                      if (!res.ok) {
                        pushToast('danger', res.error.message);
                        return;
                      }
                      if (res.data.savedPath) {
                        pushToast('success', `已导出文档：${res.data.savedPath}`);
                      }
                    }}
                    onOpenDiff={() =>
                      openDiffViewerModal({
                        projectId: activeProject.id,
                        sessionId: activeSessionId,
                        reqId: payload.requirementId,
                      })
                    }
                    onOpenDrawer={() =>
                      void openDrawer(activeProject.id, activeSessionId, payload.requirementId, {
                        initialStageId: payload.stageId,
                      })
                    }
                    onApproveStage={async () => {
                      await approveStage(activeProject.id, activeSessionId, payload.requirementId);
                    }}
                    onRework={async (message, targetRoleId, forceReadonly) => {
                      const res = await window.beeclaw.sendDirect({
                        projectId: activeProject.id,
                        sessionId: activeSessionId,
                        reqId: payload.requirementId,
                        actionType: 'rework',
                        message,
                        targetRoleId,
                        forceReadonly,
                        images: [],
                      });
                      if (!res.ok) {
                        pushToast('danger', res.error.message);
                        return;
                      }
                      upsertRequirement(res.data);
                      pushToast('info', `#${payload.requirementId} 已提交返工指令`);
                    }}
                    onCommitFinal={() =>
                      openCommitModal({
                        projectId: activeProject.id,
                        sessionId: activeSessionId,
                        reqId: payload.requirementId,
                        defaultMessage: `feat: #${payload.requirementId} ${liveReq?.title || payload.requirementTitle}`,
                      })
                    }
                    onArchiveFinal={async (allowDirtyDirect) => {
                      await archiveFinal(activeProject.id, activeSessionId, payload.requirementId, {
                        allowDirtyDirect,
                      });
                    }}
                  />
                </ErrorBoundary>
              </div>
            );
          }

          if (msg.kind === 'worker_decision' && msg.cardPayload && activeProject && activeSessionId) {
            const payload = msg.cardPayload as unknown as WorkerDecisionCardMessagePayload;
            const liveReq = liveRequirementsById.get(payload.requirementId);
            const canInteract =
              payload.status === 'pending' &&
              liveReq?.status === 'decision' &&
              liveReq.pendingInteractionType === 'decision' &&
              liveReq.pendingInteractionId === payload.interactionId &&
              Boolean(liveReq.pendingDecision);

            return (
              <div key={msg.id} data-message-id={msg.id} className={highlightClass}>
                <ErrorBoundary compact sectionName="人工决策卡片">
                  {canInteract && liveReq ? (
                    <WorkerDecisionCard
                      requirement={liveReq}
                      compact={false}
                      onOpenDrawer={() =>
                        void openDrawer(activeProject.id, activeSessionId, payload.requirementId, {
                          initialStageId: payload.stageId,
                        })
                      }
                      onSubmit={async (answer, remember) => {
                        await submitDecision({
                          projectId: activeProject.id,
                          sessionId: activeSessionId,
                          reqId: liveReq.id,
                          stageId: liveReq.currentStageId ?? payload.stageId,
                          interactionId: payload.interactionId,
                          answer,
                          remember,
                        });
                      }}
                    />
                  ) : (
                    <CardShell
                      testId={`card-05-resolved-${payload.interactionId}`}
                      tone="neutral"
                      resolved
                      onHeaderClick={() =>
                        void openDrawer(activeProject.id, activeSessionId, payload.requirementId, {
                          initialStageId: payload.stageId,
                        })
                      }
                      header={
                        <div className="flex items-center gap-2 min-w-0 flex-1 flex-wrap">
                          <span className="mono font-bold text-[0.82rem] text-brand-primary whitespace-nowrap shrink-0">
                            #{payload.requirementId}
                          </span>
                          {liveReq?.title ? (
                            <span className="text-[0.82rem] font-semibold text-text-primary truncate min-w-0">
                              {liveReq.title}
                            </span>
                          ) : null}
                          <RoleBadge
                            roleName={payload.roleName}
                            assignee={payload.assignee}
                            tone="neutral"
                          />
                          <span className="text-[0.8rem] font-semibold text-text-secondary whitespace-nowrap shrink-0">
                            {payload.status === 'resolved'
                              ? '已完成决策'
                              : payload.status === 'stopped'
                                ? '任务已停止'
                                : '交互已结束'}
                          </span>
                        </div>
                      }
                      footer={
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() =>
                            void openDrawer(
                              activeProject.id,
                              activeSessionId,
                              payload.requirementId,
                              { initialStageId: payload.stageId },
                            )
                          }
                        >
                          查看详情
                        </Button>
                      }
                    >
                      <div className="text-[0.82rem] text-text-primary">{payload.question}</div>
                      {payload.resolvedAnswer ? (
                        <div className="text-[0.76rem] text-text-secondary">
                          已选方案：{payload.resolvedAnswer}
                          {payload.remembered ? '（已写入决策记忆）' : ''}
                        </div>
                      ) : null}
                    </CardShell>
                  )}
                </ErrorBoundary>
              </div>
            );
          }

          if (msg.kind === 'guardrail_block' && msg.cardPayload && activeProject && activeSessionId) {
            const payload = msg.cardPayload as unknown as GuardrailBlockCardMessagePayload;
            const liveReq = liveRequirementsById.get(payload.requirementId);
            const canInteract =
              payload.status === 'pending' &&
              liveReq?.status === 'decision' &&
              liveReq.pendingInteractionType === 'guardrail' &&
              liveReq.pendingInteractionId === payload.interactionId &&
              Boolean(liveReq.pendingGuardrail);

            return (
              <div key={msg.id} data-message-id={msg.id} className={highlightClass}>
                <ErrorBoundary compact sectionName="护栏拦截卡片">
                  {canInteract && liveReq ? (
                    <GuardrailBlockCard
                      requirement={liveReq}
                      onOpenDrawer={() =>
                        void openDrawer(activeProject.id, activeSessionId, payload.requirementId, {
                          initialStageId: payload.stageId,
                        })
                      }
                      onAllow={async (grantScope) => {
                        await resolveGuardrail({
                          projectId: activeProject.id,
                          sessionId: activeSessionId,
                          reqId: liveReq.id,
                          stageId: liveReq.currentStageId ?? payload.stageId,
                          executionId: liveReq.pendingGuardrail?.executionId ?? payload.executionId,
                          interactionId: payload.interactionId,
                          decision: 'allow',
                          grantScope,
                        });
                      }}
                      onDeny={async (reason) => {
                        await resolveGuardrail({
                          projectId: activeProject.id,
                          sessionId: activeSessionId,
                          reqId: liveReq.id,
                          stageId: liveReq.currentStageId ?? payload.stageId,
                          executionId: liveReq.pendingGuardrail?.executionId ?? payload.executionId,
                          interactionId: payload.interactionId,
                          decision: 'deny',
                          reason,
                        });
                      }}
                      onStop={async () => {
                        await stopRequirement(activeProject.id, activeSessionId, liveReq.id);
                      }}
                    />
                  ) : (
                    <CardShell
                      testId={`card-06-resolved-${payload.interactionId}`}
                      tone="neutral"
                      resolved
                      onHeaderClick={() =>
                        void openDrawer(activeProject.id, activeSessionId, payload.requirementId, {
                          initialStageId: payload.stageId,
                        })
                      }
                      header={
                        <div className="flex items-center gap-2 min-w-0 flex-1 flex-wrap">
                          <span className="mono font-bold text-[0.82rem] text-brand-primary whitespace-nowrap shrink-0">
                            #{payload.requirementId}
                          </span>
                          {liveReq?.title ? (
                            <span className="text-[0.82rem] font-semibold text-text-primary truncate min-w-0">
                              {liveReq.title}
                            </span>
                          ) : null}
                          <RoleBadge
                            roleName={payload.roleName}
                            assignee={payload.assignee}
                            tone="neutral"
                          />
                          <span className="text-[0.8rem] font-semibold text-text-secondary whitespace-nowrap shrink-0">
                            护栏规则：{payload.ruleName} ·{' '}
                            {payload.status === 'allowed'
                              ? '已放行'
                              : payload.status === 'denied'
                                ? '已拒绝'
                                : payload.status === 'stopped'
                                  ? '已停止'
                                  : '已超时'}
                          </span>
                        </div>
                      }
                      footer={
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() =>
                            void openDrawer(
                              activeProject.id,
                              activeSessionId,
                              payload.requirementId,
                              { initialStageId: payload.stageId },
                            )
                          }
                        >
                          查看详情
                        </Button>
                      }
                    >
                      <div className="rounded-[0.42rem] bg-bg-inset border border-border-subtle px-2.5 py-1.5 mono text-[0.78rem] text-text-secondary overflow-x-auto">
                        {payload.commandOrPath}
                      </div>
                    </CardShell>
                  )}
                </ErrorBoundary>
              </div>
            );
          }

          if (msg.kind === 'blocked_alert' && msg.cardPayload && activeProject && activeSessionId) {
            const payload = msg.cardPayload as unknown as BlockedAlertCardPayload;
            const liveReq = liveRequirementsById.get(payload.requirementId);
            return (
              <div key={msg.id} data-message-id={msg.id} className={highlightClass}>
                <ErrorBoundary compact sectionName="受阻提醒卡片">
                  <BlockedAlertCard
                    payload={payload}
                    liveRequirement={liveReq}
                    onRetry={async () => {
                      await retryRequirement(
                        activeProject.id,
                        activeSessionId,
                        payload.requirementId,
                      );
                    }}
                    onRetryWithHint={async (hint) => {
                      const res = await window.beeclaw.sendDirect({
                        projectId: activeProject.id,
                        sessionId: activeSessionId,
                        reqId: payload.requirementId,
                        actionType: 'retry_hint',
                        message: hint,
                        forceReadonly: false,
                        images: [],
                      });
                      if (!res.ok) {
                        pushToast('danger', res.error.message);
                        return;
                      }
                      upsertRequirement(res.data);
                      pushToast('info', `#${payload.requirementId} 已附带提示插队重试`);
                    }}
                    onStop={async () => {
                      await stopRequirement(
                        activeProject.id,
                        activeSessionId,
                        payload.requirementId,
                      );
                    }}
                    onOpenDrawer={() =>
                      void openDrawer(activeProject.id, activeSessionId, payload.requirementId, {
                        initialStageId: payload.stageId,
                      })
                    }
                    onOpenDocument={
                      payload.stageId && payload.documentTitle
                        ? () =>
                            openDocumentViewerModal({
                              projectId: activeProject.id,
                              sessionId: activeSessionId,
                              reqId: payload.requirementId,
                              stageId: payload.stageId!,
                              source: 'deliverable',
                              title: payload.documentTitle!,
                              format: payload.documentFormat ?? 'md',
                            })
                        : undefined
                    }
                  />
                </ErrorBoundary>
              </div>
            );
          }

          const isCompactTimeline = Boolean(
            msg.cardPayload &&
              typeof msg.cardPayload === 'object' &&
              (msg.cardPayload as { compactTimeline?: unknown }).compactTimeline === true,
          );

          if (isCompactTimeline) {
            return (
              <div
                key={msg.id}
                data-message-id={msg.id}
                data-testid={`router-msg-${msg.id}`}
                className={`min-w-0 px-3 py-2 rounded-[0.55rem] bg-bg-inset border border-border-subtle flex flex-col gap-1.5 ${highlightClass}`}
              >
                {msg.thought ? <RouterThoughtBlock thought={msg.thought} /> : null}
                {msg.contentText ? (
                  <div className="text-[0.8rem] text-text-secondary leading-snug">
                    <MarkdownView content={msg.contentText} />
                  </div>
                ) : null}
                {msg.chips && msg.chips.length > 0 && activeProject && activeSessionId ? (
                  <RequirementChipsCard
                    chips={msg.chips}
                    liveRequirementsById={liveRequirementsById}
                    compact
                    onOpenRequirement={(reqId, stageId) =>
                      void openDrawer(activeProject.id, activeSessionId, reqId, {
                        initialStageId: stageId,
                      })
                    }
                  />
                ) : null}
              </div>
            );
          }

          return (
            <div
              key={msg.id}
              data-message-id={msg.id}
              data-testid={`router-msg-${msg.id}`}
              className={`min-w-0 px-1 py-1 flex flex-col gap-2 ${highlightClass}`}
            >
              <div className="text-[0.75rem] font-semibold text-text-muted">{routerTitle}</div>
              <RouterThoughtBlock thought={msg.thought} />
              {msg.contentText ? <MarkdownView content={msg.contentText} /> : null}
              {msg.chips && msg.chips.length > 0 && activeProject && activeSessionId ? (
                <RequirementChipsCard
                  chips={msg.chips}
                  liveRequirementsById={liveRequirementsById}
                  onOpenRequirement={(reqId, stageId) =>
                    void openDrawer(activeProject.id, activeSessionId, reqId, {
                      initialStageId: stageId,
                    })
                  }
                />
              ) : null}
            </div>
          );
        })}

        {!pinnedToBottom && messages.length > 0 ? (
          <div className="sticky bottom-2 flex justify-center pointer-events-none">
            <button
              type="button"
              data-testid="chat-scroll-to-bottom"
              onClick={handleScrollToBottom}
              className="pointer-events-auto inline-flex items-center gap-1 px-3 py-1 rounded-full bg-brand-primary text-brand-primary-fg text-[0.76rem] font-semibold shadow-[var(--shadow-popover)] cursor-pointer"
            >
              <ArrowDown className="w-3.5 h-3.5" />
              <span>{unseenCount > 0 ? `回到最新 (${unseenCount})` : '回到最新'}</span>
            </button>
          </div>
        ) : null}
        </div>
      </div>

      <Composer composerInputRef={composerInputRef} />
    </main>
  );
}
