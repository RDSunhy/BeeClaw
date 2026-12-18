import { useEffect, useState } from 'react';
import { ChevronDown, ChevronRight, PlayCircle } from 'lucide-react';
import { DrawerAlertBanner } from '@renderer/components/cards/DrawerAlertBanner';
import { RestartRecoveryBanner } from '@renderer/components/cards/RestartRecoveryBanner';
import { TaskStatusCard } from '@renderer/components/cards/TaskStatusCard';
import { Button } from '@renderer/components/ui/Button';
import { PanelBanner } from '@renderer/components/ui/PanelBanner';
import { useChatStore } from '@renderer/stores/use-chat-store';
import { useDrawerStore } from '@renderer/stores/use-drawer-store';
import { useSettingsStore } from '@renderer/stores/use-settings-store';
import { groupRequirements, useTaskStore } from '@renderer/stores/use-task-store';
import { useWorkspaceStore } from '@renderer/stores/use-workspace-store';

export function TaskListBody() {
  const activeProject = useWorkspaceStore((s) => s.activeProject);
  const restartInterruptedCount = useWorkspaceStore((s) => s.restartInterruptedCount);
  const restartBannerDismissed = useWorkspaceStore((s) => s.restartBannerDismissed);
  const dismissRestartBanner = useWorkspaceStore((s) => s.dismissRestartBanner);
  const completedWorktreeCount = useWorkspaceStore((s) => s.completedWorktreeCount);
  const worktreeCleanupDismissed = useWorkspaceStore((s) => s.worktreeCleanupDismissed);
  const dismissWorktreeCleanup = useWorkspaceStore((s) => s.dismissWorktreeCleanup);

  const settings = useSettingsStore((s) => s.settings);
  const openSettings = useSettingsStore((s) => s.openSettings);

  const activeSessionId = useChatStore((s) => s.activeSessionId);
  const requirementsBySession = useTaskStore((s) => s.requirementsBySession);
  const completedGroupExpanded = useTaskStore((s) => s.completedGroupExpanded);
  const toggleCompletedExpanded = useTaskStore((s) => s.toggleCompletedExpanded);
  const pinRequirement = useTaskStore((s) => s.pinRequirement);
  const submitDecision = useTaskStore((s) => s.submitDecision);
  const resumeAll = useTaskStore((s) => s.resumeAll);
  const recoverInterrupted = useTaskStore((s) => s.recoverInterrupted);

  const openDrawer = useDrawerStore((s) => s.openDrawer);

  const sessionReqs = activeSessionId ? (requirementsBySession[activeSessionId] ?? []) : [];
  const grouped = groupRequirements(sessionReqs);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const runningCount = grouped.running.length;

  useEffect(() => {
    if (runningCount === 0) return;
    const immediate = window.setTimeout(() => {
      setNowMs(Date.now());
    }, 0);
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 15_000);
    return () => {
      window.clearTimeout(immediate);
      window.clearInterval(timer);
    };
  }, [runningCount]);

  return (
    <div className="flex flex-col gap-3 flex-1 min-h-0">

      {/* CARD-08 Restart recovery banner */}
      {!restartBannerDismissed && activeProject && restartInterruptedCount > 0 ? (
        <RestartRecoveryBanner
          count={restartInterruptedCount}
          onRecoverAll={() => void recoverInterrupted(activeProject.id)}
          onDismiss={dismissRestartBanner}
        />
      ) : null}

      {/* Paused banner if session has paused requirements */}
      {grouped.paused.length > 0 && activeProject ? (
        <PanelBanner
          tone="warning"
          actions={
            <Button
              size="sm"
              variant="warning"
              icon={<PlayCircle className="w-3.5 h-3.5" />}
              onClick={() => void resumeAll(activeProject.id)}
            >
              恢复全部
            </Button>
          }
        >
          <span>{grouped.paused.length} 个任务已暂停</span>
        </PanelBanner>
      ) : null}

      {sessionReqs.length === 0 ? (
        <div className="my-auto text-center text-[0.82rem] text-text-muted py-8">
          当前会话暂无派发需求
        </div>
      ) : (
        <div className="flex flex-col gap-3">
          {/* 1. 需要你 */}
          {grouped.needYou.length > 0 ? (
            <section data-testid="group-need-you" className="flex flex-col gap-1.5">
              <div className="text-[0.78rem] font-bold text-status-warning flex items-center justify-between gap-1.5">
                <span>● 需要你 ({grouped.needYou.length})</span>
                <span className="text-[0.7rem] font-normal text-text-muted">
                  高危 → 异常 → 决策 → 验收
                </span>
              </div>
              {grouped.needYou.map((req) => (
                <TaskStatusCard
                  key={req.id}
                  requirement={req}
                  onOpen={() => {
                    if (activeProject && activeSessionId) {
                      void openDrawer(activeProject.id, activeSessionId, req.id);
                    }
                  }}
                  onSubmitDecision={
                    req.status === 'decision' &&
                    req.pendingInteractionType === 'decision' &&
                    activeProject &&
                    activeSessionId &&
                    req.currentStageId &&
                    req.pendingInteractionId
                      ? async (answer, remember) => {
                          await submitDecision({
                            projectId: activeProject.id,
                            sessionId: activeSessionId,
                            reqId: req.id,
                            stageId: req.currentStageId!,
                            interactionId: req.pendingInteractionId!,
                            answer,
                            remember,
                          });
                        }
                      : undefined
                  }
                />
              ))}
            </section>
          ) : null}

          {/* 2. 进行中 */}
          {grouped.running.length > 0 ? (
            <section data-testid="group-running" className="flex flex-col gap-1.5">
              <div className="text-[0.78rem] font-bold text-status-info">
                ● 进行中 ({grouped.running.length})
              </div>
              {grouped.running.map((req) => (
                <TaskStatusCard
                  key={req.id}
                  requirement={req}
                  nowMs={nowMs}
                  onOpen={() => {
                    if (activeProject && activeSessionId) {
                      void openDrawer(activeProject.id, activeSessionId, req.id);
                    }
                  }}
                />
              ))}
            </section>
          ) : null}

          {/* 3. 排队中 */}
          {grouped.queued.length > 0 ? (
            <section data-testid="group-queued" className="flex flex-col gap-1.5">
              <div className="text-[0.78rem] font-bold text-text-secondary">
                ● 排队中 ({grouped.queued.length})
              </div>
              {grouped.queued.map((req, index) => (
                <TaskStatusCard
                  key={req.id}
                  requirement={req}
                  queuePosition={index + 1}
                  onOpen={() => {
                    if (activeProject && activeSessionId) {
                      void openDrawer(activeProject.id, activeSessionId, req.id);
                    }
                  }}
                  onPin={() => {
                    if (activeProject && activeSessionId) {
                      void pinRequirement(activeProject.id, activeSessionId, req.id);
                    }
                  }}
                />
              ))}
            </section>
          ) : null}

          {/* 4. 已暂停 */}
          {grouped.paused.length > 0 ? (
            <section data-testid="group-paused" className="flex flex-col gap-1.5">
              <div className="text-[0.78rem] font-bold text-text-muted">
                ⏸ 已暂停 ({grouped.paused.length})
              </div>
              {grouped.paused.map((req) => (
                <TaskStatusCard
                  key={req.id}
                  requirement={req}
                  onOpen={() => {
                    if (activeProject && activeSessionId) {
                      void openDrawer(activeProject.id, activeSessionId, req.id);
                    }
                  }}
                />
              ))}
            </section>
          ) : null}

          {/* 5. 已完成 (折叠) */}
          {grouped.completed.length > 0 ? (
            <section data-testid="group-completed" className="flex flex-col gap-1.5">
              <button
                type="button"
                onClick={toggleCompletedExpanded}
                className="flex items-center gap-1 text-[0.78rem] font-bold text-text-muted hover:text-text-primary cursor-pointer"
              >
                {completedGroupExpanded ? (
                  <ChevronDown className="w-3.5 h-3.5" />
                ) : (
                  <ChevronRight className="w-3.5 h-3.5" />
                )}
                <span>已完成 ({grouped.completed.length})</span>
              </button>
              {completedGroupExpanded
                ? grouped.completed.map((req) => (
                    <TaskStatusCard
                      key={req.id}
                      requirement={req}
                      onOpen={() => {
                        if (activeProject && activeSessionId) {
                          void openDrawer(activeProject.id, activeSessionId, req.id);
                        }
                      }}
                    />
                  ))
                : null}
            </section>
          ) : null}
        </div>
      )}

      {/* CARD-09 Worktree cleanup reminder */}
      {!worktreeCleanupDismissed &&
      settings.cleanupThreshold > 0 &&
      completedWorktreeCount >= settings.cleanupThreshold ? (
        <div className="mt-auto pt-2">
          <DrawerAlertBanner
            variant="worktree_cleanup"
            count={completedWorktreeCount}
            onManageWorktrees={() => openSettings('project-assets')}
            onDismiss={dismissWorktreeCleanup}
          />
        </div>
      ) : null}
    </div>
  );
}

export const TaskPanel = TaskListBody;
