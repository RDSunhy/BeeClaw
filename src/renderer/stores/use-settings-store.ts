import { create } from 'zustand';
import type {
  AppSettings,
  BackupApplyResponse,
  BackupPreviewResponse,
} from '@shared/backup';
import {
  COLOR_PALETTES,
  type ColorPalette,
  DEFAULT_APP_SETTINGS,
  DEFAULT_COLOR_PALETTE,
  FONT_SCALE_DEFAULT,
  FONT_SCALE_STEP,
  clampAndStepFontScale,
  parseFontScaleInput,
} from '@shared/constants';
import type {
  GuardrailDto,
  MemoryDto,
  RoleDto,
  RoleUpsertInput,
  WorktreeSummaryDto,
} from '@shared/domain';
import type { UpdaterStateEvent } from '@shared/ipc';
import { resolveEffectiveTheme } from '@renderer/utils/ux-helpers';
import { useOverlayStore } from './use-overlay-store';

export type SettingsTab =
  | 'general'
  | 'router'
  | 'roles'
  | 'guardrails'
  | 'project-basic'
  | 'project-assets';

export type SettingsTabAlias =
  | SettingsTab
  | 'cli'
  | 'project-roles'
  | 'project-memories'
  | 'project-worktrees';

export function normalizeSettingsTab(tab?: SettingsTabAlias): SettingsTab {
  switch (tab) {
    case 'cli':
      return 'router';
    case 'project-roles':
      return 'project-basic';
    case 'project-memories':
    case 'project-worktrees':
      return 'project-assets';
    case 'general':
    case 'router':
    case 'roles':
    case 'guardrails':
    case 'project-basic':
    case 'project-assets':
      return tab;
    default:
      return 'general';
  }
}

interface SettingsState {
  view: 'workspace' | 'settings';
  settingsTab: SettingsTab;
  settings: AppSettings;
  roles: RoleDto[];
  guardrails: GuardrailDto[];
  memories: MemoryDto[];
  worktrees: WorktreeSummaryDto[];
  backupPreview: BackupPreviewResponse | null;
  codexOverrideWarning: string | null;
  updaterState: UpdaterStateEvent;
  updaterBlockingCount: number;
  hydrateFromBootstrap: (
    data: {
      settings: AppSettings;
      roles: RoleDto[];
      guardrails: GuardrailDto[];
    },
    options?: { expectedSeq?: number },
  ) => void;
  openSettings: (tab?: SettingsTabAlias) => void;
  closeSettings: () => void;
  setSettingsTab: (tab: SettingsTabAlias) => void;
  updateSettings: (
    patch: Partial<AppSettings>,
    options?: { silent?: boolean },
  ) => Promise<void>;
  stepFontScale: (dir: 1 | -1 | 0) => Promise<void>;
  loadProjectExtras: (projectId: string) => Promise<void>;
  importPresetRoles: (roleIds?: string[]) => Promise<boolean>;
  upsertRole: (input: RoleUpsertInput) => Promise<RoleDto | null>;
  toggleRoleEnabled: (roleId: string, enabled: boolean) => Promise<void>;
  deleteRole: (roleId: string, confirm?: boolean) => Promise<{ deleted: boolean; affectedProjects?: Array<{ id: string; name: string }> }>;
  upsertMemory: (input: {
    projectId: string;
    id?: string;
    memoryType: 'must_do' | 'must_not';
    content: string;
    source?: string;
  }) => Promise<void>;
  toggleMemory: (projectId: string, memoryId: string, enabled: boolean) => Promise<void>;
  deleteMemory: (projectId: string, memoryId: string) => Promise<void>;
  upsertGuardrail: (input: {
    id?: string;
    ruleName: string;
    patternType: 'command_regex' | 'path_glob' | 'builtin_outside_wt' | 'builtin_prompt_rule';
    patternValue: string;
    enabled?: boolean;
  }) => Promise<void>;
  deleteGuardrail: (guardrailId: string) => Promise<void>;
  resetGuardrails: () => Promise<void>;
  setProjectGuardrailOverride: (
    projectId: string,
    guardrailId: string,
    enabled: boolean | null,
  ) => Promise<void>;
  removeWorktree: (projectId: string, reqId: number) => Promise<void>;
  exportBackup: (filePath?: string) => Promise<string | null>;
  previewImportBackup: (filePath?: string) => Promise<BackupPreviewResponse | null>;
  applyImportBackup: (
    mode: 'merge' | 'overwrite',
  ) => Promise<BackupApplyResponse | null>;
  checkUpdates: () => Promise<void>;
  downloadUpdate: () => Promise<void>;
  installUpdate: () => Promise<void>;
  clearUpdaterBlocking: () => void;
  clearCodexOverrideWarning: () => void;
  setUpdaterState: (state: UpdaterStateEvent) => void;
}

type SettingsUpdatedListener = (
  patch: Partial<AppSettings>,
  saved: AppSettings,
) => Promise<void> | void;

const settingsUpdatedListeners = new Set<SettingsUpdatedListener>();
let settingsMutationSeq = 0;

/** Returns a monotonic sequence number bumped on every local settings mutation. */
export function getSettingsMutationSeq(): number {
  return settingsMutationSeq;
}

/** Subscribes to persisted AppSettings updates without introducing cross-store import cycles. */
export function registerSettingsUpdatedListener(
  listener: SettingsUpdatedListener,
): () => void {
  settingsUpdatedListeners.add(listener);
  return () => settingsUpdatedListeners.delete(listener);
}

export function resolveColorPalette(raw: unknown): ColorPalette {
  if (typeof raw === 'string' && (COLOR_PALETTES as readonly string[]).includes(raw)) {
    return raw as ColorPalette;
  }
  return DEFAULT_COLOR_PALETTE;
}

export function applyThemeAndScaleToDom(
  settings: Pick<AppSettings, 'themeMode' | 'fontScale'> & { colorPalette?: AppSettings['colorPalette'] },
): void {
  if (typeof document === 'undefined') return;
  const resolvedTheme = resolveEffectiveTheme(settings.themeMode);
  const resolvedPalette = resolveColorPalette(settings.colorPalette);
  const scale = parseFontScaleInput(settings.fontScale) ?? FONT_SCALE_DEFAULT;
  document.documentElement.dataset.palette = resolvedPalette;
  document.documentElement.dataset.theme = resolvedTheme;
  document.documentElement.dataset.scale = String(Math.round(scale * 100));
  document.documentElement.style.fontSize = `${(14 * scale).toFixed(2)}px`;
}

export const useSettingsStore = create<SettingsState>((set, get) => ({
  view: 'workspace',
  settingsTab: 'router',
  settings: DEFAULT_APP_SETTINGS,
  roles: [],
  guardrails: [],
  memories: [],
  worktrees: [],
  backupPreview: null,
  codexOverrideWarning: null,
  updaterState: { status: 'idle' },
  updaterBlockingCount: 0,

  hydrateFromBootstrap: ({ settings, roles, guardrails }, options) => {
    const keepNewerSettings =
      options?.expectedSeq !== undefined && options.expectedSeq !== settingsMutationSeq;
    if (keepNewerSettings) {
      set({ roles, guardrails });
      return;
    }
    applyThemeAndScaleToDom(settings);
    set({ settings, roles, guardrails });
  },

  openSettings: (tab = 'general') =>
    set({ view: 'settings', settingsTab: normalizeSettingsTab(tab) }),
  closeSettings: () => set({ view: 'workspace' }),
  setSettingsTab: (tab) => set({ settingsTab: normalizeSettingsTab(tab) }),

  updateSettings: async (patch, options) => {
    const mySeq = ++settingsMutationSeq;
    const prev = get().settings;
    const optimistic = { ...prev, ...patch };
    applyThemeAndScaleToDom(optimistic);
    set({
      settings: optimistic,
      ...(patch.codexPathOverride !== undefined ? { codexOverrideWarning: null } : {}),
    });

    const res = await window.beeclaw.updateSettings(patch);
    if (!res.ok) {
      if (settingsMutationSeq === mySeq) {
        applyThemeAndScaleToDom(prev);
        set({ settings: prev });
      }
      useOverlayStore.getState().pushToast('danger', res.error.message);
      return;
    }
    if (settingsMutationSeq === mySeq) {
      applyThemeAndScaleToDom(res.data);
      set({ settings: res.data });
    }
    await Promise.all(
      Array.from(settingsUpdatedListeners).map((listener) => listener(patch, res.data)),
    );
    if (!options?.silent) {
      useOverlayStore.getState().pushToast('success', '已保存设置');
    }
  },

  stepFontScale: async (dir) => {
    const current = parseFontScaleInput(get().settings.fontScale) ?? FONT_SCALE_DEFAULT;
    const nextScale =
      dir === 0
        ? FONT_SCALE_DEFAULT
        : clampAndStepFontScale(current + dir * FONT_SCALE_STEP);
    await get().updateSettings({ fontScale: nextScale });
  },

  loadProjectExtras: async (projectId) => {
    const [memRes, wtRes, grdRes] = await Promise.all([
      window.beeclaw.listMemories({ projectId }),
      window.beeclaw.listWorktrees({ projectId }),
      window.beeclaw.listGuardrails({ projectId }),
    ]);
    set((state) => ({
      memories: memRes.ok ? memRes.data : state.memories,
      worktrees: wtRes.ok ? wtRes.data : state.worktrees,
      guardrails: grdRes.ok ? grdRes.data : state.guardrails,
    }));
  },

  importPresetRoles: async (roleIds) => {
    const prevIds = new Set(get().roles.map((r) => r.id));
    const res = await window.beeclaw.importPresetRoles(
      roleIds ? { roleIds } : undefined,
    );
    if (!res.ok) {
      useOverlayStore.getState().pushToast('danger', res.error.message);
      return false;
    }
    const addedCount = res.data.filter((r) => !prevIds.has(r.id)).length;
    set({ roles: res.data });
    useOverlayStore
      .getState()
      .pushToast(
        addedCount > 0 ? 'success' : 'info',
        addedCount > 0
          ? `已导入 ${addedCount} 个内置预设角色`
          : '所选内置角色均已存在于角色库',
      );
    return true;
  },

  upsertRole: async (input) => {
    const res = await window.beeclaw.upsertRole(input);
    if (!res.ok) {
      useOverlayStore.getState().pushToast('danger', res.error.message);
      return null;
    }
    const listRes = await window.beeclaw.listRoles();
    if (listRes.ok) {
      set({ roles: listRes.data });
    }
    useOverlayStore.getState().pushToast('success', '角色已保存（下一次对话生效）');
    return res.data;
  },

  toggleRoleEnabled: async (roleId, enabled) => {
    const res = await window.beeclaw.toggleRoleEnabled({ roleId, enabled });
    if (!res.ok) {
      useOverlayStore.getState().pushToast('danger', res.error.message);
      return;
    }
    set((state) => ({
      roles: state.roles.map((r) => (r.id === roleId ? res.data : r)),
    }));
  },

  deleteRole: async (roleId, confirm = false) => {
    const res = await window.beeclaw.deleteRole({ roleId, confirm });
    if (!res.ok) {
      useOverlayStore.getState().pushToast('danger', res.error.message);
      return { deleted: false };
    }
    if (res.data.deleted) {
      set((state) => ({
        roles: state.roles.filter((r) => r.id !== roleId),
      }));
    }
    return {
      deleted: res.data.deleted,
      affectedProjects: res.data.affectedProjects,
    };
  },

  upsertMemory: async (input) => {
    const res = await window.beeclaw.upsertMemory({
      ...input,
      source: input.source ?? '手动添加',
      enabled: true,
    });
    if (!res.ok) {
      useOverlayStore.getState().pushToast('danger', res.error.message);
      return;
    }
    await get().loadProjectExtras(input.projectId);
  },

  toggleMemory: async (projectId, memoryId, enabled) => {
    const res = await window.beeclaw.toggleMemory({ projectId, memoryId, enabled });
    if (!res.ok) return;
    set((state) => ({
      memories: state.memories.map((m) => (m.id === memoryId ? res.data : m)),
    }));
  },

  deleteMemory: async (projectId, memoryId) => {
    const res = await window.beeclaw.deleteMemory({ projectId, memoryId });
    if (!res.ok) return;
    set((state) => ({
      memories: state.memories.filter((m) => m.id !== memoryId),
    }));
  },

  upsertGuardrail: async (input) => {
    const res = await window.beeclaw.upsertGuardrail({
      ...input,
      enabled: input.enabled ?? true,
    });
    if (!res.ok) {
      useOverlayStore.getState().pushToast('danger', res.error.message);
      return;
    }
    const listRes = await window.beeclaw.listGuardrails();
    if (listRes.ok) set({ guardrails: listRes.data });
  },

  deleteGuardrail: async (guardrailId) => {
    const res = await window.beeclaw.deleteGuardrail({ guardrailId });
    if (!res.ok) return;
    set((state) => ({
      guardrails: state.guardrails.filter((g) => g.id !== guardrailId),
    }));
  },

  resetGuardrails: async () => {
    const res = await window.beeclaw.resetGuardrails();
    if (res.ok) {
      set({ guardrails: res.data });
      useOverlayStore.getState().pushToast('success', '已恢复默认 10 条护栏清单');
    }
  },

  setProjectGuardrailOverride: async (projectId, guardrailId, enabled) => {
    const res = await window.beeclaw.setProjectGuardrailOverride({
      projectId,
      guardrailId,
      enabled,
    });
    if (res.ok) set({ guardrails: res.data });
  },

  removeWorktree: async (projectId, reqId) => {
    const res = await window.beeclaw.removeWorktree({
      projectId,
      reqId,
      deleteBranch: false,
    });
    if (!res.ok) {
      useOverlayStore.getState().pushToast('danger', res.error.message);
      return;
    }
    await get().loadProjectExtras(projectId);
    useOverlayStore.getState().pushToast('success', `已安全移除 #${reqId} 的 worktree`);
  },

  exportBackup: async (filePath) => {
    const res = await window.beeclaw.exportBackup(filePath ? { filePath } : {});
    if (!res.ok) {
      useOverlayStore.getState().pushToast('danger', res.error.message);
      return null;
    }
    if (res.data) {
      useOverlayStore.getState().pushToast('success', `已导出配置备份：${res.data.filePath}`);
      return res.data.filePath;
    }
    return null;
  },

  previewImportBackup: async (filePath) => {
    const res = await window.beeclaw.previewImportBackup(filePath ? { filePath } : {});
    if (!res.ok) {
      useOverlayStore.getState().pushToast('danger', res.error.message);
      return null;
    }
    if (!res.data) return null;
    set({ backupPreview: res.data });
    useOverlayStore.getState().setBackupPreviewModalOpen(true);
    return res.data;
  },

  applyImportBackup: async (mode) => {
    const preview = get().backupPreview;
    if (!preview) return null;
    const res = await window.beeclaw.applyImportBackup({
      previewToken: preview.previewToken,
      filePath: preview.filePath,
      mode,
    });
    if (!res.ok) {
      useOverlayStore.getState().pushToast('danger', res.error.message);
      return null;
    }
    set({
      backupPreview: null,
      codexOverrideWarning: res.data.codexOverrideWarning ?? null,
    });
    useOverlayStore.getState().setBackupPreviewModalOpen(false);
    useOverlayStore.getState().pushToast(
      'success',
      `${mode === 'merge' ? '合并导入' : '覆盖恢复'}成功，已自动生成回滚快照`,
    );
    if (res.data.codexOverrideWarning) {
      useOverlayStore.getState().pushToast('warning', res.data.codexOverrideWarning);
    }
    return res.data;
  },

  checkUpdates: async () => {
    set({ updaterBlockingCount: 0 });
    const res = await window.beeclaw.checkUpdates();
    if (res.ok) {
      set({ updaterState: res.data });
    } else {
      useOverlayStore.getState().pushToast('danger', res.error.message);
    }
  },

  downloadUpdate: async () => {
    set({ updaterBlockingCount: 0 });
    const res = await window.beeclaw.downloadUpdate();
    if (res.ok) {
      set({ updaterState: res.data });
    } else {
      useOverlayStore.getState().pushToast('danger', res.error.message);
    }
  },

  installUpdate: async () => {
    const res = await window.beeclaw.installUpdate({ confirm: true });
    if (!res.ok) {
      const details = res.error.details as { blockingCount?: number } | undefined;
      if (details?.blockingCount && details.blockingCount > 0) {
        set({ updaterBlockingCount: details.blockingCount });
      }
      useOverlayStore.getState().pushToast('danger', res.error.message);
      return;
    }
    set({ updaterBlockingCount: 0 });
  },

  clearUpdaterBlocking: () => set({ updaterBlockingCount: 0 }),

  clearCodexOverrideWarning: () => set({ codexOverrideWarning: null }),

  setUpdaterState: (updaterState) => set({ updaterState }),
}));
