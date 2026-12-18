import { useEffect, useState } from 'react';
import { ArrowLeft, GitBranch, List, X } from 'lucide-react';
import { FONT_SCALE_DEFAULT, parseFontScaleInput } from '@shared/constants';
import { RequirementDrawer } from '@renderer/features/drawer/RequirementDrawer';
import { TaskListBody } from '@renderer/features/tasks/TaskPanel';
import { useChatStore } from '@renderer/stores/use-chat-store';
import { useDrawerStore } from '@renderer/stores/use-drawer-store';
import { useSettingsStore } from '@renderer/stores/use-settings-store';
import { useTaskStore } from '@renderer/stores/use-task-store';
import { useWorkspaceStore } from '@renderer/stores/use-workspace-store';
import { shouldUseWorkbenchPushSplit } from '@renderer/utils/workbench-layout';
import { TaskTopologyView } from './TaskTopologyView';

export function RightTaskWorkbench() {
  const activeProject = useWorkspaceStore((s) => s.activeProject);
  const activeSessionId = useChatStore((s) => s.activeSessionId);
  const fontScale = useSettingsStore((s) => s.settings.fontScale);

  const taskPanelCollapsed = useTaskStore((s) => s.taskPanelCollapsed);
  const sidebarCollapsed = useTaskStore((s) => s.sidebarCollapsed);
  const setTaskPanelCollapsed = useTaskStore((s) => s.setTaskPanelCollapsed);
  const workbenchOverviewMode = useTaskStore((s) => s.workbenchOverviewMode);
  const setWorkbenchOverviewMode = useTaskStore((s) => s.setWorkbenchOverviewMode);
  const requirementsBySession = useTaskStore((s) => s.requirementsBySession);

  const openReqId = useDrawerStore((s) => s.openReqId);
  const detail = useDrawerStore((s) => s.detail);
  const openDrawer = useDrawerStore((s) => s.openDrawer);
  const backToOverview = useDrawerStore((s) => s.backToOverview);
  const closeDrawer = useDrawerStore((s) => s.closeDrawer);

  const [viewportWidth, setViewportWidth] = useState(() =>
    typeof window === 'undefined' ? 1280 : window.innerWidth,
  );

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const sync = () => setViewportWidth(window.innerWidth);
    sync();
    window.addEventListener('resize', sync);
    return () => window.removeEventListener('resize', sync);
  }, []);

  const isOpen = !taskPanelCollapsed || openReqId !== null;
  if (!isOpen) return null;

  const sessionReqs = activeSessionId ? (requirementsBySession[activeSessionId] ?? []) : [];
  const isDetail = openReqId !== null;
  const activeReqCard = isDetail
    ? sessionReqs.find((r) => r.id === openReqId) ?? detail?.requirement ?? null
    : null;

  const rootFontSizePx = 14 * (parseFontScaleInput(fontScale) ?? FONT_SCALE_DEFAULT);
  const usePushSplit = shouldUseWorkbenchPushSplit(viewportWidth, sidebarCollapsed, rootFontSizePx);
  const widthClass = usePushSplit ? 'w-[32rem]' : 'w-[min(88vw,32rem)] max-w-full';

  function handleClose() {
    if (isDetail) {
      closeDrawer();
    } else {
      setTaskPanelCollapsed(true);
    }
  }

  const panel = (
    <aside
      data-testid="right-task-workbench"
      data-layout={usePushSplit ? 'push' : 'overlay'}
      className={`${widthClass} shrink-0 h-full bg-bg-canvas border-l border-border-subtle flex flex-col min-h-0 overflow-hidden transition-[width] duration-200 ${
        usePushSplit ? 'relative' : 'absolute right-0 inset-y-0 z-40 shadow-[var(--shadow-drawer)]'
      }`}
    >
      {/* Master-Detail Header */}
      <div className="h-[3rem] px-4 border-b border-border-subtle flex items-center justify-between gap-2 shrink-0 bg-bg-canvas">
        {isDetail ? (
          <div className="flex items-center gap-1.5 min-w-0 flex-1">
            <button
              type="button"
              data-testid="workbench-back-btn"
              onClick={backToOverview}
              className="inline-flex items-center gap-1 px-2 py-1 rounded-[0.45rem] text-[0.78rem] font-medium text-text-secondary hover:text-text-primary hover:bg-bg-hover whitespace-nowrap shrink-0 cursor-pointer transition-colors"
            >
              <ArrowLeft className="w-3.5 h-3.5 shrink-0" />
              <span>全部任务</span>
            </button>
            <span className="text-text-muted shrink-0">/</span>
            <span className="text-[0.83rem] font-semibold text-text-primary truncate min-w-0">
              <span className="mono font-bold">#{openReqId}</span>{' '}
              {activeReqCard?.title ?? ''}
            </span>
          </div>
        ) : (
          <div className="flex items-center justify-between gap-2 min-w-0 flex-1">
            <span
              data-testid="task-panel"
              className="text-[0.88rem] font-semibold text-text-primary truncate"
            >
              当前会话任务 ({sessionReqs.length})
            </span>

            <div className="inline-flex items-center p-0.5 rounded-[0.55rem] bg-bg-inset border border-border-subtle shrink-0">
              <button
                type="button"
                data-testid="workbench-tab-list"
                onClick={() => setWorkbenchOverviewMode('list')}
                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-[0.42rem] text-[0.74rem] font-medium whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
                  workbenchOverviewMode === 'list'
                    ? 'bg-bg-surface text-text-primary shadow-artifact'
                    : 'text-text-muted hover:text-text-primary'
                }`}
              >
                <List className="w-3 h-3 shrink-0" />
                <span>列表</span>
              </button>
              <button
                type="button"
                data-testid="workbench-tab-topology"
                onClick={() => setWorkbenchOverviewMode('topology')}
                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-[0.42rem] text-[0.74rem] font-medium whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
                  workbenchOverviewMode === 'topology'
                    ? 'bg-bg-surface text-text-primary shadow-artifact'
                    : 'text-text-muted hover:text-text-primary'
                }`}
              >
                <GitBranch className="w-3 h-3 shrink-0" />
                <span>拓扑图</span>
              </button>
            </div>
          </div>
        )}

        <button
          type="button"
          data-testid="drawer-close-btn"
          aria-label="关闭任务工作台"
          onClick={handleClose}
          className="p-1.5 rounded-[0.45rem] text-text-muted hover:text-text-primary hover:bg-bg-hover cursor-pointer shrink-0 transition-colors"
        >
          <X className="w-4 h-4" />
        </button>
      </div>

      {/* Master-Detail Body */}
      {isDetail ? (
        <RequirementDrawer embedded />
      ) : (
        <div className="flex-1 min-h-0 overflow-y-auto p-4 flex flex-col gap-3">
          {workbenchOverviewMode === 'topology' ? (
            <TaskTopologyView
              requirements={sessionReqs}
              onSelectStageNode={(reqId, stageId) => {
                if (activeProject && activeSessionId) {
                  void openDrawer(activeProject.id, activeSessionId, reqId, {
                    initialStageId: stageId,
                  });
                }
              }}
            />
          ) : (
            <TaskListBody />
          )}
        </div>
      )}
    </aside>
  );

  if (!usePushSplit) {
    return (
      <>
        <div
          aria-hidden="true"
          data-testid="workbench-overlay-backdrop"
          onClick={handleClose}
          className="absolute inset-0 z-[35] bg-black/20"
        />
        {panel}
      </>
    );
  }

  return panel;
}
