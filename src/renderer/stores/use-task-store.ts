import { create } from 'zustand';
import type { RequirementCardDto, WorkerEventDto } from '@shared/domain';
import { formatWorkerEventActivity, type LiveActivitySnapshot } from '@renderer/utils/live-activity';
import { getNeedYouPriority } from '@renderer/utils/ux-helpers';
import { useOverlayStore } from './use-overlay-store';

export interface GroupedRequirements {
  needYou: RequirementCardDto[];
  running: RequirementCardDto[];
  queued: RequirementCardDto[];
  paused: RequirementCardDto[];
  completed: RequirementCardDto[];
}

const NEED_YOU_STATUSES = new Set([
  'blocked',
  'failed',
  'interrupted',
  'decision',
  'review',
]);

export function groupRequirements(items: RequirementCardDto[]): GroupedRequirements {
  const needYou: RequirementCardDto[] = [];
  const running: RequirementCardDto[] = [];
  const queued: RequirementCardDto[] = [];
  const paused: RequirementCardDto[] = [];
  const completed: RequirementCardDto[] = [];

  for (const item of items) {
    if (NEED_YOU_STATUSES.has(item.status)) {
      needYou.push(item);
    } else if (item.status === 'running') {
      running.push(item);
    } else if (item.status === 'queued') {
      queued.push(item);
    } else if (item.status === 'paused') {
      paused.push(item);
    } else {
      completed.push(item);
    }
  }

  // Risk priority ordering: H1 guardrail -> abnormal -> decision -> stage review -> final review
  needYou.sort((a, b) => {
    const priDiff = getNeedYouPriority(a) - getNeedYouPriority(b);
    if (priDiff !== 0) return priDiff;
    return a.updatedAt.localeCompare(b.updatedAt);
  });

  running.sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
  queued.sort((a, b) => {
    if (a.priorityTier !== b.priorityTier) return a.priorityTier - b.priorityTier;
    if (a.queueOrder !== b.queueOrder) return a.queueOrder - b.queueOrder;
    return a.id - b.id;
  });
  paused.sort((a, b) => a.id - b.id);
  completed.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));

  return { needYou, running, queued, paused, completed };
}

export function getNextNeedYouRequirement(
  items: RequirementCardDto[],
  excludeReqId?: number | null,
): RequirementCardDto | null {
  const { needYou } = groupRequirements(items);
  return needYou.find((r) => r.id !== excludeReqId) ?? null;
}

export type WorkbenchOverviewMode = 'list' | 'topology';

interface TaskState {
  requirementsBySession: Record<string, RequirementCardDto[]>;
  projectRequirements: RequirementCardDto[];
  liveActivityByReqId: Record<number, LiveActivitySnapshot>;
  liveActivityByStageId: Record<string, LiveActivitySnapshot>;
  taskPanelCollapsed: boolean;
  sidebarCollapsed: boolean;
  workbenchOverviewMode: WorkbenchOverviewMode;
  completedGroupExpanded: boolean;
  loadSessionRequirements: (projectId: string, sessionId: string) => Promise<void>;
  loadProjectRequirements: (projectId: string) => Promise<void>;
  upsertRequirement: (req: RequirementCardDto) => void;
  recordWorkerEvents: (reqId: number, events: WorkerEventDto[]) => void;
  resetRequirements: () => void;
  toggleTaskPanel: () => void;
  setTaskPanelCollapsed: (collapsed: boolean) => void;
  toggleSidebar: () => void;
  setSidebarCollapsed: (collapsed: boolean) => void;
  setWorkbenchOverviewMode: (mode: WorkbenchOverviewMode) => void;
  openWorkbenchOverview: (mode?: WorkbenchOverviewMode) => void;
  toggleCompletedExpanded: () => void;
  pinRequirement: (projectId: string, sessionId: string, reqId: number) => Promise<void>;
  stopRequirement: (projectId: string, sessionId: string, reqId: number) => Promise<void>;
  retryRequirement: (projectId: string, sessionId: string, reqId: number) => Promise<void>;
  approveStage: (projectId: string, sessionId: string, reqId: number) => Promise<void>;
  interruptAndDeliver: (projectId: string, sessionId: string, reqId: number) => Promise<void>;
  archiveFinal: (
    projectId: string,
    sessionId: string,
    reqId: number,
    options?: { allowDirtyDirect?: boolean },
  ) => Promise<void>;
  submitDecision: (input: {
    projectId: string;
    sessionId: string;
    reqId: number;
    stageId: string;
    interactionId: string;
    answer: string;
    remember: boolean;
  }) => Promise<boolean>;
  resolveGuardrail: (input: {
    projectId: string;
    sessionId: string;
    reqId: number;
    stageId: string;
    executionId: string;
    interactionId: string;
    decision: 'allow' | 'deny';
    reason?: string;
    grantScope?: 'stage' | 'project';
  }) => Promise<boolean>;
  pauseAll: (projectId: string) => Promise<void>;
  pauseAllProjects: () => Promise<void>;
  resumeAll: (projectId: string) => Promise<void>;
  recoverInterrupted: (projectId: string) => Promise<void>;
}

function upsertInList(list: RequirementCardDto[], req: RequirementCardDto): RequirementCardDto[] {
  const idx = list.findIndex((r) => r.id === req.id);
  if (idx >= 0) {
    return list.map((r, i) => (i === idx ? req : r));
  }
  return [req, ...list];
}

export const useTaskStore = create<TaskState>((set) => ({
  requirementsBySession: {},
  projectRequirements: [],
  liveActivityByReqId: {},
  liveActivityByStageId: {},
  taskPanelCollapsed: true,
  sidebarCollapsed: false,
  workbenchOverviewMode: 'list',
  completedGroupExpanded: false,

  loadSessionRequirements: async (projectId, sessionId) => {
    const res = await window.beeclaw.listRequirements({ projectId, sessionId });
    if (res.ok) {
      set((state) => ({
        requirementsBySession: {
          ...state.requirementsBySession,
          [sessionId]: res.data,
        },
      }));
    }
  },

  loadProjectRequirements: async (projectId) => {
    const res = await window.beeclaw.listProjectRequirements({ projectId });
    if (res.ok) {
      set({ projectRequirements: res.data });
    }
  },

  upsertRequirement: (req) =>
    set((state) => {
      const shouldClearReqActivity = req.status !== 'running' && req.id in state.liveActivityByReqId;
      let nextLiveByReqId = state.liveActivityByReqId;
      if (shouldClearReqActivity) {
        nextLiveByReqId = { ...state.liveActivityByReqId };
        delete nextLiveByReqId[req.id];
      }
      return {
        requirementsBySession: {
          ...state.requirementsBySession,
          [req.sessionId]: upsertInList(
            state.requirementsBySession[req.sessionId] ?? [],
            req,
          ),
        },
        projectRequirements: upsertInList(state.projectRequirements, req),
        liveActivityByReqId: nextLiveByReqId,
      };
    }),

  recordWorkerEvents: (reqId, events) => {
    if (events.length === 0) return;
    set((state) => {
      let nextByReq = state.liveActivityByReqId;
      let nextByStage = state.liveActivityByStageId;
      let changed = false;

      for (const ev of events) {
        const snapshot = formatWorkerEventActivity(ev);
        if (!snapshot) continue;
        if (!changed) {
          nextByReq = { ...state.liveActivityByReqId };
          nextByStage = { ...state.liveActivityByStageId };
          changed = true;
        }
        nextByReq[reqId] = snapshot;
        nextByStage[ev.stageId] = snapshot;
      }

      if (!changed) return state;
      return {
        liveActivityByReqId: nextByReq,
        liveActivityByStageId: nextByStage,
      };
    });
  },

  resetRequirements: () =>
    set({
      requirementsBySession: {},
      projectRequirements: [],
      liveActivityByReqId: {},
      liveActivityByStageId: {},
    }),

  toggleTaskPanel: () =>
    set((state) => ({ taskPanelCollapsed: !state.taskPanelCollapsed })),

  setTaskPanelCollapsed: (collapsed) => set({ taskPanelCollapsed: collapsed }),

  toggleSidebar: () =>
    set((state) => ({ sidebarCollapsed: !state.sidebarCollapsed })),

  setSidebarCollapsed: (collapsed) => set({ sidebarCollapsed: collapsed }),

  setWorkbenchOverviewMode: (mode) => set({ workbenchOverviewMode: mode }),

  openWorkbenchOverview: (mode) =>
    set((state) => ({
      taskPanelCollapsed: false,
      workbenchOverviewMode: mode ?? state.workbenchOverviewMode,
    })),

  toggleCompletedExpanded: () =>
    set((state) => ({ completedGroupExpanded: !state.completedGroupExpanded })),

  pinRequirement: async (projectId, sessionId, reqId) => {
    const res = await window.beeclaw.pinRequirement({ projectId, sessionId, reqId });
    if (!res.ok) {
      useOverlayStore.getState().pushToast('danger', res.error.message);
    }
  },

  stopRequirement: async (projectId, sessionId, reqId) => {
    const res = await window.beeclaw.stopRequirement({ projectId, sessionId, reqId });
    if (!res.ok) {
      useOverlayStore.getState().pushToast('danger', res.error.message);
    }
  },

  retryRequirement: async (projectId, sessionId, reqId) => {
    const res = await window.beeclaw.retryRequirement({ projectId, sessionId, reqId });
    if (!res.ok) {
      useOverlayStore.getState().pushToast('danger', res.error.message);
    }
  },

  approveStage: async (projectId, sessionId, reqId) => {
    const res = await window.beeclaw.approveStage({ projectId, sessionId, reqId });
    if (!res.ok) {
      useOverlayStore.getState().pushToast('danger', res.error.message);
    }
  },

  interruptAndDeliver: async (projectId, sessionId, reqId) => {
    const res = await window.beeclaw.interruptAndDeliver({ projectId, sessionId, reqId });
    if (!res.ok) {
      useOverlayStore.getState().pushToast('danger', res.error.message);
    }
  },

  archiveFinal: async (projectId, sessionId, reqId, options) => {
    const res = await window.beeclaw.archiveFinal({
      projectId,
      sessionId,
      reqId,
      allowDirtyDirect: Boolean(options?.allowDirtyDirect),
    });
    if (!res.ok) {
      useOverlayStore.getState().pushToast('danger', res.error.message);
      return;
    }
    useOverlayStore
      .getState()
      .pushToast(
        'success',
        options?.allowDirtyDirect ? '已标记完成（保留工作区改动）' : '已确认完成并归档',
      );
  },

  submitDecision: async (input) => {
    const res = await window.beeclaw.submitDecisionCard({
      ...input,
      requestId: `dec-${Date.now()}`,
    });
    if (!res.ok) {
      useOverlayStore.getState().pushToast('danger', res.error.message);
      return false;
    }
    return true;
  },

  resolveGuardrail: async (input) => {
    const res = await window.beeclaw.resolveGuardrailCard({
      ...input,
      requestId: `grd-${Date.now()}`,
    });
    if (!res.ok) {
      useOverlayStore.getState().pushToast('danger', res.error.message);
      return false;
    }
    return true;
  },

  pauseAll: async (projectId) => {
    const res = await window.beeclaw.pauseAll({ projectId });
    if (!res.ok) {
      useOverlayStore.getState().pushToast('danger', res.error.message);
      return;
    }
    useOverlayStore.getState().pushToast('info', `已暂停 ${res.data.pausedCount} 个任务`);
  },

  pauseAllProjects: async () => {
    const res = await window.beeclaw.pauseAllProjects();
    if (!res.ok) {
      useOverlayStore.getState().pushToast('danger', res.error.message);
      return;
    }
    useOverlayStore.getState().pushToast('info', `已暂停全部项目共 ${res.data.pausedCount} 个任务`);
  },

  resumeAll: async (projectId) => {
    const res = await window.beeclaw.resumeAll({ projectId });
    if (!res.ok) {
      useOverlayStore.getState().pushToast('danger', res.error.message);
      return;
    }
    useOverlayStore.getState().pushToast('success', `已恢复 ${res.data.resumedCount} 个任务`);
  },

  recoverInterrupted: async (projectId) => {
    const res = await window.beeclaw.recoverInterrupted({ projectId });
    if (!res.ok) {
      useOverlayStore.getState().pushToast('danger', res.error.message);
      return;
    }
    useOverlayStore.getState().pushToast('success', `已将 ${res.data.recoveredCount} 个中断任务恢复入队`);
  },
}));
