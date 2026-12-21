import { contextBridge, ipcRenderer, webUtils, type IpcRendererEvent } from 'electron';
import { IPC_CHANNELS, IPC_EVENTS } from '@shared/ipc-channels';
import type {
  BeeclawApi,
  GuardrailPendingEvent,
  MessageUpsertedEvent,
  NavigateToRequirementEvent,
  ProjectBranchChangedEvent,
  RequirementUpdatedEvent,
  RouterStreamEvent,
  SystemBannerChangedEvent,
  UpdaterStateEvent,
  WorkerEventsBatchEvent,
} from '@shared/ipc';

function subscribe<T>(channel: string, cb: (payload: T) => void): () => void {
  const listener = (_event: IpcRendererEvent, payload: T) => {
    cb(payload);
  };
  ipcRenderer.on(channel, listener);
  return () => {
    ipcRenderer.removeListener(channel, listener);
  };
}

const api: BeeclawApi = {
  bootstrap: () => ipcRenderer.invoke(IPC_CHANNELS.APP_BOOTSTRAP),
  getHealth: () => ipcRenderer.invoke(IPC_CHANNELS.APP_GET_HEALTH),
  getEffectivePath: () => ipcRenderer.invoke(IPC_CHANNELS.APP_GET_EFFECTIVE_PATH),
  pickProjectFolder: () => ipcRenderer.invoke(IPC_CHANNELS.PROJECT_PICK_FOLDER),
  registerProjectPath: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.PROJECT_REGISTER_PATH, input),
  switchProject: (input) => ipcRenderer.invoke(IPC_CHANNELS.PROJECT_SWITCH, input),
  updateProject: (input) => ipcRenderer.invoke(IPC_CHANNELS.PROJECT_UPDATE, input),
  removeProject: (input) => ipcRenderer.invoke(IPC_CHANNELS.PROJECT_REMOVE, input),

  listRoles: () => ipcRenderer.invoke(IPC_CHANNELS.ROLE_LIST),
  upsertRole: (input) => ipcRenderer.invoke(IPC_CHANNELS.ROLE_UPSERT, input),
  toggleRoleEnabled: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.ROLE_TOGGLE_ENABLED, input),
  deleteRole: (input) => ipcRenderer.invoke(IPC_CHANNELS.ROLE_DELETE, input),
  importPresetRoles: (input) => ipcRenderer.invoke(IPC_CHANNELS.ROLE_IMPORT_PRESETS, input),

  listMemories: (input) => ipcRenderer.invoke(IPC_CHANNELS.MEMORY_LIST, input),
  upsertMemory: (input) => ipcRenderer.invoke(IPC_CHANNELS.MEMORY_UPSERT, input),
  toggleMemory: (input) => ipcRenderer.invoke(IPC_CHANNELS.MEMORY_TOGGLE, input),
  deleteMemory: (input) => ipcRenderer.invoke(IPC_CHANNELS.MEMORY_DELETE, input),

  listGuardrails: (input) => ipcRenderer.invoke(IPC_CHANNELS.GUARDRAIL_LIST, input),
  upsertGuardrail: (input) => ipcRenderer.invoke(IPC_CHANNELS.GUARDRAIL_UPSERT, input),
  deleteGuardrail: (input) => ipcRenderer.invoke(IPC_CHANNELS.GUARDRAIL_DELETE, input),
  resetGuardrails: () => ipcRenderer.invoke(IPC_CHANNELS.GUARDRAIL_RESET),
  setProjectGuardrailOverride: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.GUARDRAIL_SET_PROJECT_OVERRIDE, input),

  listSessions: (input) => ipcRenderer.invoke(IPC_CHANNELS.SESSION_LIST, input),
  searchSessions: (input) => ipcRenderer.invoke(IPC_CHANNELS.SESSION_SEARCH, input),
  createSession: (input) => ipcRenderer.invoke(IPC_CHANNELS.SESSION_CREATE, input),
  renameSession: (input) => ipcRenderer.invoke(IPC_CHANNELS.SESSION_RENAME, input),
  deleteSession: (input) => ipcRenderer.invoke(IPC_CHANNELS.SESSION_DELETE, input),
  listMessages: (input) => ipcRenderer.invoke(IPC_CHANNELS.SESSION_LIST_MESSAGES, input),
  listMessagesPage: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.SESSION_LIST_MESSAGES_PAGE, input),
  getPathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return '';
    }
  },
  getDraft: (input) => ipcRenderer.invoke(IPC_CHANNELS.SESSION_GET_DRAFT, input),
  saveDraft: (input) => ipcRenderer.invoke(IPC_CHANNELS.SESSION_SAVE_DRAFT, input),
  attachFiles: (input) => ipcRenderer.invoke(IPC_CHANNELS.SESSION_ATTACH_FILES, input),
  cacheImage: (input) => ipcRenderer.invoke(IPC_CHANNELS.SESSION_CACHE_IMAGE, input),

  sendChat: (input) => ipcRenderer.invoke(IPC_CHANNELS.CHAT_SEND, input),
  stopRouter: (input) => ipcRenderer.invoke(IPC_CHANNELS.CHAT_STOP_ROUTER, input),
  retryChat: (input) => ipcRenderer.invoke(IPC_CHANNELS.CHAT_RETRY, input),

  resolveConfirmCard: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.CARD_RESOLVE_CONFIRM, input),
  resolveMemoryCard: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.CARD_RESOLVE_MEMORY, input),
  submitDecisionCard: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.CARD_SUBMIT_DECISION, input),
  resolveGuardrailCard: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.CARD_RESOLVE_GUARDRAIL, input),

  listRequirements: (input) => ipcRenderer.invoke(IPC_CHANNELS.REQ_LIST, input),
  listProjectRequirements: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.REQ_LIST_PROJECT, input),
  getRequirementDetail: (input) => ipcRenderer.invoke(IPC_CHANNELS.REQ_GET_DETAIL, input),
  getRequirementDiffSummary: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.REQ_GET_DIFF_SUMMARY, input),
  getRequirementDiffFile: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.REQ_GET_DIFF_FILE, input),
  pinRequirement: (input) => ipcRenderer.invoke(IPC_CHANNELS.REQ_PIN, input),
  stopRequirement: (input) => ipcRenderer.invoke(IPC_CHANNELS.REQ_STOP, input),
  retryRequirement: (input) => ipcRenderer.invoke(IPC_CHANNELS.REQ_RETRY, input),
  approveStage: (input) => ipcRenderer.invoke(IPC_CHANNELS.REQ_APPROVE_STAGE, input),
  sendDirect: (input) => ipcRenderer.invoke(IPC_CHANNELS.REQ_SEND_DIRECT, input),
  interruptAndDeliver: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.REQ_INTERRUPT_AND_DELIVER, input),
  commitFinal: (input) => ipcRenderer.invoke(IPC_CHANNELS.REQ_COMMIT_FINAL, input),
  archiveFinal: (input) => ipcRenderer.invoke(IPC_CHANNELS.REQ_ARCHIVE_FINAL, input),
  getCommitContext: (input) => ipcRenderer.invoke(IPC_CHANNELS.REQ_GET_COMMIT_CONTEXT, input),
  getHandoffDocument: (input) => ipcRenderer.invoke(IPC_CHANNELS.DOC_GET_HANDOFF, input),
  exportDocument: (input) => ipcRenderer.invoke(IPC_CHANNELS.DOC_EXPORT, input),
  openDocumentInBrowser: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.DOC_OPEN_IN_BROWSER, input),
  pauseAll: (input) => ipcRenderer.invoke(IPC_CHANNELS.REQ_PAUSE_ALL, input),
  pauseAllProjects: () => ipcRenderer.invoke(IPC_CHANNELS.REQ_PAUSE_ALL_PROJECTS),
  resumeAll: (input) => ipcRenderer.invoke(IPC_CHANNELS.REQ_RESUME_ALL, input),
  recoverInterrupted: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.REQ_RECOVER_INTERRUPTED, input),

  listWorktrees: (input) => ipcRenderer.invoke(IPC_CHANNELS.WORKTREE_LIST, input),
  removeWorktree: (input) => ipcRenderer.invoke(IPC_CHANNELS.WORKTREE_REMOVE, input),
  openExternal: (input) => ipcRenderer.invoke(IPC_CHANNELS.EXT_OPEN, input),

  updateSettings: (input) => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_UPDATE, input),
  recheckEngine: () => ipcRenderer.invoke(IPC_CHANNELS.ENGINE_RECHECK),
  listEngineModels: (input) => ipcRenderer.invoke(IPC_CHANNELS.ENGINE_LIST_MODELS, input),
  refreshUsage: (input) => ipcRenderer.invoke(IPC_CHANNELS.USAGE_REFRESH, input),
  exportBackup: (input) => ipcRenderer.invoke(IPC_CHANNELS.BACKUP_EXPORT, input),
  previewImportBackup: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.BACKUP_PREVIEW_IMPORT, input),
  applyImportBackup: (input) => ipcRenderer.invoke(IPC_CHANNELS.BACKUP_APPLY_IMPORT, input),
  checkUpdates: () => ipcRenderer.invoke(IPC_CHANNELS.UPDATER_CHECK),
  downloadUpdate: () => ipcRenderer.invoke(IPC_CHANNELS.UPDATER_DOWNLOAD),
  installUpdate: (input) => ipcRenderer.invoke(IPC_CHANNELS.UPDATER_INSTALL, input),
  openLogsDir: () => ipcRenderer.invoke(IPC_CHANNELS.LOGS_OPEN_DIR),
  setActiveDrawer: (input) => ipcRenderer.invoke(IPC_CHANNELS.UI_SET_ACTIVE_DRAWER, input),

  onRouterStream: (cb) => subscribe<RouterStreamEvent>(IPC_EVENTS.ROUTER_STREAM, cb),
  onRequirementUpdated: (cb) =>
    subscribe<RequirementUpdatedEvent>(IPC_EVENTS.REQUIREMENT_UPDATED, cb),
  onWorkerEventsBatch: (cb) =>
    subscribe<WorkerEventsBatchEvent>(IPC_EVENTS.WORKER_EVENTS_BATCH, cb),
  onGuardrailPending: (cb) =>
    subscribe<GuardrailPendingEvent>(IPC_EVENTS.GUARDRAIL_PENDING, cb),
  onProjectBranchChanged: (cb) =>
    subscribe<ProjectBranchChangedEvent>(IPC_EVENTS.PROJECT_BRANCH_CHANGED, cb),
  onUpdaterState: (cb) => subscribe<UpdaterStateEvent>(IPC_EVENTS.UPDATER_STATE, cb),
  onNavigateToRequirement: (cb) =>
    subscribe<NavigateToRequirementEvent>(IPC_EVENTS.NAVIGATE_TO_REQUIREMENT, cb),
  onSystemBannerChanged: (cb) =>
    subscribe<SystemBannerChangedEvent>(IPC_EVENTS.SYSTEM_BANNER_CHANGED, cb),
  onMessageUpserted: (cb) => subscribe<MessageUpsertedEvent>(IPC_EVENTS.MESSAGE_UPSERTED, cb),
};

contextBridge.exposeInMainWorld('beeclaw', api);
