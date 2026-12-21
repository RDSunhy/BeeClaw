import { z } from 'zod';
import {
  AllowedAppSettingsSchema,
  BackupApplyRequestSchema,
  BackupApplyResponseSchema,
  BackupPreviewResponseSchema,
  type AppSettings,
  type BackupApplyRequest,
  type BackupApplyResponse,
  type BackupPreviewResponse,
} from './backup';
import {
  CommitContextDtoSchema,
  DeliveryLevelSchema,
  DiffFileContentResponseSchema,
  DiffSummaryResponseSchema,
  DraftFileSchema,
  DraftImageSchema,
  DraftPasteSchema,
  EngineTypeSchema,
  HandoffDocumentDtoSchema,
  MemoryTypeSchema,
  PatternTypeSchema,
  PipelineNodeSpecSchema,
  PipelineTemplateIdSchema,
  RoleUpsertSchema,
  SessionDraftSchema,
  WorkspaceModeSchema,
  type CommitContextDto,
  type DiffFileContentResponse,
  type DiffSummaryResponse,
  type DraftFile,
  type DraftImage,
  type EngineHealthDto,
  type EngineModelCatalogDto,
  type GlobalCapsuleSummary,
  type GuardrailDto,
  type HandoffDocumentDto,
  type MemoryDto,
  type MessageDto,
  type ProjectDto,
  type RequirementCardDto,
  type RequirementDetailDto,
  type RoleDto,
  type RoleUpsertInput,
  type SessionDraft,
  type SessionDto,
  type UsageSummaryDto,
  type WorkerEventDto,
  type WorktreeSummaryDto,
} from './domain';
import type { Result } from './result';
export { IPC_CHANNELS, IPC_EVENTS } from './ipc-channels';

export const ProjectSwitchRequestSchema = z.object({
  targetProjectId: z.string().min(1),
  confirmPause: z.boolean().default(false),
});

export const ProjectRegisterPathRequestSchema = z.object({
  rootPath: z.string().min(1),
});

export const ProjectUpdateRequestSchema = z.object({
  projectId: z.string().min(1),
  name: z.string().trim().min(1).max(80).optional(),
  branchTemplate: z.string().trim().min(1).max(80).optional(),
  worktreeDir: z.string().trim().min(1).max(260).optional(),
  initScript: z.string().max(4000).optional(),
  routerNote: z.string().max(8000).optional(),
  allowWorkerNetwork: z.boolean().optional(),
  guardrailOverride: z.boolean().optional(),
  defaultWorkspaceMode: WorkspaceModeSchema.optional(),
  enabledRoleIds: z.array(z.string().min(1)).optional(),
  writableRoots: z.array(z.string().min(1)).optional(),
});

export const ProjectRemoveRequestSchema = z.object({
  projectId: z.string().min(1),
});

export const RoleToggleRequestSchema = z.object({
  roleId: z.string().min(1),
  enabled: z.boolean(),
});

export const RoleDeleteRequestSchema = z.object({
  roleId: z.string().min(1),
  confirm: z.boolean().default(false),
});

export const RoleImportPresetsRequestSchema = z
  .object({
    roleIds: z.array(z.string().min(1)).optional(),
  })
  .optional();

export const MemoryListRequestSchema = z.object({
  projectId: z.string().min(1),
});

export const MemoryUpsertRequestSchema = z.object({
  projectId: z.string().min(1),
  id: z.string().min(1).optional(),
  memoryType: MemoryTypeSchema,
  content: z.string().trim().min(1).max(500),
  source: z.string().trim().min(1).max(120).default('手动添加'),
  enabled: z.boolean().default(true),
});

export const MemoryToggleRequestSchema = z.object({
  projectId: z.string().min(1),
  memoryId: z.string().min(1),
  enabled: z.boolean(),
});

export const MemoryDeleteRequestSchema = z.object({
  projectId: z.string().min(1),
  memoryId: z.string().min(1),
});

export const GuardrailListRequestSchema = z.object({
  projectId: z.string().min(1).optional(),
});

export const GuardrailUpsertRequestSchema = z.object({
  id: z.string().min(1).optional(),
  ruleName: z.string().trim().min(1).max(120),
  patternType: PatternTypeSchema,
  patternValue: z.string().trim().min(1).max(500),
  enabled: z.boolean().default(true),
});

export const GuardrailDeleteRequestSchema = z.object({
  guardrailId: z.string().min(1),
});

export const GuardrailProjectOverrideRequestSchema = z.object({
  projectId: z.string().min(1),
  guardrailId: z.string().min(1),
  enabled: z.boolean().nullable(),
});

export const SessionListRequestSchema = z.object({
  projectId: z.string().min(1),
});

export const SessionSearchRequestSchema = z.object({
  projectId: z.string().min(1),
  query: z.string().max(200),
});

export const SessionCreateRequestSchema = z.object({
  projectId: z.string().min(1),
  title: z.string().trim().min(1).max(80).optional(),
});

export const SessionRenameRequestSchema = z.object({
  projectId: z.string().min(1),
  sessionId: z.string().min(1),
  title: z.string().trim().min(1).max(80),
});

export const SessionDeleteRequestSchema = z.object({
  projectId: z.string().min(1),
  sessionId: z.string().min(1),
  confirmStopActive: z.boolean().default(false),
});

export const SessionScopedRequestSchema = z.object({
  projectId: z.string().min(1),
  sessionId: z.string().min(1),
});

export const SessionListMessagesPageRequestSchema = z.object({
  projectId: z.string().min(1),
  sessionId: z.string().min(1),
  limit: z.number().int().min(1).max(200).default(50),
  beforeMessageId: z.string().min(1).optional(),
});

export const SessionSaveDraftRequestSchema = z.object({
  projectId: z.string().min(1),
  sessionId: z.string().min(1),
  textContent: z.string(),
  images: z.array(DraftImageSchema).max(4),
  files: z.array(DraftFileSchema),
  pastes: z.array(DraftPasteSchema),
});

export const SessionAttachFilesRequestSchema = z.object({
  projectId: z.string().min(1),
  sessionId: z.string().min(1),
  filePaths: z.array(z.string().min(1)).optional(),
});

export const SessionCacheImageRequestSchema = z.object({
  projectId: z.string().min(1),
  sessionId: z.string().min(1),
  name: z.string().min(1),
  mimeType: z.string().default('image/png'),
  base64Data: z.string().min(1),
});

export const ChatSendRequestSchema = z
  .object({
    projectId: z.string().min(1),
    sessionId: z.string().min(1),
    requestId: z.string().min(1),
    text: z.string().default(''),
    images: z.array(DraftImageSchema).max(4).default([]),
    files: z.array(DraftFileSchema).default([]),
    pastes: z.array(DraftPasteSchema).default([]),
  })
  .superRefine((val, ctx) => {
    const hasContent =
      val.text.trim().length > 0 ||
      val.images.length > 0 ||
      val.files.length > 0 ||
      val.pastes.length > 0;
    if (!hasContent) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['text'],
        message: 'Message content or attachment is required',
      });
    }
  });

export const ChatStopRequestSchema = z.object({
  projectId: z.string().min(1),
  sessionId: z.string().min(1),
});

export const ChatRetryRequestSchema = z.object({
  projectId: z.string().min(1),
  sessionId: z.string().min(1),
  messageId: z.string().min(1),
  requestId: z.string().min(1),
});

export const CardResolveConfirmRequestSchema = z.object({
  projectId: z.string().min(1),
  sessionId: z.string().min(1),
  msgId: z.string().min(1),
  cardVersion: z.number().int().min(1),
  requestId: z.string().min(1),
  action: z.enum(['confirm', 'revise']),
  customNote: z.string().trim().max(2000).optional(),
  stepToggles: z.record(z.string(), z.record(z.string(), z.boolean())).optional(),
  workspaceModes: z.record(z.string(), WorkspaceModeSchema).optional(),
  deliveryLevels: z.record(z.string(), DeliveryLevelSchema).optional(),
  pipelineOverrides: z
    .record(
      z.string(),
      z.object({
        templateId: PipelineTemplateIdSchema,
        steps: z.array(PipelineNodeSpecSchema).min(1),
      }),
    )
    .optional(),
});

export const CardResolveMemoryRequestSchema = z.object({
  projectId: z.string().min(1),
  sessionId: z.string().min(1),
  msgId: z.string().min(1),
  cardVersion: z.number().int().min(1),
  requestId: z.string().min(1),
  action: z.enum(['accept', 'reject']),
  editedContent: z.string().trim().max(500).optional(),
});

export const CardSubmitDecisionRequestSchema = z.object({
  projectId: z.string().min(1),
  sessionId: z.string().min(1),
  reqId: z.number().int().positive(),
  stageId: z.string().min(1),
  interactionId: z.string().min(1),
  requestId: z.string().min(1),
  answer: z.string().trim().min(1).max(4000),
  remember: z.boolean().default(false),
});

export const CardResolveGuardrailRequestSchema = z.object({
  projectId: z.string().min(1),
  sessionId: z.string().min(1),
  reqId: z.number().int().positive(),
  stageId: z.string().min(1),
  executionId: z.string().min(1),
  interactionId: z.string().min(1),
  requestId: z.string().min(1),
  decision: z.enum(['allow', 'deny']),
  reason: z.string().trim().max(2000).optional(),
  grantScope: z.enum(['stage', 'project']).optional(),
});

export const RequirementScopedRequestSchema = z.object({
  projectId: z.string().min(1),
  sessionId: z.string().min(1),
  reqId: z.number().int().positive(),
});

export const RequirementDiffFileRequestSchema = z.object({
  projectId: z.string().min(1),
  sessionId: z.string().min(1),
  reqId: z.number().int().positive(),
  filePath: z.string().min(1),
});

export const RequirementSendDirectRequestSchema = z.object({
  projectId: z.string().min(1),
  sessionId: z.string().min(1),
  reqId: z.number().int().positive(),
  actionType: z.enum(['rework', 'retry_hint']),
  message: z.string().trim().min(1).max(8000),
  targetRoleId: z.string().min(1).optional(),
  forceReadonly: z.boolean().default(false),
  images: z.array(DraftImageSchema).max(4).default([]),
});

export const RequirementCommitFinalRequestSchema = z.object({
  projectId: z.string().min(1),
  sessionId: z.string().min(1),
  reqId: z.number().int().positive(),
  commitMessage: z.string().trim().min(1).max(500),
  noVerify: z.boolean().default(false),
  amend: z.boolean().default(false),
});

export const RequirementArchiveFinalRequestSchema = z.object({
  projectId: z.string().min(1),
  sessionId: z.string().min(1),
  reqId: z.number().int().positive(),
  allowDirtyDirect: z.boolean().default(false),
});

export const DocGetHandoffRequestSchema = z.object({
  projectId: z.string().min(1),
  sessionId: z.string().min(1),
  reqId: z.number().int().positive(),
  stageId: z.string().min(1),
});

export const DocExportRequestSchema = z.object({
  projectId: z.string().min(1),
  sessionId: z.string().min(1),
  reqId: z.number().int().positive(),
  stageId: z.string().min(1),
  source: z.enum(['deliverable', 'handoff']).default('deliverable'),
  exportFormat: z.enum(['md', 'html']),
});

export const DocOpenInBrowserRequestSchema = z.object({
  projectId: z.string().min(1),
  sessionId: z.string().min(1),
  reqId: z.number().int().positive(),
  stageId: z.string().min(1),
});

export const ProjectOnlyRequestSchema = z.object({
  projectId: z.string().min(1),
});

export const WorktreeRemoveRequestSchema = z.object({
  projectId: z.string().min(1),
  reqId: z.number().int().positive(),
  deleteBranch: z.boolean().default(false),
});

export const ExternalOpenRequestSchema = z
  .object({
    projectId: z.string().min(1),
    reqId: z.number().int().positive(),
    kind: z.enum(['finder', 'editor', 'terminal', 'stage_doc']),
    stageId: z.string().min(1).optional(),
  })
  .superRefine((val, ctx) => {
    if (val.kind === 'stage_doc' && !val.stageId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['stageId'],
        message: 'stageId is required when opening a stage document',
      });
    }
  });

export const SettingsUpdateRequestSchema = AllowedAppSettingsSchema.partial();

export const EngineListModelsRequestSchema = z.object({
  engine: EngineTypeSchema,
  forceRefresh: z.boolean().optional().default(false),
});

export const BackupExportRequestSchema = z.object({
  filePath: z.string().min(1).optional(),
});

export const BackupPreviewImportRequestSchema = z.object({
  filePath: z.string().min(1).optional(),
});

export const UpdaterInstallRequestSchema = z.object({
  confirm: z.boolean().default(false),
});

export const UiSetActiveDrawerRequestSchema = z.object({
  reqId: z.number().int().positive().nullable(),
});

export interface MessagesPageResponse {
  messages: MessageDto[];
  hasMore: boolean;
  totalCount: number;
}

export interface EffectivePathDiagnosticsDto {
  platform: 'darwin' | 'linux' | 'win32' | string;
  delimiter: string;
  shellUsed: string | null;
  shellProbed: boolean;
  shellPathFound: boolean;
  extraPathConfigured: boolean;
  extraEntriesApplied: string[];
  extraEntriesMissing: string[];
  entries: string[];
  effectivePath: string;
}

export interface BootstrapPayload {
  projects: ProjectDto[];
  activeProject: ProjectDto | null;
  roles: RoleDto[];
  guardrails: GuardrailDto[];
  settings: AppSettings;
  engineHealth: EngineHealthDto;
  sessions: SessionDto[];
  activeSessionId: string | null;
  capsule: GlobalCapsuleSummary;
  usage: UsageSummaryDto;
  restartInterruptedCount: number;
  logsDir?: string;
}

export interface RouterStreamEvent {
  sessionId: string;
  messageId: string;
  phase: 'started' | 'thought' | 'text' | 'completed' | 'error' | 'aborted';
  message: MessageDto;
}

export interface RequirementUpdatedEvent {
  projectId: string;
  sessionId: string;
  requirement: RequirementCardDto;
  capsule: GlobalCapsuleSummary;
  usage?: UsageSummaryDto;
}

export interface WorkerEventsBatchEvent {
  projectId: string;
  sessionId: string;
  requirementId: number;
  stageId: string;
  events: WorkerEventDto[];
}

export interface GuardrailPendingEvent {
  projectId: string;
  sessionId: string;
  requirementId: number;
  stageId: string;
  executionId: string;
  interactionId: string;
  ruleName: string;
  commandOrPath: string;
}

export interface ProjectBranchChangedEvent {
  projectId: string;
  baseBranch: string;
}

export interface UpdaterStateEvent {
  status: 'idle' | 'checking' | 'available' | 'not-available' | 'downloading' | 'downloaded' | 'unsupported-unsigned' | 'error';
  version?: string;
  releaseNotes?: string;
  percent?: number;
  downloadUrl?: string;
  message?: string;
}

export interface NavigateToRequirementEvent {
  projectId: string;
  sessionId: string;
  requirementId: number;
}

export interface SystemBannerChangedEvent {
  restartInterruptedCount: number;
  completedWorktreeCount: number;
}

export interface MessageUpsertedEvent {
  sessionId: string;
  message: MessageDto;
  mode: 'insert' | 'update';
}

export interface CommitFinalResponse {
  requirement: RequirementCardDto;
  commitSha: string | null;
}

export interface BeeclawApi {
  bootstrap(): Promise<Result<BootstrapPayload>>;
  getHealth(): Promise<Result<EngineHealthDto>>;
  getEffectivePath(): Promise<Result<EffectivePathDiagnosticsDto>>;
  pickProjectFolder(): Promise<Result<ProjectDto | null>>;
  registerProjectPath(input: z.infer<typeof ProjectRegisterPathRequestSchema>): Promise<Result<ProjectDto>>;
  switchProject(input: z.infer<typeof ProjectSwitchRequestSchema>): Promise<Result<{
    switched: boolean;
    requiresConfirm?: boolean;
    affectedRequirements?: RequirementCardDto[];
    activeProject?: ProjectDto;
  }>>;
  updateProject(input: z.infer<typeof ProjectUpdateRequestSchema>): Promise<Result<ProjectDto>>;
  removeProject(input: z.infer<typeof ProjectRemoveRequestSchema>): Promise<Result<{ removedProjectId: string }>>;

  listRoles(): Promise<Result<RoleDto[]>>;
  upsertRole(input: RoleUpsertInput): Promise<Result<RoleDto>>;
  toggleRoleEnabled(input: z.infer<typeof RoleToggleRequestSchema>): Promise<Result<RoleDto>>;
  deleteRole(input: z.infer<typeof RoleDeleteRequestSchema>): Promise<Result<{
    deleted: boolean;
    requiresConfirm?: boolean;
    affectedProjects: Array<{ id: string; name: string }>;
  }>>;
  importPresetRoles(
    input?: z.infer<typeof RoleImportPresetsRequestSchema>,
  ): Promise<Result<RoleDto[]>>;

  listMemories(input: z.infer<typeof MemoryListRequestSchema>): Promise<Result<MemoryDto[]>>;
  upsertMemory(input: z.infer<typeof MemoryUpsertRequestSchema>): Promise<Result<MemoryDto>>;
  toggleMemory(input: z.infer<typeof MemoryToggleRequestSchema>): Promise<Result<MemoryDto>>;
  deleteMemory(input: z.infer<typeof MemoryDeleteRequestSchema>): Promise<Result<{ deletedId: string }>>;

  listGuardrails(input?: z.infer<typeof GuardrailListRequestSchema>): Promise<Result<GuardrailDto[]>>;
  upsertGuardrail(input: z.infer<typeof GuardrailUpsertRequestSchema>): Promise<Result<GuardrailDto>>;
  deleteGuardrail(input: z.infer<typeof GuardrailDeleteRequestSchema>): Promise<Result<{ deletedId: string }>>;
  resetGuardrails(): Promise<Result<GuardrailDto[]>>;
  setProjectGuardrailOverride(input: z.infer<typeof GuardrailProjectOverrideRequestSchema>): Promise<Result<GuardrailDto[]>>;

  listSessions(input: z.infer<typeof SessionListRequestSchema>): Promise<Result<SessionDto[]>>;
  searchSessions(
    input: z.infer<typeof SessionSearchRequestSchema>,
  ): Promise<Result<Array<SessionDto & { snippet?: string; matchedMessageId?: string }>>>;
  createSession(input: z.infer<typeof SessionCreateRequestSchema>): Promise<Result<SessionDto>>;
  renameSession(input: z.infer<typeof SessionRenameRequestSchema>): Promise<Result<SessionDto>>;
  deleteSession(input: z.infer<typeof SessionDeleteRequestSchema>): Promise<Result<{
    deleted: boolean;
    requiresConfirm?: boolean;
    activeRequirements?: RequirementCardDto[];
  }>>;
  listMessages(input: z.infer<typeof SessionScopedRequestSchema>): Promise<Result<MessageDto[]>>;
  listMessagesPage(
    input: z.input<typeof SessionListMessagesPageRequestSchema>,
  ): Promise<Result<MessagesPageResponse>>;
  getPathForFile?(file: File): string;
  getDraft(input: z.infer<typeof SessionScopedRequestSchema>): Promise<Result<SessionDraft>>;
  saveDraft(input: z.infer<typeof SessionSaveDraftRequestSchema>): Promise<Result<SessionDraft>>;
  attachFiles(input: z.infer<typeof SessionAttachFilesRequestSchema>): Promise<Result<{ images: DraftImage[]; files: DraftFile[] }>>;
  cacheImage(input: z.infer<typeof SessionCacheImageRequestSchema>): Promise<Result<DraftImage>>;

  sendChat(input: z.infer<typeof ChatSendRequestSchema>): Promise<Result<{ messageId: string; status: string }>>;
  stopRouter(input: z.infer<typeof ChatStopRequestSchema>): Promise<Result<{ stopped: boolean }>>;
  retryChat(input: z.infer<typeof ChatRetryRequestSchema>): Promise<Result<{ messageId: string; status: string }>>;

  resolveConfirmCard(input: z.infer<typeof CardResolveConfirmRequestSchema>): Promise<Result<{ ok: true; alreadyResolved?: boolean }>>;
  resolveMemoryCard(input: z.infer<typeof CardResolveMemoryRequestSchema>): Promise<Result<{ ok: true; alreadyResolved?: boolean; memory?: MemoryDto }>>;
  submitDecisionCard(input: z.infer<typeof CardSubmitDecisionRequestSchema>): Promise<Result<{ ok: true; alreadyResolved?: boolean }>>;
  resolveGuardrailCard(input: z.infer<typeof CardResolveGuardrailRequestSchema>): Promise<Result<{ ok: true; alreadyResolved?: boolean }>>;

  listRequirements(input: z.infer<typeof SessionScopedRequestSchema>): Promise<Result<RequirementCardDto[]>>;
  listProjectRequirements(input: z.infer<typeof ProjectOnlyRequestSchema>): Promise<Result<RequirementCardDto[]>>;
  getRequirementDetail(input: z.infer<typeof RequirementScopedRequestSchema>): Promise<Result<RequirementDetailDto>>;
  getRequirementDiffSummary(input: z.infer<typeof RequirementScopedRequestSchema>): Promise<Result<DiffSummaryResponse>>;
  getRequirementDiffFile(input: z.infer<typeof RequirementDiffFileRequestSchema>): Promise<Result<DiffFileContentResponse>>;
  pinRequirement(input: z.infer<typeof RequirementScopedRequestSchema>): Promise<Result<RequirementCardDto>>;
  stopRequirement(input: z.infer<typeof RequirementScopedRequestSchema>): Promise<Result<RequirementCardDto>>;
  retryRequirement(input: z.infer<typeof RequirementScopedRequestSchema>): Promise<Result<RequirementCardDto>>;
  approveStage(input: z.infer<typeof RequirementScopedRequestSchema>): Promise<Result<RequirementCardDto>>;
  sendDirect(input: z.infer<typeof RequirementSendDirectRequestSchema>): Promise<Result<RequirementCardDto>>;
  interruptAndDeliver(input: z.infer<typeof RequirementScopedRequestSchema>): Promise<Result<RequirementCardDto>>;
  commitFinal(input: z.input<typeof RequirementCommitFinalRequestSchema>): Promise<Result<CommitFinalResponse>>;
  archiveFinal(input: z.input<typeof RequirementArchiveFinalRequestSchema>): Promise<Result<CommitFinalResponse>>;
  getCommitContext(input: z.infer<typeof RequirementScopedRequestSchema>): Promise<Result<CommitContextDto>>;
  getHandoffDocument(input: z.infer<typeof DocGetHandoffRequestSchema>): Promise<Result<HandoffDocumentDto>>;
  exportDocument(input: z.input<typeof DocExportRequestSchema>): Promise<Result<{ savedPath: string | null }>>;
  openDocumentInBrowser(input: z.infer<typeof DocOpenInBrowserRequestSchema>): Promise<Result<{ ok: true }>>;
  pauseAll(input: z.infer<typeof ProjectOnlyRequestSchema>): Promise<Result<{ pausedCount: number }>>;
  pauseAllProjects(): Promise<Result<{ pausedCount: number }>>;
  resumeAll(input: z.infer<typeof ProjectOnlyRequestSchema>): Promise<Result<{ resumedCount: number }>>;
  recoverInterrupted(input: z.infer<typeof ProjectOnlyRequestSchema>): Promise<Result<{ recoveredCount: number }>>;

  listWorktrees(input: z.infer<typeof ProjectOnlyRequestSchema>): Promise<Result<WorktreeSummaryDto[]>>;
  removeWorktree(input: z.infer<typeof WorktreeRemoveRequestSchema>): Promise<Result<{ removedReqId: number }>>;
  openExternal(input: z.infer<typeof ExternalOpenRequestSchema>): Promise<Result<{ ok: true }>>;

  updateSettings(input: Partial<AppSettings>): Promise<Result<AppSettings>>;
  recheckEngine(): Promise<Result<EngineHealthDto>>;
  listEngineModels(input: z.input<typeof EngineListModelsRequestSchema>): Promise<Result<EngineModelCatalogDto>>;
  refreshUsage(input?: { projectId?: string; sessionId?: string }): Promise<Result<UsageSummaryDto>>;
  exportBackup(input?: z.infer<typeof BackupExportRequestSchema>): Promise<Result<{ filePath: string } | null>>;
  previewImportBackup(input?: z.infer<typeof BackupPreviewImportRequestSchema>): Promise<Result<BackupPreviewResponse | null>>;
  applyImportBackup(input: BackupApplyRequest): Promise<Result<BackupApplyResponse>>;
  checkUpdates(): Promise<Result<UpdaterStateEvent>>;
  downloadUpdate(): Promise<Result<UpdaterStateEvent>>;
  installUpdate(input: z.infer<typeof UpdaterInstallRequestSchema>): Promise<Result<{ started: boolean }>>;
  openLogsDir(): Promise<Result<{ ok: true; dirPath: string }>>;
  setActiveDrawer(input: z.infer<typeof UiSetActiveDrawerRequestSchema>): Promise<Result<{ ok: true }>>;

  onRouterStream(cb: (ev: RouterStreamEvent) => void): () => void;
  onRequirementUpdated(cb: (ev: RequirementUpdatedEvent) => void): () => void;
  onWorkerEventsBatch(cb: (ev: WorkerEventsBatchEvent) => void): () => void;
  onGuardrailPending(cb: (ev: GuardrailPendingEvent) => void): () => void;
  onProjectBranchChanged(cb: (ev: ProjectBranchChangedEvent) => void): () => void;
  onUpdaterState(cb: (ev: UpdaterStateEvent) => void): () => void;
  onNavigateToRequirement(cb: (ev: NavigateToRequirementEvent) => void): () => void;
  onSystemBannerChanged(cb: (ev: SystemBannerChangedEvent) => void): () => void;
  onMessageUpserted(cb: (ev: MessageUpsertedEvent) => void): () => void;
}

export {
  AllowedAppSettingsSchema,
  BackupApplyRequestSchema,
  BackupApplyResponseSchema,
  BackupPreviewResponseSchema,
  CommitContextDtoSchema,
  DeliveryLevelSchema,
  DiffFileContentResponseSchema,
  DiffSummaryResponseSchema,
  HandoffDocumentDtoSchema,
  RoleUpsertSchema,
  SessionDraftSchema,
};
