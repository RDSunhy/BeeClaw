import { create } from 'zustand';
import type {
  DiffFileContentResponse,
  DiffSummaryResponse,
  DraftImage,
  RequirementDetailDto,
  RoleDto,
  WorkerEventDto,
} from '@shared/domain';
import { findWritableRoleForRequirement } from '@renderer/utils/ux-helpers';
import { useOverlayStore } from './use-overlay-store';
import { useSettingsStore } from './use-settings-store';
import { useTaskStore } from './use-task-store';
import { useWorkspaceStore } from './use-workspace-store';

export type DrawerView = 'stage' | 'diff';
export type DrawerTab = 'process' | 'diff' | 'brief';

export interface OpenDrawerOptions {
  initialView?: DrawerView;
  initialStageId?: string | null;
}

interface DirectFormDraft {
  mode: 'rework' | 'retry_hint';
  targetRoleId: string;
  message: string;
  images: DraftImage[];
}

interface DrawerState {
  openReqId: number | null;
  activeView: DrawerView;
  selectedStageId: string | null;
  stageSelectionPinned: boolean;
  loading: boolean;
  detail: RequirementDetailDto | null;
  diffSummary: DiffSummaryResponse | null;
  selectedDiffFile: string | null;
  diffFileContent: DiffFileContentResponse | null;
  diffMode: 'unified' | 'split';
  directActionMode: 'rework' | 'retry_hint' | null;
  directTargetRoleId: string;
  directMessage: string;
  directImages: DraftImage[];
  directReadonlyWarning: boolean;
  directDraftByReq: Record<number, DirectFormDraft>;
  openDrawer: (
    projectId: string,
    sessionId: string,
    reqId: number,
    tabOrOptions?: DrawerView | DrawerTab | OpenDrawerOptions,
  ) => Promise<void>;
  refreshDetail: (projectId: string, sessionId: string) => Promise<void>;
  backToOverview: () => void;
  closeDrawer: () => void;
  selectStage: (stageId: string) => void;
  setActiveView: (projectId: string, sessionId: string, view: DrawerView) => Promise<void>;
  loadDiffSummary: (projectId: string, sessionId: string, reqId: number) => Promise<void>;
  loadDiffFile: (projectId: string, sessionId: string, reqId: number, filePath: string) => Promise<void>;
  jumpToViolation: (projectId: string, sessionId: string, targetFile: string) => Promise<void>;
  setDiffMode: (mode: 'unified' | 'split') => void;
  appendWorkerEvents: (reqId: number, events: WorkerEventDto[]) => void;
  openDirectForm: (mode: 'rework' | 'retry_hint') => void;
  closeDirectForm: () => void;
  setDirectTargetRoleId: (roleId: string, roles: RoleDto[]) => void;
  setDirectMessage: (msg: string) => void;
  attachDirectImages: (projectId: string, sessionId: string) => Promise<void>;
  cacheDirectClipboardImage: (projectId: string, sessionId: string, file: File) => Promise<void>;
  removeDirectImage: (imageId: string) => void;
  submitDirectAction: (projectId: string, sessionId: string, forceReadonly?: boolean) => Promise<boolean>;
}

function findFallbackWritableRoleId(detail: RequirementDetailDto | null, roles: RoleDto[]): string {
  if (!detail) return '';
  const activeProj = useWorkspaceStore.getState().activeProject;
  const enabledIds =
    activeProj && activeProj.id === detail.requirement.projectId
      ? activeProj.enabledRoleIds
      : roles.filter((r) => r.enabled).map((r) => r.id);
  return (
    findWritableRoleForRequirement(detail, roles, enabledIds) ??
    detail.requirement.currentRoleId
  );
}

function resolveSelectedStageId(
  detail: RequirementDetailDto,
  requestedStageId: string | null,
): string | null {
  if (requestedStageId && detail.stages.some((s) => s.id === requestedStageId)) {
    return requestedStageId;
  }
  const currentId = detail.requirement.currentStageId;
  if (currentId && detail.stages.some((s) => s.id === currentId)) {
    return currentId;
  }
  return detail.stages[detail.stages.length - 1]?.id ?? null;
}

export const useDrawerStore = create<DrawerState>((set, get) => ({
  openReqId: null,
  activeView: 'stage',
  selectedStageId: null,
  stageSelectionPinned: false,
  loading: false,
  detail: null,
  diffSummary: null,
  selectedDiffFile: null,
  diffFileContent: null,
  diffMode: 'unified',
  directActionMode: null,
  directTargetRoleId: '',
  directMessage: '',
  directImages: [],
  directReadonlyWarning: false,
  directDraftByReq: {},

  openDrawer: async (projectId, sessionId, reqId, tabOrOptions) => {
    const opts: OpenDrawerOptions =
      typeof tabOrOptions === 'string'
        ? { initialView: tabOrOptions === 'diff' ? 'diff' : 'stage' }
        : tabOrOptions ?? {};
    const initialView: DrawerView = opts.initialView ?? 'stage';
    const initialStageId = opts.initialStageId ?? null;

    set({
      openReqId: reqId,
      activeView: initialView,
      selectedStageId: initialStageId,
      stageSelectionPinned: Boolean(initialStageId),
      loading: true,
      directActionMode: null,
      directMessage: '',
      directImages: [],
      diffSummary: null,
      selectedDiffFile: null,
      diffFileContent: null,
    });
    useTaskStore.getState().setTaskPanelCollapsed(false);
    void window.beeclaw?.setActiveDrawer?.({ reqId });
    await get().refreshDetail(projectId, sessionId);
    if (get().activeView === 'diff') {
      await get().loadDiffSummary(projectId, sessionId, reqId);
    }
  },

  refreshDetail: async (projectId, sessionId) => {
    const reqId = get().openReqId;
    if (!reqId) return;
    const res = await window.beeclaw.getRequirementDetail({
      projectId,
      sessionId,
      reqId,
    });
    if (res.ok) {
      set((state) => {
        if (state.openReqId !== reqId) return state;
        const candidateId = state.stageSelectionPinned ? state.selectedStageId : null;
        const nextSelectedStageId = resolveSelectedStageId(res.data, candidateId);
        const nextPinned =
          Boolean(state.stageSelectionPinned) &&
          Boolean(nextSelectedStageId) &&
          nextSelectedStageId !== res.data.requirement.currentStageId;
        return {
          detail: res.data,
          loading: false,
          selectedStageId: nextSelectedStageId,
          stageSelectionPinned: nextPinned,
        };
      });
    } else {
      set({ loading: false });
    }
  },

  backToOverview: () => {
    void window.beeclaw?.setActiveDrawer?.({ reqId: null });
    set({
      openReqId: null,
      selectedStageId: null,
      stageSelectionPinned: false,
      detail: null,
      directActionMode: null,
      directMessage: '',
      directImages: [],
    });
  },

  closeDrawer: () => {
    void window.beeclaw?.setActiveDrawer?.({ reqId: null });
    useTaskStore.getState().setTaskPanelCollapsed(true);
    set({
      openReqId: null,
      selectedStageId: null,
      stageSelectionPinned: false,
      detail: null,
      directActionMode: null,
      directMessage: '',
      directImages: [],
    });
  },

  selectStage: (stageId) => {
    const currentStageId = get().detail?.requirement.currentStageId ?? null;
    set({
      selectedStageId: stageId,
      activeView: 'stage',
      stageSelectionPinned: Boolean(currentStageId && stageId !== currentStageId),
    });
  },

  setActiveView: async (projectId, sessionId, view) => {
    set({ activeView: view });
    const reqId = get().openReqId;
    if (view === 'diff' && reqId && !get().diffSummary) {
      await get().loadDiffSummary(projectId, sessionId, reqId);
    }
  },

  loadDiffSummary: async (projectId, sessionId, reqId) => {
    const res = await window.beeclaw.getRequirementDiffSummary({
      projectId,
      sessionId,
      reqId,
    });
    if (res.ok) {
      const firstFile = res.data.files[0]?.filePath ?? null;
      set({ diffSummary: res.data, selectedDiffFile: firstFile });
      if (firstFile) {
        await get().loadDiffFile(projectId, sessionId, reqId, firstFile);
      }
    }
  },

  loadDiffFile: async (projectId, sessionId, reqId, filePath) => {
    set({ selectedDiffFile: filePath });
    const res = await window.beeclaw.getRequirementDiffFile({
      projectId,
      sessionId,
      reqId,
      filePath,
    });
    if (res.ok) {
      set({ diffFileContent: res.data });
    }
  },

  jumpToViolation: async (projectId, sessionId, targetFile) => {
    const reqId = get().openReqId;
    if (!reqId) return;
    set({ activeView: 'diff' });
    if (!get().diffSummary) {
      await get().loadDiffSummary(projectId, sessionId, reqId);
    }
    await get().loadDiffFile(projectId, sessionId, reqId, targetFile);
  },

  setDiffMode: (mode) => set({ diffMode: mode }),

  appendWorkerEvents: (reqId, events) =>
    set((state) => {
      if (state.openReqId !== reqId || !state.detail) return state;
      const seen = new Set(state.detail.events.map((e) => e.id));
      const fresh = events.filter((e) => !seen.has(e.id));
      if (fresh.length === 0) return state;
      return {
        detail: {
          ...state.detail,
          events: [...state.detail.events, ...fresh],
        },
      };
    }),

  openDirectForm: (mode) => {
    const roles = useSettingsStore.getState().roles;
    const detail = get().detail;
    const reqId = get().openReqId;
    const saved = reqId ? get().directDraftByReq[reqId] : undefined;
    const defaultRoleId =
      mode === 'rework'
        ? findFallbackWritableRoleId(detail, roles)
        : detail?.requirement.currentRoleId ?? '';
    const targetRoleId =
      saved && saved.mode === mode && saved.targetRoleId
        ? saved.targetRoleId
        : defaultRoleId;
    const roleObj = roles.find((r) => r.id === targetRoleId);
    set({
      directActionMode: mode,
      directTargetRoleId: targetRoleId,
      directMessage: saved && saved.mode === mode ? saved.message : '',
      directImages: saved && saved.mode === mode ? saved.images : [],
      directReadonlyWarning: mode === 'rework' && roleObj?.accessMode === 'read-only',
    });
  },

  closeDirectForm: () =>
    set({
      directActionMode: null,
      directMessage: '',
      directImages: [],
      directReadonlyWarning: false,
    }),

  setDirectTargetRoleId: (roleId, roles) => {
    const role = roles.find((r) => r.id === roleId);
    set((state) => {
      const nextDraftByReq =
        state.openReqId && state.directActionMode
          ? {
              ...state.directDraftByReq,
              [state.openReqId]: {
                mode: state.directActionMode,
                targetRoleId: roleId,
                message: state.directMessage,
                images: state.directImages,
              },
            }
          : state.directDraftByReq;
      return {
        directTargetRoleId: roleId,
        directReadonlyWarning:
          state.directActionMode === 'rework' && role?.accessMode === 'read-only',
        directDraftByReq: nextDraftByReq,
      };
    });
  },

  setDirectMessage: (msg) =>
    set((state) => {
      const nextDraftByReq =
        state.openReqId && state.directActionMode
          ? {
              ...state.directDraftByReq,
              [state.openReqId]: {
                mode: state.directActionMode,
                targetRoleId: state.directTargetRoleId,
                message: msg,
                images: state.directImages,
              },
            }
          : state.directDraftByReq;
      return {
        directMessage: msg,
        directDraftByReq: nextDraftByReq,
      };
    }),

  attachDirectImages: async (projectId, sessionId) => {
    const res = await window.beeclaw.attachFiles({ projectId, sessionId });
    if (!res.ok) return;
    set((state) => ({
      directImages: [...state.directImages, ...res.data.images].slice(0, 4),
    }));
  },

  cacheDirectClipboardImage: async (projectId, sessionId, file) => {
    if (get().directImages.length >= 4) {
      useOverlayStore.getState().pushToast('warning', '单次最多附加 4 张截图');
      return;
    }
    const buffer = await file.arrayBuffer();
    const bytes = new Uint8Array(buffer);
    let binary = '';
    for (let i = 0; i < bytes.byteLength; i++) {
      binary += String.fromCharCode(bytes[i]);
    }
    const res = await window.beeclaw.cacheImage({
      projectId,
      sessionId,
      name: file.name || 'rework-screenshot.png',
      mimeType: file.type || 'image/png',
      base64Data: btoa(binary),
    });
    if (res.ok) {
      set((state) => ({
        directImages: [...state.directImages, res.data].slice(0, 4),
      }));
    }
  },

  removeDirectImage: (imageId) =>
    set((state) => ({
      directImages: state.directImages.filter((img) => img.id !== imageId),
    })),

  submitDirectAction: async (projectId, sessionId, forceReadonly = false) => {
    const state = get();
    if (!state.openReqId || !state.directActionMode || !state.directMessage.trim()) {
      return false;
    }

    const res = await window.beeclaw.sendDirect({
      projectId,
      sessionId,
      reqId: state.openReqId,
      actionType: state.directActionMode,
      message: state.directMessage.trim(),
      targetRoleId:
        state.directActionMode === 'rework' ? state.directTargetRoleId : undefined,
      forceReadonly,
      images: state.directImages,
    });

    if (!res.ok) {
      useOverlayStore.getState().pushToast('danger', res.error.message);
      return false;
    }

    set((prev) => {
      const nextDrafts = { ...prev.directDraftByReq };
      delete nextDrafts[state.openReqId!];
      return {
        directActionMode: null,
        directMessage: '',
        directImages: [],
        directReadonlyWarning: false,
        directDraftByReq: nextDrafts,
      };
    });
    await get().refreshDetail(projectId, sessionId);
    useOverlayStore.getState().pushToast('success', '已直达投递并插回队首');
    return true;
  },
}));
