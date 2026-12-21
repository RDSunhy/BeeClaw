import { useState } from 'react';
import {
  Activity,
  PanelLeft,
  PanelRight,
  PauseCircle,
  PlayCircle,
  RefreshCw,
} from 'lucide-react';
import { ENGINE_LABELS } from '@shared/constants';
import { Button } from '@renderer/components/ui/Button';
import { Popover } from '@renderer/components/ui/Popover';
import { RoleBadge } from '@renderer/components/ui/RoleBadge';
import { StatusPill } from '@renderer/components/ui/StatusPill';
import { useChatStore } from '@renderer/stores/use-chat-store';
import { useDrawerStore } from '@renderer/stores/use-drawer-store';
import { useOverlayStore } from '@renderer/stores/use-overlay-store';
import { useSettingsStore } from '@renderer/stores/use-settings-store';
import { useTaskStore } from '@renderer/stores/use-task-store';
import { useWorkspaceStore } from '@renderer/stores/use-workspace-store';
import { formatTopbarUsageLabel } from '@renderer/utils/ux-helpers';

export function Topbar() {
  const activeProject = useWorkspaceStore((s) => s.activeProject);
  const engineHealth = useWorkspaceStore((s) => s.engineHealth);
  const capsule = useWorkspaceStore((s) => s.capsule);
  const usage = useWorkspaceStore((s) => s.usage);
  const refreshUsage = useWorkspaceStore((s) => s.refreshUsage);

  const settings = useSettingsStore((s) => s.settings);
  const roles = useSettingsStore((s) => s.roles);
  const openSettings = useSettingsStore((s) => s.openSettings);

  const sessions = useChatStore((s) => s.sessions);
  const activeSessionId = useChatStore((s) => s.activeSessionId);
  const selectSession = useChatStore((s) => s.selectSession);

  const projectRequirements = useTaskStore((s) => s.projectRequirements);
  const requirementsBySession = useTaskStore((s) => s.requirementsBySession);
  const taskPanelCollapsed = useTaskStore((s) => s.taskPanelCollapsed);
  const sidebarCollapsed = useTaskStore((s) => s.sidebarCollapsed);
  const toggleSidebar = useTaskStore((s) => s.toggleSidebar);
  const toggleTaskPanel = useTaskStore((s) => s.toggleTaskPanel);
  const pauseAll = useTaskStore((s) => s.pauseAll);
  const resumeAll = useTaskStore((s) => s.resumeAll);

  const openReqId = useDrawerStore((s) => s.openReqId);
  const openDrawer = useDrawerStore((s) => s.openDrawer);
  const closeDrawer = useDrawerStore((s) => s.closeDrawer);

  const capsuleOpen = useOverlayStore((s) => s.capsuleOpen);
  const setCapsuleOpen = useOverlayStore((s) => s.setCapsuleOpen);
  const usagePopoverOpen = useOverlayStore((s) => s.usagePopoverOpen);
  const setUsagePopoverOpen = useOverlayStore((s) => s.setUsagePopoverOpen);
  const [busyGlobal, setBusyGlobal] = useState(false);
  const [capsuleFilter, setCapsuleFilter] = useState<'all' | 'need_you' | 'abnormal'>('all');

  const activeSession = sessions.find((s) => s.id === activeSessionId) ?? null;
  const sessionReqs = activeSessionId ? (requirementsBySession[activeSessionId] ?? []) : [];
  const sessionNeedYouCount = sessionReqs.filter((r) =>
    ['blocked', 'failed', 'interrupted', 'decision', 'review'].includes(r.status),
  ).length;

  const needYouCount = projectRequirements.filter((r) =>
    ['blocked', 'failed', 'interrupted', 'decision', 'review'].includes(r.status),
  ).length;
  const abnormalCount = projectRequirements.filter(
    (r) =>
      r.status === 'blocked' ||
      r.status === 'failed' ||
      r.status === 'interrupted' ||
      (r.status === 'decision' && r.pendingInteractionType === 'guardrail'),
  ).length;

  const filteredCapsuleReqs = projectRequirements.filter((r) => {
    if (capsuleFilter === 'need_you') {
      return ['blocked', 'failed', 'interrupted', 'decision', 'review'].includes(r.status);
    }
    if (capsuleFilter === 'abnormal') {
      return (
        r.status === 'blocked' ||
        r.status === 'failed' ||
        r.status === 'interrupted' ||
        (r.status === 'decision' && r.pendingInteractionType === 'guardrail')
      );
    }
    return true;
  });

  const enabledProjectRoles = activeProject
    ? roles.filter((r) => r.enabled && activeProject.enabledRoleIds.includes(r.id))
    : [];

  const routerEngineLabel = ENGINE_LABELS[settings.routerEngine];
  const routerReady = Boolean(engineHealth?.routerReady);
  const isWorkbenchOpen = !taskPanelCollapsed || openReqId !== null;
  const usageLabel = formatTopbarUsageLabel(usage);

  async function handlePauseAll() {
    if (!activeProject) return;
    setBusyGlobal(true);
    try {
      await pauseAll(activeProject.id);
    } finally {
      setBusyGlobal(false);
    }
  }

  async function handleResumeAll() {
    if (!activeProject) return;
    setBusyGlobal(true);
    try {
      await resumeAll(activeProject.id);
    } finally {
      setBusyGlobal(false);
    }
  }

  function handleToggleWorkbench() {
    if (openReqId !== null) {
      closeDrawer();
      return;
    }
    toggleTaskPanel();
  }

  return (
    <header
      data-testid="topbar"
      className="h-[3.1rem] shrink-0 bg-bg-canvas border-b border-border-subtle px-4 flex items-center justify-between gap-3"
    >
      {/* Left: Sidebar Toggle + Session Title + Repo/Branch Badge + D50 Missing Role Alert */}
      <div className="flex items-center gap-2 min-w-0 flex-1">
        <button
          type="button"
          data-testid="sidebar-toggle-btn"
          title={sidebarCollapsed ? '展开左侧边栏' : '收起左侧边栏'}
          aria-label="切换左侧边栏"
          onClick={toggleSidebar}
          className="p-1.5 rounded-[0.45rem] text-text-muted hover:text-text-primary hover:bg-bg-hover cursor-pointer shrink-0 transition-colors"
        >
          <PanelLeft className="w-4 h-4" />
        </button>

        <h1 className="m-0 text-[0.88rem] font-semibold text-text-primary truncate min-w-0">
          {activeSession?.title ?? 'BeeClaw 工作台'}
        </h1>

        {activeProject ? (
          <span className="hidden md:inline-flex items-center px-2 py-0.5 rounded-full bg-bg-inset border border-border-subtle text-[0.71rem] text-text-muted mono whitespace-nowrap shrink-0 max-w-[14rem] truncate">
            {activeProject.name} · {activeProject.baseBranch}
          </span>
        ) : null}

        {enabledProjectRoles.length === 0 ? (
          <button
            type="button"
            data-testid="topbar-roles-btn"
            onClick={() => openSettings(activeProject ? 'project-basic' : 'roles')}
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-tint-warning border border-status-warning/40 text-status-warning text-[0.72rem] font-medium whitespace-nowrap shrink-0 cursor-pointer"
          >
            角色: 0（未配置）
          </button>
        ) : null}
      </div>

      {/* Right: 3 Low-Noise Widget Groups Separated by Hairline Dividers */}
      <div className="flex items-center gap-1.5 shrink-0">
        {/* Group 1: Engine / Router & Usage */}
        <button
          type="button"
          data-testid="topbar-router-btn"
          onClick={() => openSettings('router')}
          title={routerReady ? '配置引擎与 Router' : 'Router 未配置，点击前往设置'}
          className={`inline-flex items-center gap-1.5 px-2 py-1 rounded-[0.45rem] text-[0.76rem] font-medium whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
            routerReady
              ? 'text-text-secondary hover:text-text-primary hover:bg-bg-hover'
              : 'bg-tint-danger text-status-danger border border-status-danger/35'
          }`}
        >
          <span>
            {routerReady
              ? `${routerEngineLabel} · ${settings.routerModel || settings.routerNickname || 'Router'}`
              : 'Router: 未配置'}
          </span>
        </button>

        <Popover
          open={usagePopoverOpen}
          onOpenChange={(open) => {
            setUsagePopoverOpen(open);
            if (open) {
              void refreshUsage();
            }
          }}
          widthClass="w-[23rem]"
          trigger={
            <button
              type="button"
              data-testid="topbar-usage-capsule"
              title={`当前会话累计 ${usage.sessionTotalTokens.toLocaleString()} tokens · 点击查看用量与额度明细`}
              className="inline-flex items-center gap-1 px-2 py-1 rounded-[0.45rem] text-[0.76rem] text-text-secondary hover:text-text-primary hover:bg-bg-hover whitespace-nowrap shrink-0 cursor-pointer transition-colors"
            >
              <span className="mono">{usageLabel.primary}</span>
              {usageLabel.secondary ? (
                <span className="text-text-muted text-[0.72rem]">{usageLabel.secondary}</span>
              ) : null}
            </button>
          }
        >
          <div className="flex flex-col gap-2.5 text-[0.8rem]">
            <div className="flex items-center justify-between">
              <span className="font-bold text-text-primary">用量与订阅额度</span>
              <Button
                size="sm"
                variant="ghost"
                icon={<RefreshCw className="w-3 h-3" />}
                onClick={() => void refreshUsage()}
              >
                刷新用量
              </Button>
            </div>
            <div className="rounded-[0.5rem] bg-bg-inset border border-border-subtle p-2 text-[0.76rem] text-text-secondary">
              {usage.quotaReadable && usage.quotaPercent !== null ? (
                <div>订阅窗口剩余额度：{usage.quotaPercent}%</div>
              ) : (
                <div>当前引擎/模型暂不提供订阅窗口额度查询</div>
              )}
            </div>
            <div className="flex flex-col gap-1.5">
              <div className="flex justify-between text-text-secondary">
                <span>当前会话累计 Token</span>
                <span
                  data-testid="usage-session-total-tokens"
                  className="mono font-semibold text-text-primary"
                >
                  {usage.sessionTotalTokens.toLocaleString()}
                </span>
              </div>
              <div className="flex justify-between text-[0.76rem] text-text-secondary pt-1 border-t border-border-subtle/70">
                <span>当前会话 Router Token</span>
                <span data-testid="usage-router-tokens" className="mono shrink-0">
                  {usage.routerTokens.toLocaleString()}
                </span>
              </div>
              <div className="flex flex-col gap-1 pt-1 border-t border-border-subtle/70">
                <span className="text-[0.72rem] text-text-muted">各需求 Token 明细</span>
                {usage.requirementTokens.length > 0 ? (
                  usage.requirementTokens.map((item) => (
                    <div
                      key={item.requirementId}
                      className="flex justify-between gap-2 text-[0.76rem] text-text-muted min-w-0"
                    >
                      <span className="truncate min-w-0">
                        #{item.requirementId} {item.title}
                      </span>
                      <span className="mono shrink-0">{item.totalTokens.toLocaleString()}</span>
                    </div>
                  ))
                ) : (
                  <div className="text-[0.74rem] text-text-muted">当前会话暂无需求消耗</div>
                )}
              </div>
            </div>
            <div className="pt-1 border-t border-border-subtle flex justify-end">
              <Button
                size="sm"
                variant="secondary"
                onClick={() => {
                  setUsagePopoverOpen(false);
                  openSettings('router');
                }}
              >
                引擎与 Router 设置
              </Button>
            </div>
          </div>
        </Popover>

        <span aria-hidden="true" className="w-px h-3.5 bg-border-subtle mx-0.5 shrink-0" />

        {/* Group 2: Concurrency Capsule & One-Click Pause/Resume */}
        <Popover
          open={capsuleOpen}
          onOpenChange={setCapsuleOpen}
          widthClass="w-[27rem]"
          trigger={
            <button
              type="button"
              data-testid="topbar-status-capsule"
              className="inline-flex items-center gap-1.5 px-2 py-1 rounded-[0.45rem] text-[0.76rem] font-medium text-text-secondary hover:text-text-primary hover:bg-bg-hover whitespace-nowrap shrink-0 cursor-pointer transition-colors"
            >
              <Activity className="w-3.5 h-3.5 text-brand-primary shrink-0" />
              <span className="mono">
                {capsule.runningCount}/{capsule.maxConcurrency}
              </span>
              {capsule.needYouCount > 0 ? (
                <span className="text-status-warning font-semibold">
                  · 待你 {capsule.needYouCount}
                </span>
              ) : null}
              {capsule.queuedCount > 0 ? (
                <span className="text-text-muted">· 排队 {capsule.queuedCount}</span>
              ) : null}
            </button>
          }
        >
          <div className="flex flex-col gap-2.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[0.84rem] font-bold text-text-primary">
                当前项目全局需求总览
              </span>
              <div className="flex items-center gap-1.5">
                <Button
                  size="sm"
                  variant="warning"
                  loading={busyGlobal}
                  disabled={!activeProject}
                  icon={<PauseCircle className="w-3.5 h-3.5" />}
                  onClick={() => void handlePauseAll()}
                >
                  暂停全部
                </Button>
                <Button
                  size="sm"
                  variant="success"
                  loading={busyGlobal}
                  disabled={!activeProject || capsule.pausedCount === 0}
                  icon={<PlayCircle className="w-3.5 h-3.5" />}
                  onClick={() => void handleResumeAll()}
                >
                  恢复全部
                </Button>
              </div>
            </div>

            <div className="flex items-center gap-1.5">
              {(
                [
                  { id: 'all', label: `全部 (${projectRequirements.length})` },
                  { id: 'need_you', label: `需要你 (${needYouCount})` },
                  { id: 'abnormal', label: `异常 (${abnormalCount})` },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setCapsuleFilter(tab.id)}
                  className={`px-2 py-0.5 rounded-full text-[0.72rem] border cursor-pointer ${
                    capsuleFilter === tab.id
                      ? 'bg-brand-primary-tint border-brand-primary/40 text-brand-primary font-semibold'
                      : 'bg-bg-inset border-border-subtle text-text-secondary hover:text-text-primary'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            {filteredCapsuleReqs.length === 0 ? (
              <div className="text-[0.8rem] text-text-muted py-2">
                {projectRequirements.length === 0 ? '当前项目暂无需求记录' : '该筛选下暂无需求'}
              </div>
            ) : (
              <div className="flex flex-col gap-1.5 max-h-[18rem] overflow-y-auto">
                {filteredCapsuleReqs.map((req) => {
                  const sess = sessions.find((s) => s.id === req.sessionId);
                  return (
                    <button
                      key={req.id}
                      type="button"
                      onClick={() => {
                        setCapsuleOpen(false);
                        if (activeProject) {
                          void selectSession(activeProject.id, req.sessionId).then(() =>
                            openDrawer(activeProject.id, req.sessionId, req.id),
                          );
                        }
                      }}
                      className="w-full text-left rounded-[0.5rem] bg-bg-inset border border-border-subtle hover:border-border-strong px-2.5 py-1.5 flex items-center justify-between gap-2 cursor-pointer"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 text-[0.8rem] font-semibold">
                          <span className="mono text-brand-primary">#{req.id}</span>
                          <span className="truncate">{req.title}</span>
                        </div>
                        <div className="text-[0.72rem] text-text-muted truncate">
                          会话：{sess?.title ?? req.sessionId}
                        </div>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        <RoleBadge roleName={req.roleName} assignee={req.assignee} />
                        <StatusPill
                          status={req.status}
                          reviewKind={req.reviewKind}
                          pendingInteractionType={req.pendingInteractionType}
                        />
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </Popover>

        <span aria-hidden="true" className="w-px h-3.5 bg-border-subtle mx-0.5 shrink-0" />

        {/* Group 3: Unified Right Task Workbench Toggle */}
        <button
          type="button"
          data-testid="topbar-workbench-toggle"
          onClick={handleToggleWorkbench}
          className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-[0.5rem] border text-[0.76rem] font-medium whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
            isWorkbenchOpen
              ? 'bg-bg-active border-border-strong text-text-primary'
              : 'bg-bg-surface border-border-subtle text-text-secondary hover:text-text-primary hover:bg-bg-hover'
          }`}
        >
          <PanelRight className="w-3.5 h-3.5 shrink-0" />
          <span>任务 · {sessionReqs.length}</span>
          {sessionNeedYouCount > 0 ? (
            <span className="w-1.5 h-1.5 rounded-full bg-status-warning shrink-0" />
          ) : null}
        </button>
      </div>
    </header>
  );
}
