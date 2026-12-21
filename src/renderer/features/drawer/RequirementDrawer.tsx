import { useEffect, useMemo, useRef, useState, type UIEvent } from 'react';
import {
  AlertCircle,
  ArrowDown,
  ArrowDownUp,
  ArrowUp,
  Check,
  CheckCircle2,
  ChevronRight,
  ClipboardCopy,
  Clock,
  Code2,
  Copy,
  FileDiff,
  FileText,
  FolderOpen,
  HelpCircle,
  ImagePlus,
  Loader2,
  Pin,
  RotateCcw,
  Square,
  Terminal,
  X,
} from 'lucide-react';
import { ERROR_CODES, formatRoleWithAssignee } from '@shared/constants';
import type { StageInputSource, StageStatus } from '@shared/domain';
import { DrawerAlertBanner } from '@renderer/components/cards/DrawerAlertBanner';
import { GuardrailBlockCard } from '@renderer/components/cards/GuardrailBlockCard';
import { WorkerDecisionCard } from '@renderer/components/cards/WorkerDecisionCard';
import { ArtifactBlock } from '@renderer/components/common/ArtifactBlock';
import { AttachmentBar } from '@renderer/components/common/AttachmentBar';
import { CollapsibleBlock } from '@renderer/components/common/CollapsibleBlock';
import { DiffViewer } from '@renderer/components/common/DiffViewer';
import { ErrorBoundary } from '@renderer/components/common/ErrorBoundary';
import { MarkdownView } from '@renderer/components/common/MarkdownView';
import { Button } from '@renderer/components/ui/Button';
import { ConfirmDialog } from '@renderer/components/ui/ConfirmDialog';
import { Drawer } from '@renderer/components/ui/Drawer';
import { Textarea } from '@renderer/components/ui/Input';
import { RoleBadge } from '@renderer/components/ui/RoleBadge';
import { Select } from '@renderer/components/ui/Select';
import { StatusPill } from '@renderer/components/ui/StatusPill';
import { useChatStore } from '@renderer/stores/use-chat-store';
import { useDrawerStore } from '@renderer/stores/use-drawer-store';
import { useOverlayStore } from '@renderer/stores/use-overlay-store';
import { useSettingsStore } from '@renderer/stores/use-settings-store';
import {
  getNextNeedYouRequirement,
  groupRequirements,
  useTaskStore,
} from '@renderer/stores/use-task-store';
import { useWorkspaceStore } from '@renderer/stores/use-workspace-store';
import { formatElapsedTimer, formatStageDuration } from '@renderer/utils/live-activity';
import {
  buildPipelineStepperItems,
  type StepperDisplayBadge,
} from '@renderer/utils/pipeline-stepper';
import {
  buildRequirementDiagnosticSummary,
  orderByDirection,
  readDrawerSortOrders,
  resolveEffectiveTheme,
  writeDrawerSortOrders,
  type DrawerSortOrder,
  type DrawerSortOrders,
  type DrawerTabKey,
} from '@renderer/utils/ux-helpers';

const INPUT_SOURCE_LABELS: Record<StageInputSource, string> = {
  router_dispatch: 'Router 简报',
  router_handoff: '上一角色交接 / Router 转交',
  pipeline_advance: '流水线自动推进',
  review_rework: '代码审查返工',
  direct_rework: '来自你直达（返工）',
  direct_retry_hint: '来自你直达（纠偏重试）',
  decision_reply: '决策卡片选择',
  guardrail_reply: '高危拦截响应',
  write_access_reply: '写入权限授权后续跑',
  nudge_reminder: '阶段结束提醒',
  shift_resume: '恢复后续跑',
  recovery_resume: '中断恢复提示',
};

const STAGE_STATUS_META: Record<StageStatus, { label: string; className: string }> = {
  running: {
    label: '执行中',
    className: 'bg-tint-info text-status-info border-status-info/40',
  },
  queued: {
    label: '排队中',
    className: 'bg-tint-neutral text-text-secondary border-border-subtle',
  },
  done: {
    label: '已完成',
    className: 'bg-tint-success text-status-success border-status-success/40',
  },
  returned: {
    label: '已打回',
    className: 'bg-tint-warning text-status-warning border-status-warning/40',
  },
  failed: {
    label: '执行失败',
    className: 'bg-tint-danger text-status-danger border-status-danger/40',
  },
  stopped: {
    label: '已停止',
    className: 'bg-tint-neutral text-text-muted border-border-subtle',
  },
};

function renderStepperBadgeIcon(badge: StepperDisplayBadge) {
  switch (badge) {
    case 'running':
      return <Loader2 className="w-3 h-3 animate-spin shrink-0" />;
    case 'done':
      return <CheckCircle2 className="w-3 h-3 shrink-0" />;
    case 'returned':
      return <RotateCcw className="w-3 h-3 shrink-0" />;
    case 'decision':
      return <HelpCircle className="w-3 h-3 shrink-0" />;
    case 'failed':
    case 'stopped':
      return <AlertCircle className="w-3 h-3 shrink-0" />;
    default:
      return <Clock className="w-3 h-3 shrink-0" />;
  }
}

function getUnselectedStepClasses(badge: StepperDisplayBadge): string {
  switch (badge) {
    case 'running':
      return 'bg-tint-info border-status-info/50 text-status-info hover:border-brand-primary';
    case 'done':
      return 'bg-tint-success/75 border-status-success/40 text-status-success hover:border-status-success';
    case 'returned':
      return 'bg-tint-warning/75 border-status-warning/40 text-status-warning hover:border-status-warning';
    case 'decision':
      return 'bg-tint-warning border-status-warning/60 text-status-warning hover:border-status-warning';
    case 'failed':
      return 'bg-tint-danger border-status-danger/50 text-status-danger hover:border-status-danger';
    default:
      return 'bg-bg-elevated border-border-subtle text-text-secondary hover:border-brand-primary hover:text-text-primary';
  }
}

export function RequirementDrawer({ embedded = false }: { embedded?: boolean } = {}) {
  const activeProject = useWorkspaceStore((s) => s.activeProject);
  const logsDir = useWorkspaceStore((s) => s.logsDir);
  const activeSessionId = useChatStore((s) => s.activeSessionId);
  const focusMessage = useChatStore((s) => s.focusMessage);
  const roles = useSettingsStore((s) => s.roles);
  const settings = useSettingsStore((s) => s.settings);

  const openReqId = useDrawerStore((s) => s.openReqId);
  const activeView = useDrawerStore((s) => s.activeView);
  const selectedStageId = useDrawerStore((s) => s.selectedStageId);
  const detail = useDrawerStore((s) => s.detail);
  const diffSummary = useDrawerStore((s) => s.diffSummary);
  const selectedDiffFile = useDrawerStore((s) => s.selectedDiffFile);
  const diffFileContent = useDrawerStore((s) => s.diffFileContent);
  const diffMode = useDrawerStore((s) => s.diffMode);
  const directActionMode = useDrawerStore((s) => s.directActionMode);
  const directTargetRoleId = useDrawerStore((s) => s.directTargetRoleId);
  const directMessage = useDrawerStore((s) => s.directMessage);
  const directImages = useDrawerStore((s) => s.directImages);
  const directReadonlyWarning = useDrawerStore((s) => s.directReadonlyWarning);

  const openDrawer = useDrawerStore((s) => s.openDrawer);
  const closeDrawer = useDrawerStore((s) => s.closeDrawer);
  const selectStage = useDrawerStore((s) => s.selectStage);
  const setActiveView = useDrawerStore((s) => s.setActiveView);
  const loadDiffFile = useDrawerStore((s) => s.loadDiffFile);
  const jumpToViolation = useDrawerStore((s) => s.jumpToViolation);
  const setDiffMode = useDrawerStore((s) => s.setDiffMode);
  const openDirectForm = useDrawerStore((s) => s.openDirectForm);
  const closeDirectForm = useDrawerStore((s) => s.closeDirectForm);
  const setDirectTargetRoleId = useDrawerStore((s) => s.setDirectTargetRoleId);
  const setDirectMessage = useDrawerStore((s) => s.setDirectMessage);
  const attachDirectImages = useDrawerStore((s) => s.attachDirectImages);
  const cacheDirectClipboardImage = useDrawerStore((s) => s.cacheDirectClipboardImage);
  const removeDirectImage = useDrawerStore((s) => s.removeDirectImage);
  const submitDirectAction = useDrawerStore((s) => s.submitDirectAction);
  const refreshDetail = useDrawerStore((s) => s.refreshDetail);

  const liveActivityByReqId = useTaskStore((s) => s.liveActivityByReqId);
  const liveActivityByStageId = useTaskStore((s) => s.liveActivityByStageId);
  const pinRequirement = useTaskStore((s) => s.pinRequirement);
  const stopRequirement = useTaskStore((s) => s.stopRequirement);
  const retryRequirement = useTaskStore((s) => s.retryRequirement);
  const approveStage = useTaskStore((s) => s.approveStage);
  const interruptAndDeliver = useTaskStore((s) => s.interruptAndDeliver);
  const archiveFinal = useTaskStore((s) => s.archiveFinal);
  const submitDecision = useTaskStore((s) => s.submitDecision);
  const resolveGuardrail = useTaskStore((s) => s.resolveGuardrail);

  const openCommitModal = useOverlayStore((s) => s.openCommitModal);
  const openDocumentViewerModal = useOverlayStore((s) => s.openDocumentViewerModal);
  const openDiffViewerModal = useOverlayStore((s) => s.openDiffViewerModal);
  const pushToast = useOverlayStore((s) => s.pushToast);

  const [copiedBranch, setCopiedBranch] = useState(false);
  const [submittingDirect, setSubmittingDirect] = useState(false);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [exportingStageId, setExportingStageId] = useState<string | null>(null);
  const [stopConfirmOpen, setStopConfirmOpen] = useState(false);
  const [eventFilter, setEventFilter] = useState<'all' | 'command' | 'file' | 'error'>('all');
  const [showAllEventsForReqId, setShowAllEventsForReqId] = useState<number | null>(null);
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);
  const [sortOrders, setSortOrders] = useState<DrawerSortOrders>(() => readDrawerSortOrders());
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [systemPrefersDark, setSystemPrefersDark] = useState(() =>
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(prefers-color-scheme: dark)').matches
      : true,
  );
  const tabBodyScrollRef = useRef<HTMLDivElement | null>(null);
  const pinnedToLatestRef = useRef(true);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mql = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = (e: MediaQueryListEvent) => setSystemPrefersDark(e.matches);
    mql.addEventListener('change', onChange);
    return () => mql.removeEventListener('change', onChange);
  }, []);

  // Sync detail when requirement updates
  const sessionReqs = useTaskStore((s) =>
    activeSessionId ? s.requirementsBySession[activeSessionId] : undefined,
  );
  const liveReq = sessionReqs?.find((r) => r.id === openReqId) ?? detail?.requirement ?? null;
  const stages = useMemo(() => detail?.stages ?? [], [detail?.stages]);
  const selectedStage = useMemo(
    () => stages.find((s) => s.id === selectedStageId) ?? stages[stages.length - 1] ?? null,
    [stages, selectedStageId],
  );

  useEffect(() => {
    if (openReqId && activeProject && activeSessionId && liveReq) {
      void refreshDetail(activeProject.id, activeSessionId);
    }
  }, [
    liveReq?.status,
    liveReq?.currentStageId,
    liveReq?.updatedAt,
    openReqId,
    activeProject,
    activeSessionId,
    refreshDetail,
    liveReq,
  ]);

  const isSelectedStageRunning = activeView === 'stage' && selectedStage?.status === 'running';
  useEffect(() => {
    if (!isSelectedStageRunning) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => window.clearInterval(timer);
  }, [isSelectedStageRunning]);

  const processSortOrder = sortOrders.process;
  const selectedStageEventCount = useMemo(() => {
    if (!selectedStage || !detail?.events) return 0;
    return detail.events.filter((ev) => ev.stageId === selectedStage.id).length;
  }, [detail?.events, selectedStage]);

  useEffect(() => {
    pinnedToLatestRef.current = true;
    setShowJumpToLatest(false);
    if (tabBodyScrollRef.current) {
      tabBodyScrollRef.current.scrollTop = 0;
    }
  }, [activeView, selectedStage?.id, openReqId]);

  useEffect(() => {
    if (activeView !== 'stage' || selectedStage?.status !== 'running') return;
    if (!pinnedToLatestRef.current || !tabBodyScrollRef.current) return;
    const el = tabBodyScrollRef.current;
    el.scrollTop = processSortOrder === 'desc' ? 0 : el.scrollHeight;
  }, [activeView, openReqId, selectedStage?.id, selectedStage?.status, selectedStageEventCount, processSortOrder]);

  if (openReqId === null || !liveReq || !activeProject || !activeSessionId) {
    return null;
  }

  const req = liveReq;
  const events = detail?.events ?? [];
  const pendingFollowups = detail?.pendingFollowups ?? [];
  const needYouList = groupRequirements(sessionReqs ?? []).needYou;
  const nextNeedYou = getNextNeedYouRequirement(sessionReqs ?? [], req.id);
  const stepperItems = buildPipelineStepperItems(stages, req);

  const resolvedTheme: 'dark' | 'light' = resolveEffectiveTheme(
    settings.themeMode,
    systemPrefersDark,
  );

  const reworkRoleOptions = (() => {
    const map = new Map<string, string>();
    for (const s of stages) {
      map.set(s.roleId, s.roleSnapshot.roleName);
    }
    for (const r of roles) {
      if (r.enabled && activeProject.enabledRoleIds.includes(r.id)) {
        map.set(r.id, r.name);
      }
    }
    return Array.from(map.entries()).map(([value, label]) => {
      const roleObj = roles.find((r) => r.id === value);
      return {
        value,
        label: roleObj?.accessMode === 'read-only' ? `${label}（只读）` : label,
      };
    });
  })();

  function handleCopyBranch() {
    if (!req.branchName) return;
    void navigator.clipboard?.writeText(req.branchName);
    setCopiedBranch(true);
    pushToast('info', `已复制分支名：${req.branchName}`);
    setTimeout(() => setCopiedBranch(false), 1500);
  }

  function handleCopyDiagnostic() {
    if (!activeProject) return;
    const latestErrorEvent = [...events].reverse().find((ev) => ev.eventType === 'error');
    const summary = buildRequirementDiagnosticSummary({
      req,
      projectName: activeProject.name,
      logsDir,
      latestError: latestErrorEvent ? String(latestErrorEvent.payload.message ?? '') : null,
    });
    void navigator.clipboard?.writeText(summary);
    pushToast('info', '已复制需求诊断摘要到剪贴板');
  }

  async function runAction(actionKey: string, fn: () => Promise<void>) {
    if (busyAction) return;
    setBusyAction(actionKey);
    try {
      await fn();
    } finally {
      setBusyAction(null);
    }
  }

  function handleToggleSortOrder(tab: DrawerTabKey) {
    const nextOrder: DrawerSortOrder = sortOrders[tab] === 'desc' ? 'asc' : 'desc';
    const nextOrders: DrawerSortOrders = { ...sortOrders, [tab]: nextOrder };
    setSortOrders(nextOrders);
    writeDrawerSortOrders(nextOrders);
    if (
      (tab === 'process' && activeView === 'stage') ||
      (tab === 'diff' && activeView === 'diff')
    ) {
      pinnedToLatestRef.current = true;
      setShowJumpToLatest(false);
      requestAnimationFrame(() => {
        const el = tabBodyScrollRef.current;
        if (!el) return;
        el.scrollTop = tab === 'process' && nextOrder === 'asc' ? el.scrollHeight : 0;
      });
    }
  }

  function renderSortToggleButton(tab: DrawerTabKey, testId: string) {
    const isDesc = sortOrders[tab] === 'desc';
    return (
      <button
        type="button"
        data-testid={testId}
        onClick={() => handleToggleSortOrder(tab)}
        title={
          isDesc
            ? '当前按最新在上（倒序）展示，点击切回正序（偏好会自动记住）'
            : '当前按时间正序展示，点击切换为最新在上（偏好会自动记住）'
        }
        className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[0.74rem] border cursor-pointer whitespace-nowrap shrink-0 ${
          isDesc
            ? 'bg-tint-primary border-brand-primary text-brand-primary font-semibold'
            : 'bg-bg-inset border-border-subtle text-text-secondary hover:text-text-primary'
        }`}
      >
        <ArrowDownUp className="w-3 h-3 shrink-0" />
        <span>{isDesc ? '最新在上' : '正序'}</span>
      </button>
    );
  }

  function handleTabBodyScroll(e: UIEvent<HTMLDivElement>) {
    const el = e.currentTarget;
    const atLatest =
      sortOrders.process === 'desc'
        ? el.scrollTop < 24
        : el.scrollHeight - el.scrollTop - el.clientHeight < 24;
    pinnedToLatestRef.current = atLatest;
    if (activeView === 'stage') {
      setShowJumpToLatest(!atLatest);
    } else if (showJumpToLatest) {
      setShowJumpToLatest(false);
    }
  }

  async function handleSubmitDirect(forceReadonly = false) {
    if (!activeProject || !activeSessionId) return;
    setSubmittingDirect(true);
    try {
      await submitDirectAction(activeProject.id, activeSessionId, forceReadonly);
    } finally {
      setSubmittingDirect(false);
    }
  }

  async function handleExportStageDocument(stageId: string, format: 'md' | 'html') {
    if (!activeProject || !activeSessionId || exportingStageId) return;
    setExportingStageId(stageId);
    try {
      const res = await window.beeclaw.exportDocument({
        projectId: activeProject.id,
        sessionId: activeSessionId,
        reqId: req.id,
        stageId,
        source: 'deliverable',
        exportFormat: format,
      });
      if (!res.ok) {
        pushToast('danger', res.error.message);
        return;
      }
      if (res.data.savedPath) {
        pushToast('success', `已导出文档：${res.data.savedPath}`);
      }
    } finally {
      setExportingStageId(null);
    }
  }

  function renderFinalReviewButtons() {
    if (req.status !== 'review' || req.reviewKind !== 'final' || !activeProject || !activeSessionId) {
      return null;
    }
    if (req.pipeline?.requiresCommit === false) {
      return (
        <Button
          size="sm"
          variant="success"
          data-testid="drawer-archive-final-btn"
          loading={busyAction === 'archive_final'}
          disabled={busyAction !== null}
          onClick={() =>
            void runAction('archive_final', () =>
              archiveFinal(activeProject.id, activeSessionId, req.id),
            )
          }
        >
          直接归档完成
        </Button>
      );
    }
    if (req.workspaceMode === 'direct') {
      return (
        <>
          <Button
            size="sm"
            variant="success"
            data-testid="drawer-mark-done-direct-btn"
            loading={busyAction === 'archive_final'}
            disabled={busyAction !== null}
            onClick={() =>
              void runAction('archive_final', () =>
                archiveFinal(activeProject.id, activeSessionId, req.id, {
                  allowDirtyDirect: true,
                }),
              )
            }
          >
            仅标记完成（暂不提交）
          </Button>
          <Button
            size="sm"
            variant="secondary"
            data-testid="drawer-commit-final-btn"
            disabled={busyAction !== null}
            onClick={() =>
              openCommitModal({
                projectId: activeProject.id,
                sessionId: activeSessionId,
                reqId: req.id,
                defaultMessage: `feat: ${req.title}`,
              })
            }
          >
            完成并提交
          </Button>
        </>
      );
    }
    return (
      <Button
        size="sm"
        variant="success"
        data-testid="drawer-commit-final-btn"
        disabled={busyAction !== null}
        onClick={() =>
          openCommitModal({
            projectId: activeProject.id,
            sessionId: activeSessionId,
            reqId: req.id,
            defaultMessage: `feat: ${req.title}`,
          })
        }
      >
        完成并提交
      </Button>
    );
  }

  function renderCurrentStageInteractiveControls() {
    if (!activeProject || !activeSessionId) return null;

    const hasActionButtons =
      (req.status === 'review' && (req.reviewKind === 'stage' || req.reviewKind === 'final')) ||
      req.status === 'blocked' ||
      req.status === 'failed' ||
      req.status === 'interrupted';

    return (
      <div className="flex flex-col gap-2.5">
        {pendingFollowups.length > 0 ? (
          <DrawerAlertBanner
            variant="pending_followup"
            count={pendingFollowups.length}
            onInterruptAndDeliver={() =>
              void runAction('interrupt_deliver', () =>
                interruptAndDeliver(activeProject.id, activeSessionId, req.id),
              )
            }
          />
        ) : null}

        {hasActionButtons ? (
          <div className="rounded-[0.55rem] bg-bg-elevated border border-border-subtle px-3 py-2.5 flex items-center justify-between gap-2 flex-wrap">
            <span className="text-[0.78rem] font-semibold text-text-secondary">
              {req.status === 'review'
                ? req.reviewKind === 'final'
                  ? '最终代码与交付待你验收'
                  : '当前阶段已交付，待你确认'
                : req.status === 'interrupted'
                  ? '应用重启前任务被中断'
                  : '当前阶段执行异常，待你处理'}
            </span>
            <div className="flex items-center gap-2 flex-wrap">
              {req.status === 'review' && req.reviewKind === 'stage' ? (
                <Button
                  size="sm"
                  variant="success"
                  data-testid="drawer-approve-stage-btn"
                  loading={busyAction === 'approve_stage'}
                  disabled={busyAction !== null}
                  onClick={() =>
                    void runAction('approve_stage', () =>
                      approveStage(activeProject.id, activeSessionId, req.id),
                    )
                  }
                >
                  通过并继续
                </Button>
              ) : null}

              {renderFinalReviewButtons()}

              {req.status === 'review' ? (
                <Button
                  size="sm"
                  variant="warning"
                  data-testid="drawer-open-rework-btn"
                  disabled={busyAction !== null}
                  onClick={() => openDirectForm('rework')}
                >
                  要求返工
                </Button>
              ) : null}

              {req.status === 'blocked' || req.status === 'failed' ? (
                <>
                  <Button
                    size="sm"
                    variant="primary"
                    loading={busyAction === 'retry'}
                    disabled={busyAction !== null}
                    icon={<RotateCcw className="w-3.5 h-3.5" />}
                    onClick={() =>
                      void runAction('retry', () =>
                        retryRequirement(activeProject.id, activeSessionId, req.id),
                      )
                    }
                  >
                    重试
                  </Button>
                  <Button
                    size="sm"
                    variant="warning"
                    data-testid="drawer-open-retry-hint-btn"
                    disabled={busyAction !== null}
                    onClick={() => openDirectForm('retry_hint')}
                  >
                    补充提示并重试
                  </Button>
                </>
              ) : null}

              {req.status === 'interrupted' ? (
                <Button
                  size="sm"
                  variant="primary"
                  loading={busyAction === 'resume'}
                  disabled={busyAction !== null}
                  icon={<RotateCcw className="w-3.5 h-3.5" />}
                  onClick={() =>
                    void runAction('resume', () =>
                      retryRequirement(activeProject.id, activeSessionId, req.id),
                    )
                  }
                >
                  恢复执行
                </Button>
              ) : null}
            </div>
          </div>
        ) : null}

        {directActionMode ? (
          <div
            data-testid="drawer-direct-form"
            className="rounded-[0.55rem] bg-bg-elevated border border-brand-primary p-3 flex flex-col gap-2.5"
          >
            <div className="flex items-center justify-between gap-2">
              <span className="text-[0.84rem] font-bold text-brand-primary">
                {directActionMode === 'rework'
                  ? '单次返工指令（提交后立即收起并插回队首）'
                  : '单次纠偏重试指令（提交后立即收起并插回队首）'}
              </span>
              <button
                type="button"
                onClick={closeDirectForm}
                className="text-[0.76rem] text-text-muted hover:text-text-primary cursor-pointer whitespace-nowrap shrink-0"
              >
                取消
              </button>
            </div>

            {directActionMode === 'rework' ? (
              <div className="flex flex-col gap-1.5">
                <div className="flex items-center gap-2">
                  <span className="text-[0.8rem] text-text-secondary shrink-0">
                    退回目标角色：
                  </span>
                  <Select
                    value={directTargetRoleId}
                    onValueChange={(val) => setDirectTargetRoleId(val, roles)}
                    options={reworkRoleOptions}
                    ariaLabel="退回目标角色"
                  />
                </div>
                {directReadonlyWarning ? (
                  <div
                    data-testid="readonly-rework-warning"
                    className="text-[0.76rem] text-status-danger bg-tint-danger border border-status-danger rounded-[0.38rem] px-2.5 py-1.5"
                  >
                    ⚠ 该角色为只读权限，不可修改代码。请切回可写角色（如「开发」），或确认仅需补充只读分析。
                  </div>
                ) : null}
              </div>
            ) : null}

            <AttachmentBar images={directImages} onRemoveImage={removeDirectImage} />

            <Textarea
              data-testid="drawer-direct-textarea"
              rows={3}
              value={directMessage}
              onChange={(e) => setDirectMessage(e.target.value)}
              onPaste={(e) => {
                const items = Array.from(e.clipboardData?.items ?? []);
                const imgItem = items.find((i) => i.type.startsWith('image/'));
                if (imgItem) {
                  const file = imgItem.getAsFile();
                  if (file) {
                    e.preventDefault();
                    void cacheDirectClipboardImage(activeProject.id, activeSessionId, file);
                  }
                }
              }}
              placeholder={
                directActionMode === 'rework'
                  ? '输入具体的返工修改意见（支持 ⌘V 粘贴截图）…'
                  : '输入纠偏说明或替代命令…'
              }
            />

            <div className="flex items-center justify-between gap-2">
              {directActionMode === 'rework' ? (
                <Button
                  size="sm"
                  variant="ghost"
                  icon={<ImagePlus className="w-3.5 h-3.5" />}
                  onClick={() => void attachDirectImages(activeProject.id, activeSessionId)}
                >
                  附加截图
                </Button>
              ) : (
                <span />
              )}
              <div className="flex items-center gap-2">
                {directReadonlyWarning ? (
                  <Button
                    size="sm"
                    variant="danger"
                    loading={submittingDirect}
                    disabled={!directMessage.trim()}
                    onClick={() => void handleSubmitDirect(true)}
                  >
                    仍发给只读角色
                  </Button>
                ) : null}
                <Button
                  size="sm"
                  variant="primary"
                  data-testid="drawer-direct-submit-btn"
                  loading={submittingDirect}
                  disabled={!directMessage.trim() || directReadonlyWarning}
                  onClick={() => void handleSubmitDirect(false)}
                >
                  提交并插队首
                </Button>
              </div>
            </div>
          </div>
        ) : null}

        {req.status === 'decision' &&
        req.pendingInteractionType === 'decision' &&
        req.pendingDecision &&
        req.currentStageId &&
        req.pendingInteractionId ? (
          <WorkerDecisionCard
            requirement={req}
            compact={false}
            onSubmit={async (answer, remember) => {
              await submitDecision({
                projectId: activeProject.id,
                sessionId: activeSessionId,
                reqId: req.id,
                stageId: req.currentStageId!,
                interactionId: req.pendingInteractionId!,
                answer,
                remember,
              });
            }}
          />
        ) : null}

        {req.status === 'decision' &&
        req.pendingInteractionType === 'guardrail' &&
        req.pendingGuardrail &&
        req.currentStageId &&
        req.pendingGuardrail.executionId &&
        req.pendingInteractionId ? (
          <GuardrailBlockCard
            requirement={req}
            onAllow={async (grantScope) => {
              await resolveGuardrail({
                projectId: activeProject.id,
                sessionId: activeSessionId,
                reqId: req.id,
                stageId: req.currentStageId!,
                executionId: req.pendingGuardrail!.executionId,
                interactionId: req.pendingInteractionId!,
                decision: 'allow',
                grantScope,
              });
            }}
            onDeny={async (reason) => {
              await resolveGuardrail({
                projectId: activeProject.id,
                sessionId: activeSessionId,
                reqId: req.id,
                stageId: req.currentStageId!,
                executionId: req.pendingGuardrail!.executionId,
                interactionId: req.pendingInteractionId!,
                decision: 'deny',
                reason,
              });
            }}
            onStop={async () => {
              await stopRequirement(activeProject.id, activeSessionId, req.id);
            }}
          />
        ) : null}
      </div>
    );
  }

  const usageText =
    req.usage && req.usage.totalTokens > 0
      ? `上下文 ${req.usage.contextPercent ?? 0}% · ${req.usage.totalTokens.toLocaleString()} tok (in ${req.usage.inputTokens.toLocaleString()} / out ${req.usage.outputTokens.toLocaleString()})`
      : '窗口额度不可用 · 优雅降级';

  const isViewingCurrentStage =
    Boolean(selectedStage) && (!req.currentStageId || selectedStage!.id === req.currentStageId);
  const selectedStageDoc = selectedStage
    ? detail?.documents?.find((d) => d.stageId === selectedStage.id) ?? null
    : null;
  const selectedStageStatusMeta = selectedStage ? STAGE_STATUS_META[selectedStage.status] : null;
  const selectedStageDurationText = selectedStage
    ? selectedStage.status === 'running'
      ? formatElapsedTimer(
          selectedStage.startedAt ?? req.stageStartedAt ?? selectedStage.createdAt,
          nowMs,
        )
      : formatStageDuration(selectedStage.startedAt, selectedStage.endedAt)
    : null;
  const selectedStageLiveActivity = selectedStage
    ? liveActivityByStageId[selectedStage.id] ??
      (isViewingCurrentStage ? liveActivityByReqId[req.id] : null)
    : null;
  const isWaitingUser =
    req.status === 'decision' ||
    req.status === 'review' ||
    req.status === 'blocked' ||
    req.status === 'failed' ||
    req.status === 'interrupted';

  const innerContent = (
    <>
      {/* Top Requirement Header & Global Actions */}
      <div className="shrink-0 flex flex-col gap-2.5">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="mono font-bold text-[0.95rem] text-brand-primary whitespace-nowrap shrink-0">
                #{req.id}
              </span>
              <h3 className="m-0 text-[1rem] font-bold text-text-primary truncate min-w-0">
                {req.title}
              </h3>
              <StatusPill
                status={req.status}
                reviewKind={req.reviewKind}
                pendingInteractionType={req.pendingInteractionType}
              />
            </div>
            <div className="flex items-center gap-2.5 flex-wrap text-[0.76rem] text-text-secondary mt-1">
              <span className="mono">
                {req.workspaceMode === 'direct' ? '主工作区直改' : req.branchName ?? 'sa/pending'}
              </span>
              <span>·</span>
              <span>{req.engineLabel}</span>
              {req.model ? (
                <>
                  <span>·</span>
                  <span className="mono">{req.model}</span>
                </>
              ) : null}
              <span>·</span>
              <span>{usageText}</span>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {nextNeedYou ? (
              <Button
                size="sm"
                variant="secondary"
                data-testid="drawer-next-need-you-btn"
                onClick={() => void openDrawer(activeProject.id, activeSessionId, nextNeedYou.id)}
              >
                下一项需要你 ({needYouList.length})
              </Button>
            ) : null}
            {!embedded ? (
              <button
                type="button"
                data-testid="drawer-close-btn"
                aria-label="关闭抽屉"
                onClick={closeDrawer}
                className="p-1 rounded-[0.35rem] text-text-muted hover:text-text-primary hover:bg-bg-elevated cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            ) : null}
          </div>
        </div>

        {/* External Tool Shortcuts & Requirement-level Pin/Stop */}
        <div className="flex items-center justify-between gap-1.5 flex-wrap">
          <div className="flex items-center gap-1 flex-wrap">
            <Button
              size="sm"
              variant="ghost"
              icon={copiedBranch ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
              onClick={handleCopyBranch}
            >
              复制分支
            </Button>
            <Button
              size="sm"
              variant="ghost"
              icon={<ClipboardCopy className="w-3 h-3" />}
              onClick={handleCopyDiagnostic}
            >
              复制诊断
            </Button>
            <Button
              size="sm"
              variant="ghost"
              icon={<FolderOpen className="w-3 h-3" />}
              onClick={() =>
                void window.beeclaw.openExternal({
                  projectId: activeProject.id,
                  reqId: req.id,
                  kind: 'finder',
                })
              }
            >
              打开目录
            </Button>
            <Button
              size="sm"
              variant="ghost"
              icon={<Code2 className="w-3 h-3" />}
              onClick={() =>
                void window.beeclaw.openExternal({
                  projectId: activeProject.id,
                  reqId: req.id,
                  kind: 'editor',
                })
              }
            >
              在 {settings.defaultEditor} 打开
            </Button>
            <Button
              size="sm"
              variant="ghost"
              icon={<Terminal className="w-3 h-3" />}
              onClick={() =>
                void window.beeclaw.openExternal({
                  projectId: activeProject.id,
                  reqId: req.id,
                  kind: 'terminal',
                })
              }
            >
              终端
            </Button>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {req.status === 'queued' ? (
              <Button
                size="sm"
                variant="secondary"
                loading={busyAction === 'pin'}
                disabled={busyAction !== null}
                icon={<Pin className="w-3.5 h-3.5" />}
                onClick={() =>
                  void runAction('pin', () =>
                    pinRequirement(activeProject.id, activeSessionId, req.id),
                  )
                }
              >
                置顶
              </Button>
            ) : null}
            {req.status !== 'completed' && req.status !== 'stopped' ? (
              <Button
                size="sm"
                variant="danger"
                data-testid="drawer-stop-btn"
                loading={busyAction === 'stop'}
                disabled={busyAction !== null}
                icon={<Square className="w-3.5 h-3.5" />}
                onClick={() => setStopConfirmOpen(true)}
              >
                停止
              </Button>
            ) : null}
          </div>
        </div>

        {/* Interactive Pipeline Stepper + Demand-level Code Diff Toggle (V11.1-03) */}
        <div
          data-testid="drawer-pipeline-progress"
          className="rounded-[0.52rem] bg-bg-inset border border-border-subtle px-2.5 py-2 flex items-center justify-between gap-2"
        >
          <div className="flex-1 min-w-0 flex items-center gap-1 overflow-x-auto py-0.5">
            {stepperItems.length === 0 ? (
              <span className="text-[0.74rem] text-text-muted px-1">流水线准备中…</span>
            ) : (
              stepperItems.map((item, idx) => {
                const isSelected =
                  activeView === 'stage' &&
                  item.kind === 'executed' &&
                  item.stageId === selectedStage?.id;
                const label = item.roundNumber
                  ? `${item.roleName} #${item.roundNumber}`
                  : item.roleName;
                return (
                  <div key={item.key} className="inline-flex items-center gap-1 shrink-0">
                    {idx > 0 ? <ChevronRight className="w-3.5 h-3.5 text-text-muted shrink-0" /> : null}
                    {item.kind === 'executed' && item.stageId ? (
                      <button
                        type="button"
                        data-testid={`drawer-stage-step-${item.stageId}`}
                        data-active={isSelected ? 'true' : 'false'}
                        title={formatRoleWithAssignee(item.roleName, item.assignee)}
                        onClick={() => selectStage(item.stageId!)}
                        className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full border text-[0.74rem] cursor-pointer whitespace-nowrap shrink-0 transition-colors ${
                          isSelected
                            ? 'bg-brand-primary border-brand-primary text-brand-primary-fg font-semibold'
                            : getUnselectedStepClasses(item.displayBadge)
                        }`}
                      >
                        {renderStepperBadgeIcon(item.displayBadge)}
                        <span>{label}</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled
                        title="待执行"
                        data-testid={`drawer-stage-future-${item.roleId}`}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full border border-border-subtle bg-bg-base text-text-muted opacity-45 text-[0.74rem] cursor-not-allowed whitespace-nowrap shrink-0"
                      >
                        <Clock className="w-3 h-3 shrink-0" />
                        <span>{label}</span>
                      </button>
                    )}
                  </div>
                );
              })
            )}
          </div>

          <button
            type="button"
            data-testid="drawer-view-diff-btn"
            onClick={() =>
              openDiffViewerModal({
                projectId: activeProject.id,
                sessionId: activeSessionId,
                reqId: req.id,
              })
            }
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-[0.42rem] border border-border-strong bg-bg-elevated text-text-primary hover:border-brand-primary text-[0.76rem] cursor-pointer whitespace-nowrap shrink-0 transition-colors"
          >
            <FileDiff className="w-3.5 h-3.5 shrink-0" />
            <span>代码 Diff</span>
            {req.diffStats && (req.diffStats.additions > 0 || req.diffStats.deletions > 0) ? (
              <span className="mono text-[0.7rem] text-text-secondary">
                +{req.diffStats.additions} -{req.diffStats.deletions}
              </span>
            ) : null}
            {req.diffViolations.length > 0 ? (
              <span
                title={`发现 ${req.diffViolations.length} 项越界告警`}
                className="w-2 h-2 rounded-full bg-status-danger shrink-0"
              />
            ) : null}
          </button>
        </div>

        {/* Sticky Selected-Stage Header & Quick Document Shortcuts */}
        {activeView === 'stage' && selectedStage ? (
          <div
            data-testid="drawer-stage-header"
            className="rounded-[0.52rem] bg-bg-elevated border border-border-subtle px-3 py-2 flex items-center justify-between gap-2 flex-wrap"
          >
            <div className="flex items-center gap-2 flex-wrap min-w-0 flex-1">
              <RoleBadge
                roleName={selectedStage.roleSnapshot.roleName}
                assignee={selectedStage.roleSnapshot.assignee}
                tone={
                  selectedStage.status === 'done'
                    ? 'success'
                    : selectedStage.status === 'running'
                      ? 'info'
                      : selectedStage.status === 'returned'
                        ? 'warning'
                        : 'neutral'
                }
              />
              {selectedStageStatusMeta ? (
                <span
                  className={`inline-flex items-center px-2 py-0.5 rounded-full text-[0.72rem] font-semibold border whitespace-nowrap shrink-0 ${selectedStageStatusMeta.className}`}
                >
                  {selectedStageStatusMeta.label}
                </span>
              ) : null}
              <span className="px-1.5 py-0.5 rounded-[0.28rem] bg-bg-inset border border-border-subtle text-[0.72rem] text-text-secondary whitespace-nowrap shrink-0">
                {INPUT_SOURCE_LABELS[selectedStage.inputSource]}
              </span>
              {selectedStageDurationText ? (
                <span className="inline-flex items-center gap-1 mono text-[0.72rem] text-text-muted whitespace-nowrap shrink-0">
                  <Clock className="w-3 h-3 shrink-0" />
                  <span>{selectedStageDurationText}</span>
                </span>
              ) : null}
              {selectedStage.roleSnapshot.model ? (
                <span className="mono text-[0.72rem] text-text-muted whitespace-nowrap shrink-0">
                  {selectedStage.roleSnapshot.model}
                </span>
              ) : null}
              {selectedStage.usage && selectedStage.usage.totalTokens > 0 ? (
                <span className="mono text-[0.72rem] text-text-muted whitespace-nowrap shrink-0">
                  {selectedStage.usage.totalTokens.toLocaleString()} tok
                </span>
              ) : null}
            </div>

            <div className="flex items-center gap-1.5 shrink-0 flex-wrap">
              <Button
                size="sm"
                variant="ghost"
                data-testid={`drawer-stage-handoff-${selectedStage.id}`}
                icon={<FileText className="w-3.5 h-3.5" />}
                onClick={() =>
                  openDocumentViewerModal({
                    projectId: activeProject.id,
                    sessionId: activeSessionId,
                    reqId: req.id,
                    stageId: selectedStage.id,
                    source: 'handoff',
                    title: `交接输入 · ${selectedStage.roleSnapshot.roleName}`,
                    format: 'md',
                  })
                }
              >
                查看交接输入
              </Button>
            </div>
          </div>
        ) : null}
      </div>

      {/* Scrollable Stage Workbench / Diff Content */}
      <div
        ref={tabBodyScrollRef}
        onScroll={handleTabBodyScroll}
        data-testid="drawer-tab-scroll-body"
        className="flex-1 min-h-0 overflow-y-auto pr-0.5 flex flex-col gap-3"
      >
        <ErrorBoundary
          key={`${req.id}-${activeView}-${selectedStage?.id ?? 'none'}`}
          compact
          sectionName="需求详情视图"
        >
          {activeView === 'stage' ? (
            selectedStage ? (
              (() => {
                const stageEvents = events.filter((ev) => ev.stageId === selectedStage.id);
                const filteredEvents = stageEvents.filter((ev) => {
                  if (eventFilter === 'command') return ev.eventType === 'command';
                  if (eventFilter === 'file') return ev.eventType === 'file_change';
                  if (eventFilter === 'error') {
                    return (
                      ev.eventType === 'error' ||
                      (ev.eventType === 'command' &&
                        typeof ev.payload.exitCode === 'number' &&
                        ev.payload.exitCode !== 0)
                    );
                  }
                  return true;
                });
                const showAll = showAllEventsForReqId === req.id;
                const visibleEvents =
                  showAll || filteredEvents.length <= 60
                    ? filteredEvents
                    : filteredEvents.slice(-60);
                const hiddenCount = filteredEvents.length - visibleEvents.length;
                const orderedEvents = orderByDirection(visibleEvents, sortOrders.process);
                const fullDocText =
                  selectedStageDoc?.content || selectedStage.outputSummary || '';

                return (
                  <div className="flex flex-col gap-3">
                    {/* Section A: Stage Summary / Live Progress / Active Blocking Controls */}
                    <div data-testid="drawer-stage-summary" className="flex flex-col gap-2.5">
                      {!isViewingCurrentStage && isWaitingUser && req.currentStageId ? (
                        <div className="rounded-[0.52rem] bg-tint-warning/70 border border-status-warning/50 px-3 py-2 flex items-center justify-between gap-2">
                          <span className="text-[0.78rem] font-medium text-text-primary truncate min-w-0">
                            当前需求正在「{req.roleName}」阶段等待你处理
                          </span>
                          <Button
                            size="sm"
                            variant="secondary"
                            onClick={() => selectStage(req.currentStageId!)}
                          >
                            回到当前阶段
                          </Button>
                        </div>
                      ) : null}

                      {isViewingCurrentStage ? renderCurrentStageInteractiveControls() : null}

                      {selectedStage.status === 'running' ? (
                        <div
                          data-testid={`drawer-stage-live-${selectedStage.id}`}
                          className="rounded-[0.55rem] bg-tint-info/60 border border-status-info/40 px-3 py-2.5 flex items-center justify-between gap-2"
                        >
                          <div className="flex items-center gap-2 min-w-0 flex-1">
                            <Loader2 className="w-4 h-4 text-status-info animate-spin shrink-0" />
                            <span className="text-[0.8rem] font-medium text-text-primary truncate min-w-0">
                              {selectedStageLiveActivity?.text ||
                                (isViewingCurrentStage ? req.statusSubInfo : '') ||
                                '正在执行当前阶段任务…'}
                            </span>
                          </div>
                          {selectedStageDurationText ? (
                            <span className="mono text-[0.74rem] font-semibold text-status-info whitespace-nowrap shrink-0">
                              {selectedStageDurationText}
                            </span>
                          ) : null}
                        </div>
                      ) : null}

                      {selectedStageDoc || selectedStage.outputSummary ? (
                        <div className="rounded-[0.75rem] bg-bg-inset border border-border-subtle p-3 flex flex-col gap-2.5">
                          <div className="flex items-center justify-between gap-2 flex-wrap">
                            <span className="text-[0.8rem] font-semibold text-text-primary whitespace-nowrap shrink-0">
                              本阶段交付摘要
                            </span>
                            <div className="flex items-center gap-1 shrink-0">
                              {fullDocText ? (
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  icon={<Copy className="w-3 h-3" />}
                                  onClick={() => {
                                    void navigator.clipboard?.writeText(fullDocText);
                                    pushToast(
                                      'info',
                                      `已复制《${selectedStageDoc?.documentTitle ?? '阶段交付'}》`,
                                    );
                                  }}
                                >
                                  复制文档
                                </Button>
                              ) : null}
                              {selectedStageDoc ? (
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  icon={<Code2 className="w-3 h-3" />}
                                  onClick={() =>
                                    void window.beeclaw.openExternal({
                                      projectId: activeProject.id,
                                      reqId: req.id,
                                      kind: 'stage_doc',
                                      stageId: selectedStage.id,
                                    })
                                  }
                                >
                                  用编辑器打开
                                </Button>
                              ) : null}
                            </div>
                          </div>

                          {selectedStageDoc ? (
                            <ArtifactBlock
                              compact
                              openTestId={`drawer-stage-doc-${selectedStage.id}`}
                              exportTestId={`drawer-stage-export-${selectedStage.id}`}
                              title={selectedStageDoc.documentTitle}
                              subtitle={`${selectedStageDoc.format.toUpperCase()} · 点击阅读完整交付文档`}
                              onOpen={() =>
                                openDocumentViewerModal({
                                  projectId: activeProject.id,
                                  sessionId: activeSessionId,
                                  reqId: req.id,
                                  stageId: selectedStage.id,
                                  source: 'deliverable',
                                  title: selectedStageDoc.documentTitle,
                                  format: selectedStageDoc.format,
                                })
                              }
                              onExport={() =>
                                void handleExportStageDocument(
                                  selectedStage.id,
                                  selectedStageDoc.format,
                                )
                              }
                              exporting={exportingStageId === selectedStage.id}
                            />
                          ) : null}

                          {selectedStage.outputSummary ? (
                            <div className="text-[0.8rem] text-text-secondary whitespace-pre-wrap break-words [overflow-wrap:anywhere] min-w-0">
                              {selectedStage.outputSummary}
                            </div>
                          ) : null}

                          {selectedStageDoc?.verdict ? (
                            <div
                              className={`rounded-[0.42rem] border px-2.5 py-1.5 text-[0.78rem] ${
                                selectedStageDoc.verdict === 'pass'
                                  ? 'bg-tint-success border-status-success/40 text-status-success'
                                  : selectedStageDoc.verdict === 'design_revision_needed'
                                    ? 'bg-tint-danger border-status-danger/40 text-status-danger'
                                    : 'bg-tint-warning border-status-warning/40 text-status-warning'
                              }`}
                            >
                              审查结论：
                              {selectedStageDoc.verdict === 'pass'
                                ? '通过'
                                : selectedStageDoc.verdict === 'changes_requested'
                                  ? '要求修改'
                                  : '需要重新修订方案'}
                            </div>
                          ) : null}

                          {selectedStageDoc?.findings && selectedStageDoc.findings.length > 0 ? (
                            <div className="rounded-[0.42rem] bg-bg-elevated border border-border-subtle p-2.5 flex flex-col gap-1.5">
                              <div className="text-[0.76rem] font-semibold text-text-primary">
                                审查问题 ({selectedStageDoc.findings.length})
                              </div>
                              {selectedStageDoc.findings.map((finding, findingIndex) => (
                                <div
                                  key={`${selectedStage.id}-finding-${findingIndex}`}
                                  className="text-[0.76rem] text-text-secondary"
                                >
                                  <span className="font-semibold text-status-warning">
                                    {finding.severity}
                                  </span>
                                  {finding.file
                                    ? ` · ${finding.file}${finding.line ? `:${finding.line}` : ''}`
                                    : ''}
                                  {' · '}
                                  {finding.message}
                                  {finding.suggestion ? ` · 建议：${finding.suggestion}` : ''}
                                </div>
                              ))}
                            </div>
                          ) : null}

                          {selectedStageDoc && selectedStageDoc.filesTouched.length > 0 ? (
                            <div className="flex items-center gap-1.5 flex-wrap text-[0.72rem] text-text-muted">
                              <span>关联文件：</span>
                              {selectedStageDoc.filesTouched.slice(0, 12).map((fp) => (
                                <span
                                  key={fp}
                                  className="mono px-1.5 py-0.5 rounded-[0.28rem] bg-bg-elevated border border-border-subtle text-text-secondary"
                                >
                                  {fp}
                                </span>
                              ))}
                              {selectedStageDoc.filesTouched.length > 12 ? (
                                <span>等共 {selectedStageDoc.filesTouched.length} 个</span>
                              ) : null}
                            </div>
                          ) : null}
                        </div>
                      ) : null}

                      {selectedStage.stageIndex === 0 && req.sourceUserText ? (
                        <CollapsibleBlock
                          title="原始用户需求"
                          badge={
                            req.sourceMessageId ? (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void focusMessage(
                                    activeProject.id,
                                    activeSessionId,
                                    req.sourceMessageId!,
                                  );
                                }}
                                className="text-[0.72rem] text-brand-primary hover:underline cursor-pointer whitespace-nowrap shrink-0"
                              >
                                在对话中定位
                              </button>
                            ) : null
                          }
                        >
                          <div className="whitespace-pre-wrap break-words [overflow-wrap:anywhere] min-w-0 text-[0.78rem] text-text-primary">
                            {req.sourceUserText}
                          </div>
                        </CollapsibleBlock>
                      ) : null}
                    </div>

                    {/* Section B: Stage-Scoped Execution Timeline */}
                    <div
                      data-testid="drawer-tab-process"
                      className="rounded-[0.55rem] bg-bg-inset border border-border-subtle p-3 flex flex-col gap-2.5"
                    >
                      <div className="flex items-center justify-between gap-2 flex-wrap">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="text-[0.78rem] font-semibold text-text-primary mr-1 whitespace-nowrap shrink-0">
                            本阶段执行过程
                          </span>
                          {(
                            [
                              { id: 'all', label: '全部' },
                              { id: 'command', label: '命令' },
                              { id: 'file', label: '文件' },
                              { id: 'error', label: '错误' },
                            ] as const
                          ).map((pill) => (
                            <button
                              key={pill.id}
                              type="button"
                              onClick={() => setEventFilter(pill.id)}
                              className={`px-2 py-0.5 rounded-full text-[0.74rem] border cursor-pointer whitespace-nowrap shrink-0 ${
                                eventFilter === pill.id
                                  ? 'bg-tint-primary border-brand-primary text-brand-primary font-semibold'
                                  : 'bg-bg-elevated border-border-subtle text-text-secondary hover:text-text-primary'
                              }`}
                            >
                              {pill.label}
                            </button>
                          ))}
                        </div>
                        <div className="flex items-center gap-1.5">
                          {hiddenCount > 0 ? (
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => setShowAllEventsForReqId(req.id)}
                            >
                              展开更早 {hiddenCount} 条记录
                            </Button>
                          ) : null}
                          {renderSortToggleButton('process', 'drawer-sort-toggle-process')}
                        </div>
                      </div>

                      {orderedEvents.length === 0 ? (
                        <div className="rounded-[0.45rem] bg-bg-elevated border border-border-subtle p-4 text-center text-[0.8rem] text-text-muted">
                          {stageEvents.length === 0
                            ? '当前阶段暂无过程记录'
                            : '当前筛选条件下暂无匹配记录'}
                        </div>
                      ) : (
                        orderedEvents.map((ev) => {
                          if (ev.eventType === 'thinking') {
                            return (
                              <CollapsibleBlock key={ev.id} title="思考过程">
                                <div className="whitespace-pre-wrap break-words [overflow-wrap:anywhere] min-w-0">
                                  {String(ev.payload.text ?? '')}
                                </div>
                              </CollapsibleBlock>
                            );
                          }
                          if (ev.eventType === 'command') {
                            const exitCode = ev.payload.exitCode;
                            const failed = typeof exitCode === 'number' && exitCode !== 0;
                            return (
                              <CollapsibleBlock
                                key={ev.id}
                                tone={failed ? 'danger' : 'neutral'}
                                title={`$ ${String(ev.payload.command ?? '')}`}
                                badge={
                                  typeof exitCode === 'number' ? (
                                    <span
                                      className={`mono text-[0.72rem] font-bold ${
                                        failed ? 'text-status-danger' : 'text-status-success'
                                      }`}
                                    >
                                      exit {exitCode}
                                    </span>
                                  ) : null
                                }
                              >
                                <pre className="mono m-0 whitespace-pre-wrap break-words [overflow-wrap:anywhere] min-w-0 text-[0.76rem]">
                                  {String(ev.payload.output ?? '')}
                                </pre>
                              </CollapsibleBlock>
                            );
                          }
                          if (ev.eventType === 'file_change') {
                            return (
                              <div
                                key={ev.id}
                                className="rounded-[0.4rem] bg-bg-elevated border border-border-subtle px-2.5 py-1.5 text-[0.78rem] flex items-center justify-between gap-2"
                              >
                                <span className="mono text-text-primary truncate min-w-0">
                                  {String(ev.payload.path ?? ev.payload.filePath ?? '文件变更')}
                                </span>
                                {ev.payload.kind || ev.payload.action ? (
                                  <span className="text-[0.72rem] text-text-muted whitespace-nowrap shrink-0">
                                    {String(ev.payload.kind ?? ev.payload.action)}
                                  </span>
                                ) : null}
                              </div>
                            );
                          }
                          if (ev.eventType === 'message') {
                            return (
                              <MarkdownView key={ev.id} content={String(ev.payload.text ?? '')} />
                            );
                          }
                          if (ev.eventType === 'direct_input') {
                            return (
                              <div
                                key={ev.id}
                                className="rounded-[0.42rem] bg-tint-primary/60 border border-brand-primary/40 px-2.5 py-1.5 text-[0.8rem] text-text-primary"
                              >
                                <span className="font-bold text-brand-primary">
                                  {String(ev.payload.label ?? '输入来源')}：
                                </span>
                                <span>{String(ev.payload.message ?? '')}</span>
                              </div>
                            );
                          }
                          if (ev.eventType === 'error') {
                            return (
                              <div
                                key={ev.id}
                                className="rounded-[0.42rem] bg-tint-danger border border-status-danger px-2.5 py-1.5 text-[0.8rem] text-status-danger"
                              >
                                {String(ev.payload.message ?? ERROR_CODES.ERR_INTERNAL)}
                              </div>
                            );
                          }
                          return null;
                        })
                      )}

                      {showJumpToLatest ? (
                        <div className="sticky bottom-2 flex justify-end pointer-events-none">
                          <Button
                            size="sm"
                            variant="secondary"
                            className="pointer-events-auto shadow-[var(--shadow-popover)]"
                            icon={
                              sortOrders.process === 'desc' ? (
                                <ArrowUp className="w-3.5 h-3.5" />
                              ) : (
                                <ArrowDown className="w-3.5 h-3.5" />
                              )
                            }
                            onClick={() => {
                              pinnedToLatestRef.current = true;
                              setShowJumpToLatest(false);
                              if (tabBodyScrollRef.current) {
                                tabBodyScrollRef.current.scrollTop =
                                  sortOrders.process === 'desc'
                                    ? 0
                                    : tabBodyScrollRef.current.scrollHeight;
                              }
                            }}
                          >
                            回到最新
                          </Button>
                        </div>
                      ) : null}
                    </div>
                  </div>
                );
              })()
            ) : (
              <div className="rounded-[0.55rem] bg-bg-inset border border-border-subtle p-4 text-center text-[0.8rem] text-text-muted">
                正在加载阶段信息…
              </div>
            )
          ) : (
            <div data-testid="drawer-tab-diff" className="flex flex-col gap-2.5">
              {req.status === 'review' && req.reviewKind === 'final' ? (
                <div className="rounded-[0.55rem] bg-bg-elevated border border-border-subtle px-3 py-2 flex items-center justify-between gap-2 flex-wrap">
                  <span className="text-[0.78rem] font-semibold text-text-secondary">
                    最终代码验收操作
                  </span>
                  <div className="flex items-center gap-2 flex-wrap">
                    {renderFinalReviewButtons()}
                    <Button
                      size="sm"
                      variant="warning"
                      disabled={busyAction !== null}
                      onClick={() => {
                        if (req.currentStageId) {
                          selectStage(req.currentStageId);
                        } else {
                          void setActiveView(activeProject.id, activeSessionId, 'stage');
                        }
                        openDirectForm('rework');
                      }}
                    >
                      要求返工
                    </Button>
                  </div>
                </div>
              ) : null}
              {req.diffViolations.length > 0 ? (
                <DrawerAlertBanner
                  variant="diff_violation"
                  count={req.diffViolations.length}
                  firstTarget={req.diffViolations[0].target}
                  onLocate={(target) =>
                    void jumpToViolation(activeProject.id, activeSessionId, target)
                  }
                />
              ) : null}
              <DiffViewer
                summary={diffSummary}
                selectedFile={selectedDiffFile}
                fileContent={diffFileContent}
                diffMode={diffMode}
                theme={resolvedTheme}
                sortOrder={sortOrders.diff}
                onToggleSortOrder={() => handleToggleSortOrder('diff')}
                onSelectFile={(filePath) =>
                  void loadDiffFile(activeProject.id, activeSessionId, req.id, filePath)
                }
                onChangeMode={setDiffMode}
                onOpenExternal={() =>
                  void window.beeclaw.openExternal({
                    projectId: activeProject.id,
                    reqId: req.id,
                    kind: 'editor',
                  })
                }
              />
            </div>
          )}
        </ErrorBoundary>
      </div>

      <ConfirmDialog
        open={stopConfirmOpen}
        onOpenChange={setStopConfirmOpen}
        title={`确认停止需求 #${req.id}？`}
        description="停止后当前需求不可恢复继续执行（如需继续须新建需求）；已创建的 worktree 与分支文件保留在本地。"
        confirmLabel="确认停止"
        confirmVariant="danger"
        loading={busyAction === 'stop'}
        onConfirm={() => {
          void runAction('stop', async () => {
            await stopRequirement(activeProject.id, activeSessionId, req.id);
            setStopConfirmOpen(false);
          });
        }}
      >
        {req.status === 'running'
          ? (() => {
              const latestCmd = [...events].reverse().find((ev) => ev.eventType === 'command');
              const cmdText = latestCmd ? String(latestCmd.payload.command ?? '').trim() : '';
              return (
                <div className="rounded-[0.45rem] bg-bg-inset border border-border-subtle p-2.5 text-[0.78rem] text-text-secondary flex flex-col gap-1">
                  <div>
                    当前正在执行：
                    <span className="font-semibold text-text-primary">
                      {formatRoleWithAssignee(req.roleName, req.assignee)}
                    </span>
                  </div>
                  {cmdText ? (
                    <div className="mono text-[0.74rem] text-text-muted truncate">
                      最近命令：$ {cmdText}
                    </div>
                  ) : null}
                </div>
              );
            })()
          : null}
      </ConfirmDialog>
    </>
  );

  if (embedded) {
    return (
      <div
        data-testid="requirement-drawer"
        className="flex-1 min-h-0 overflow-y-auto p-4 flex flex-col gap-3"
      >
        {innerContent}
      </div>
    );
  }

  return (
    <Drawer open={true} wide={activeView === 'diff'}>
      {innerContent}
    </Drawer>
  );
}
