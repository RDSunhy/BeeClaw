import { useEffect } from 'react';
import { ErrorBoundary } from '@renderer/components/common/ErrorBoundary';
import { WorkspaceShell } from '@renderer/features/workspace/WorkspaceShell';
import { useChatStore } from '@renderer/stores/use-chat-store';
import { useDrawerStore } from '@renderer/stores/use-drawer-store';
import { applyThemeAndScaleToDom, useSettingsStore } from '@renderer/stores/use-settings-store';
import { useTaskStore } from '@renderer/stores/use-task-store';
import { useWorkspaceStore } from '@renderer/stores/use-workspace-store';

export function App() {
  const bootstrap = useWorkspaceStore((s) => s.bootstrap);
  const setCapsule = useWorkspaceStore((s) => s.setCapsule);
  const syncProjectPausedCount = useWorkspaceStore((s) => s.syncProjectPausedCount);
  const setProjectBranch = useWorkspaceStore((s) => s.setProjectBranch);
  const setBannerCounts = useWorkspaceStore((s) => s.setBannerCounts);
  const refreshUsage = useWorkspaceStore((s) => s.refreshUsage);

  const handleRouterStream = useChatStore((s) => s.handleRouterStream);
  const upsertMessage = useChatStore((s) => s.upsertMessage);
  const refreshSessions = useChatStore((s) => s.refreshSessions);
  const selectSession = useChatStore((s) => s.selectSession);

  const upsertRequirement = useTaskStore((s) => s.upsertRequirement);
  const recordWorkerEvents = useTaskStore((s) => s.recordWorkerEvents);
  const appendWorkerEvents = useDrawerStore((s) => s.appendWorkerEvents);
  const openDrawer = useDrawerStore((s) => s.openDrawer);

  const settings = useSettingsStore((s) => s.settings);
  const setUpdaterState = useSettingsStore((s) => s.setUpdaterState);
  const activeProjectId = useWorkspaceStore((s) => s.activeProject?.id ?? null);
  const activeSessionId = useChatStore((s) => s.activeSessionId);

  useEffect(() => {
    void bootstrap();

    const unsubs = [
      window.beeclaw.onRouterStream((ev) => {
        handleRouterStream(ev);
        if (
          (ev.phase === 'completed' || ev.phase === 'aborted' || ev.phase === 'error') &&
          ev.sessionId === useChatStore.getState().activeSessionId
        ) {
          void refreshUsage();
        }
      }),
      window.beeclaw.onMessageUpserted((ev) => {
        upsertMessage(ev.sessionId, ev.message);
      }),
      window.beeclaw.onRequirementUpdated((ev) => {
        upsertRequirement(ev.requirement);
        syncProjectPausedCount(ev.projectId, ev.capsule.pausedCount);
        const activeProj = useWorkspaceStore.getState().activeProject;
        if (activeProj && activeProj.id === ev.projectId) {
          setCapsule(ev.capsule);
          void refreshSessions(activeProj.id);
        }
        if (ev.sessionId === useChatStore.getState().activeSessionId) {
          void refreshUsage();
        }
      }),
      window.beeclaw.onWorkerEventsBatch((ev) => {
        appendWorkerEvents(ev.requirementId, ev.events);
        recordWorkerEvents(ev.requirementId, ev.events);
      }),
      window.beeclaw.onProjectBranchChanged((ev) => {
        setProjectBranch(ev.projectId, ev.baseBranch);
      }),
      window.beeclaw.onUpdaterState((ev) => {
        setUpdaterState(ev);
      }),
      window.beeclaw.onSystemBannerChanged((ev) => {
        setBannerCounts(ev.restartInterruptedCount, ev.completedWorktreeCount);
      }),
      window.beeclaw.onNavigateToRequirement((ev) => {
        useSettingsStore.getState().closeSettings();
        void selectSession(ev.projectId, ev.sessionId).then(() =>
          openDrawer(ev.projectId, ev.sessionId, ev.requirementId),
        );
      }),
    ];

    return () => {
      for (const unsub of unsubs) {
        unsub();
      }
    };
  }, [
    appendWorkerEvents,
    bootstrap,
    handleRouterStream,
    upsertMessage,
    openDrawer,
    recordWorkerEvents,
    refreshSessions,
    refreshUsage,
    selectSession,
    setBannerCounts,
    setCapsule,
    syncProjectPausedCount,
    setProjectBranch,
    setUpdaterState,
    upsertRequirement,
  ]);

  // Immediately refresh session token usage whenever the user switches project or session
  useEffect(() => {
    void refreshUsage(activeProjectId ?? undefined, activeSessionId);
  }, [activeProjectId, activeSessionId, refreshUsage]);

  // Listen for OS dark/light theme changes when themeMode === 'system'
  useEffect(() => {
    applyThemeAndScaleToDom(settings);
    if (settings.themeMode !== 'system' || !window.matchMedia) return;
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => applyThemeAndScaleToDom(settings);
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, [settings]);

  return (
    <ErrorBoundary sectionName="工作台">
      <WorkspaceShell />
    </ErrorBoundary>
  );
}
