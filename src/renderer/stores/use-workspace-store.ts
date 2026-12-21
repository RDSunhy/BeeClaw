import { create } from 'zustand';
import type { AppSettings } from '@shared/backup';
import type {
  EngineHealthDto,
  EngineModelCatalogDto,
  EngineType,
  GlobalCapsuleSummary,
  ProjectDto,
  UsageSummaryDto,
  WorkspaceMode,
} from '@shared/domain';
import { useChatStore } from './use-chat-store';
import { useDrawerStore } from './use-drawer-store';
import { useOverlayStore } from './use-overlay-store';
import {
  getSettingsMutationSeq,
  registerSettingsUpdatedListener,
  useSettingsStore,
} from './use-settings-store';
import { useTaskStore } from './use-task-store';

interface WorkspaceState {
  initialized: boolean;
  projects: ProjectDto[];
  activeProject: ProjectDto | null;
  engineHealth: EngineHealthDto | null;
  modelCatalogs: Partial<Record<EngineType, EngineModelCatalogDto>>;
  loadingModelsByEngine: Partial<Record<EngineType, boolean>>;
  capsule: GlobalCapsuleSummary;
  usage: UsageSummaryDto;
  restartInterruptedCount: number;
  restartBannerDismissed: boolean;
  worktreeCleanupDismissed: boolean;
  completedWorktreeCount: number;
  logsDir: string;
  bootstrap: () => Promise<void>;
  pickProjectFolder: () => Promise<ProjectDto | null>;
  registerProjectPath: (rootPath: string) => Promise<ProjectDto | null>;
  switchProject: (targetProjectId: string, confirmPause?: boolean) => Promise<boolean>;
  updateProject: (
    patch: {
      projectId: string;
      name?: string;
      branchTemplate?: string;
      worktreeDir?: string;
      initScript?: string;
      routerNote?: string;
      allowWorkerNetwork?: boolean;
      guardrailOverride?: boolean;
      defaultWorkspaceMode?: WorkspaceMode;
      enabledRoleIds?: string[];
      writableRoots?: string[];
    },
    options?: { silent?: boolean },
  ) => Promise<ProjectDto | null>;
  removeProject: (projectId: string) => Promise<boolean>;
  loadModelCatalog: (
    engine: EngineType,
    forceRefresh?: boolean,
  ) => Promise<EngineModelCatalogDto | null>;
  refreshEngineHealth: () => Promise<void>;
  recheckEngine: () => Promise<void>;
  refreshUsage: (projectId?: string, sessionId?: string | null) => Promise<void>;
  setCapsule: (capsule: GlobalCapsuleSummary) => void;
  syncProjectPausedCount: (projectId: string, pausedCount: number) => void;
  setProjectBranch: (projectId: string, baseBranch: string) => void;
  setBannerCounts: (restartInterruptedCount: number, completedWorktreeCount: number) => void;
  dismissRestartBanner: () => void;
  dismissWorktreeCleanup: () => void;
}

const DEFAULT_CAPSULE: GlobalCapsuleSummary = {
  runningCount: 0,
  maxConcurrency: 3,
  needYouCount: 0,
  queuedCount: 0,
  pausedCount: 0,
  interruptedCount: 0,
  activeTasksBlockingCount: 0,
};

const DEFAULT_USAGE: UsageSummaryDto = {
  sessionTotalTokens: 0,
  routerTokens: 0,
  requirementTokens: [],
  quotaReadable: false,
  quotaPercent: null,
  quotaLabel: '当前引擎/模型暂不提供订阅窗口额度查询',
};

let healthMutationSeq = 0;
let usageMutationSeq = 0;

export const useWorkspaceStore = create<WorkspaceState>((set, get) => ({
  initialized: false,
  projects: [],
  activeProject: null,
  engineHealth: null,
  modelCatalogs: {},
  loadingModelsByEngine: {},
  capsule: DEFAULT_CAPSULE,
  usage: DEFAULT_USAGE,
  restartInterruptedCount: 0,
  restartBannerDismissed: false,
  worktreeCleanupDismissed: false,
  completedWorktreeCount: 0,
  logsDir: '',

  bootstrap: async () => {
    const bootSettingsSeq = getSettingsMutationSeq();
    const bootHealthSeq = healthMutationSeq;
    const res = await window.beeclaw.bootstrap();
    if (!res.ok) {
      useOverlayStore.getState().pushToast('danger', res.error.message);
      set({ initialized: true });
      return;
    }

    const data = res.data;
    set((state) => ({
      initialized: true,
      projects: data.projects,
      activeProject: data.activeProject,
      engineHealth:
        healthMutationSeq === bootHealthSeq ? data.engineHealth : state.engineHealth,
      capsule: data.capsule,
      usage: data.usage,
      restartInterruptedCount: data.restartInterruptedCount,
      restartBannerDismissed: data.restartInterruptedCount === 0,
      logsDir: data.logsDir ?? state.logsDir,
    }));

    const settingsStore = useSettingsStore.getState();
    settingsStore.hydrateFromBootstrap(
      {
        settings: data.settings,
        roles: data.roles,
        guardrails: data.guardrails,
      },
      { expectedSeq: bootSettingsSeq },
    );

    const chatStore = useChatStore.getState();
    chatStore.setSessions(data.sessions, data.activeSessionId);

    if (data.activeProject) {
      await useTaskStore.getState().loadProjectRequirements(data.activeProject.id);
      if (data.activeSessionId) {
        await Promise.all([
          chatStore.loadSessionData(data.activeProject.id, data.activeSessionId),
          useTaskStore.getState().loadSessionRequirements(data.activeProject.id, data.activeSessionId),
        ]);
      }
      await settingsStore.loadProjectExtras(data.activeProject.id);
    }

    void get().loadModelCatalog('codex');
    void get().loadModelCatalog('mock');
  },

  pickProjectFolder: async () => {
    const res = await window.beeclaw.pickProjectFolder();
    if (!res.ok) {
      useOverlayStore.getState().pushToast('danger', res.error.message);
      return null;
    }
    if (!res.data) return null;
    await get().bootstrap();
    useOverlayStore.getState().pushToast('success', `已打开项目：${res.data.name}`);
    return res.data;
  },

  registerProjectPath: async (rootPath: string) => {
    const res = await window.beeclaw.registerProjectPath({ rootPath });
    if (!res.ok) {
      useOverlayStore.getState().pushToast('danger', res.error.message);
      return null;
    }
    await get().bootstrap();
    return res.data;
  },

  switchProject: async (targetProjectId: string, confirmPause = false) => {
    const res = await window.beeclaw.switchProject({ targetProjectId, confirmPause });
    if (!res.ok) {
      useOverlayStore.getState().pushToast('danger', res.error.message);
      return false;
    }
    if (res.data.requiresConfirm) {
      const targetProj = get().projects.find((p) => p.id === targetProjectId) ?? null;
      useOverlayStore.getState().openSwitchConfirmModal({
        targetProjectId,
        targetProjectName: targetProj?.name ?? targetProjectId,
        affectedRequirements: res.data.affectedRequirements ?? [],
      });
      return false;
    }

    useOverlayStore.getState().closeSwitchConfirmModal();
    useOverlayStore.getState().setProjectMenuOpen(false);
    useDrawerStore.getState().closeDrawer();
    useChatStore.getState().resetTransientState();
    useTaskStore.getState().resetRequirements();
    await get().bootstrap();
    return true;
  },

  updateProject: async (patch, options) => {
    const res = await window.beeclaw.updateProject(patch);
    if (!res.ok) {
      useOverlayStore.getState().pushToast('danger', res.error.message);
      return null;
    }
    set((state) => ({
      projects: state.projects.map((p) => (p.id === res.data.id ? res.data : p)),
      activeProject:
        state.activeProject?.id === res.data.id ? res.data : state.activeProject,
    }));
    if (!options?.silent) {
      useOverlayStore.getState().pushToast('success', '项目设置已保存');
    }
    return res.data;
  },

  removeProject: async (projectId) => {
    const res = await window.beeclaw.removeProject({ projectId });
    if (!res.ok) {
      useOverlayStore.getState().pushToast('danger', res.error.message);
      return false;
    }
    await get().bootstrap();
    useOverlayStore.getState().pushToast('success', '已从 BeeClaw 移除项目');
    return true;
  },

  loadModelCatalog: async (engine, forceRefresh = false) => {
    set((state) => ({
      loadingModelsByEngine: { ...state.loadingModelsByEngine, [engine]: true },
    }));
    try {
      const res = await window.beeclaw.listEngineModels({ engine, forceRefresh });
      if (!res.ok) {
        if (forceRefresh) {
          useOverlayStore.getState().pushToast('danger', res.error.message);
        }
        return null;
      }
      set((state) => ({
        modelCatalogs: { ...state.modelCatalogs, [engine]: res.data },
      }));
      if (forceRefresh && !res.data.available && res.data.errorMessage) {
        useOverlayStore.getState().pushToast('danger', res.data.errorMessage);
      }
      return res.data;
    } finally {
      set((state) => ({
        loadingModelsByEngine: { ...state.loadingModelsByEngine, [engine]: false },
      }));
    }
  },

  refreshEngineHealth: async () => {
    const myHealthSeq = ++healthMutationSeq;
    const res = await window.beeclaw.getHealth();
    if (res.ok && myHealthSeq === healthMutationSeq) {
      set({ engineHealth: res.data });
    }
  },

  recheckEngine: async () => {
    const myHealthSeq = ++healthMutationSeq;
    const res = await window.beeclaw.recheckEngine();
    if (res.ok && myHealthSeq === healthMutationSeq) {
      set({ engineHealth: res.data });
    }
    await Promise.all([
      get().loadModelCatalog('codex', true),
      get().loadModelCatalog('mock', true),
    ]);
  },

  refreshUsage: async (projectIdArg, sessionIdArg) => {
    const mySeq = ++usageMutationSeq;
    const projectId =
      projectIdArg !== undefined ? projectIdArg : get().activeProject?.id;
    const sessionId =
      sessionIdArg !== undefined ? sessionIdArg : useChatStore.getState().activeSessionId;
    if (!projectId || !sessionId) {
      set((state) => ({
        usage: {
          ...state.usage,
          sessionTotalTokens: 0,
          routerTokens: 0,
          requirementTokens: [],
        },
      }));
      return;
    }
    const res = await window.beeclaw.refreshUsage({
      projectId,
      sessionId,
    });
    if (res.ok && mySeq === usageMutationSeq) {
      set({ usage: res.data });
    }
  },

  setCapsule: (capsule) => set({ capsule }),

  syncProjectPausedCount: (projectId, pausedCount) =>
    set((state) => ({
      projects: state.projects.map((p) =>
        p.id === projectId ? { ...p, pausedCount } : p,
      ),
      activeProject:
        state.activeProject?.id === projectId
          ? { ...state.activeProject, pausedCount }
          : state.activeProject,
    })),

  setProjectBranch: (projectId, baseBranch) =>
    set((state) => ({
      projects: state.projects.map((p) =>
        p.id === projectId ? { ...p, baseBranch } : p,
      ),
      activeProject:
        state.activeProject?.id === projectId
          ? { ...state.activeProject, baseBranch }
          : state.activeProject,
    })),

  setBannerCounts: (restartInterruptedCount, completedWorktreeCount) =>
    set((state) => ({
      restartInterruptedCount,
      completedWorktreeCount,
      restartBannerDismissed:
        restartInterruptedCount === 0 ? false : state.restartBannerDismissed,
    })),

  dismissRestartBanner: () => set({ restartBannerDismissed: true }),
  dismissWorktreeCleanup: () => set({ worktreeCleanupDismissed: true }),
}));

export function syncSettingsIntoHealth(settings: AppSettings): void {
  const state = useWorkspaceStore.getState();
  if (state.engineHealth) {
    useWorkspaceStore.setState({
      capsule: {
        ...state.capsule,
        maxConcurrency: settings.maxConcurrency,
      },
    });
  }
}

registerSettingsUpdatedListener(async (patch, saved) => {
  syncSettingsIntoHealth(saved);
  if (patch.codexPathOverride !== undefined) {
    await useWorkspaceStore.getState().recheckEngine();
    return;
  }
  if (
    patch.routerEngine !== undefined ||
    patch.routerModel !== undefined ||
    patch.routerNickname !== undefined
  ) {
    await useWorkspaceStore.getState().refreshEngineHealth();
  }
});
