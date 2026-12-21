import { z } from 'zod';

export const RequirementStatusSchema = z.enum([
  'queued',
  'running',
  'decision',
  'review',
  'blocked',
  'failed',
  'interrupted',
  'paused',
  'completed',
  'stopped',
]);
export type RequirementStatus = z.infer<typeof RequirementStatusSchema>;

export const StageStatusSchema = z.enum([
  'queued',
  'running',
  'done',
  'returned',
  'failed',
  'stopped',
]);
export type StageStatus = z.infer<typeof StageStatusSchema>;

export const StageInputSourceSchema = z.enum([
  'router_dispatch',
  'router_handoff',
  'pipeline_advance',
  'review_rework',
  'direct_rework',
  'direct_retry_hint',
  'decision_reply',
  'guardrail_reply',
  'write_access_reply',
  'nudge_reminder',
  'shift_resume',
  'recovery_resume',
]);
export type StageInputSource = z.infer<typeof StageInputSourceSchema>;

export const NextOwnerSchema = z.enum(['worker', 'pipeline', 'user', 'none']);
export type NextOwner = z.infer<typeof NextOwnerSchema>;

export const PipelineTemplateIdSchema = z.enum([
  'solo_dev',
  'quick_dev',
  'standard_dev',
  'ui_dev',
  'analysis_only',
  'custom',
]);
export type PipelineTemplateId = z.infer<typeof PipelineTemplateIdSchema>;

export const PipelineGateModeSchema = z.enum(['auto', 'user_approve', 'verdict_gate']);
export type PipelineGateMode = z.infer<typeof PipelineGateModeSchema>;

export const ReviewVerdictSchema = z.enum([
  'pass',
  'changes_requested',
  'design_revision_needed',
]);
export type ReviewVerdict = z.infer<typeof ReviewVerdictSchema>;

export const StageOutcomeSchema = z.enum([
  'completed',
  'no_changes_needed',
  'blocked',
  'scope_exceeded',
]);
export type StageOutcome = z.infer<typeof StageOutcomeSchema>;

export const ReviewFindingSchema = z.object({
  severity: z.enum(['critical', 'major', 'minor']),
  file: z.string().optional(),
  line: z.number().int().positive().optional(),
  message: z.string().min(1),
  suggestion: z.string().optional(),
});
export type ReviewFinding = z.infer<typeof ReviewFindingSchema>;

export const PipelineNodeSpecSchema = z.object({
  nodeId: z.string().min(1),
  roleId: z.string().min(1),
  roleName: z.string().min(1),
  accessMode: z.enum(['write', 'read-only']),
  gateMode: PipelineGateModeSchema,
  skippable: z.boolean().default(true),
  enabled: z.boolean().default(true),
  stageGoal: z.string().optional(),
  onChangesRequested: z
    .object({
      targetNodeId: z.string().min(1),
      maxRounds: z.number().int().min(1).max(6).default(3),
    })
    .optional(),
  onDesignIssue: z
    .union([z.literal('ask_user'), z.object({ targetNodeId: z.string().min(1) })])
    .optional(),
});
export type PipelineNodeSpec = z.infer<typeof PipelineNodeSpecSchema>;

export const DeliveryLevelSchema = z.enum(['auto', 'brief', 'full']);
export type DeliveryLevel = z.infer<typeof DeliveryLevelSchema>;

export const EffectiveDeliveryModeSchema = z.enum(['none', 'brief', 'full']);
export type EffectiveDeliveryMode = z.infer<typeof EffectiveDeliveryModeSchema>;

export const RequirementPipelineSpecSchema = z.object({
  templateId: PipelineTemplateIdSchema,
  requiresCommit: z.boolean().default(true),
  deliveryLevel: DeliveryLevelSchema.default('auto'),
  nodes: z.array(PipelineNodeSpecSchema).min(1),
});
export type RequirementPipelineSpec = z.infer<typeof RequirementPipelineSpecSchema>;

export const StageDiagnosisSchema = z.object({
  rootCause: z.string().min(1),
  targetFiles: z.array(z.string()).default([]),
  fixPlan: z.string().min(1),
});
export type StageDiagnosis = z.infer<typeof StageDiagnosisSchema>;

export const PendingInteractionTypeSchema = z.enum(['decision', 'guardrail']);
export type PendingInteractionType = z.infer<typeof PendingInteractionTypeSchema>;

export const PauseReasonSchema = z.enum(['manual_global', 'project_switch']);
export type PauseReason = z.infer<typeof PauseReasonSchema>;

export const ReviewKindSchema = z.enum(['stage', 'final']);
export type ReviewKind = z.infer<typeof ReviewKindSchema>;

export const EngineTypeSchema = z.enum(['codex', 'mock']);
export type EngineType = z.infer<typeof EngineTypeSchema>;

export const ReasoningEffortSchema = z.string().trim().max(32);
export type ReasoningEffort = z.infer<typeof ReasoningEffortSchema>;

export const AccessModeSchema = z.enum(['write', 'read-only']);
export type AccessMode = z.infer<typeof AccessModeSchema>;

export const FlowModeSchema = z.enum(['auto', 'review']);
export type FlowMode = z.infer<typeof FlowModeSchema>;

export const DeliverableFormatSchema = z.enum(['structured_markdown', 'html']);
export type DeliverableFormat = z.infer<typeof DeliverableFormatSchema>;

export const WorkspaceModeSchema = z.enum(['direct', 'worktree']);
export type WorkspaceMode = z.infer<typeof WorkspaceModeSchema>;

export const DispatchConfirmModeSchema = z.enum(['always', 'smart', 'auto']);
export type DispatchConfirmMode = z.infer<typeof DispatchConfirmModeSchema>;

export const PatternTypeSchema = z.enum([
  'command_regex',
  'path_glob',
  'builtin_outside_wt',
  'builtin_prompt_rule',
]);
export type PatternType = z.infer<typeof PatternTypeSchema>;

export const MessageKindSchema = z.enum([
  'user',
  'router',
  'confirm',
  'memory',
  'error',
  'system_notice',
  'stage_delivery',
  'stage_handoff',
  'worker_decision',
  'guardrail_block',
  'blocked_alert',
]);
export type MessageKind = z.infer<typeof MessageKindSchema>;

export const WorkerEventTypeSchema = z.enum([
  'thinking',
  'message',
  'command',
  'file_change',
  'mcp_call',
  'decision',
  'guardrail',
  'direct_input',
  'error',
]);
export type WorkerEventType = z.infer<typeof WorkerEventTypeSchema>;

export const MemoryTypeSchema = z.enum(['must_do', 'must_not']);
export type MemoryType = z.infer<typeof MemoryTypeSchema>;

export const RoleSnapshotSchema = z.object({
  roleId: z.string().min(1),
  roleName: z.string().min(1),
  assignee: z.string(),
  engine: EngineTypeSchema,
  model: z.string(),
  reasoningEffort: ReasoningEffortSchema,
  accessMode: AccessModeSchema,
  guideMarkdown: z.string(),
  flowMode: FlowModeSchema,
  concurrencyLimit: z.number().int().min(1),
  deliverableFormat: DeliverableFormatSchema.optional(),
});
export type RoleSnapshot = z.infer<typeof RoleSnapshotSchema>;

export const RoleDtoSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  enabled: z.boolean(),
  nicknames: z.array(z.string()),
  description: z.string(),
  engine: EngineTypeSchema,
  engineLabel: z.string().min(1),
  model: z.string(),
  reasoningEffort: ReasoningEffortSchema,
  accessMode: AccessModeSchema,
  concurrencyLimit: z.number().int().min(1),
  flowMode: FlowModeSchema,
  deliverableFormat: DeliverableFormatSchema.default('structured_markdown'),
  guideMarkdown: z.string(),
  routable: z.boolean().default(true),
  scopeSummary: z.string().default(''),
  notScopeSummary: z.string().default(''),
  sortOrder: z.number().int(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type RoleDto = z.infer<typeof RoleDtoSchema>;

export const RoleUpsertSchema = z.object({
  id: z.string().min(1).optional(),
  name: z.string().trim().min(1).max(40),
  enabled: z.boolean().default(true),
  nicknames: z.array(z.string().trim().min(1)).max(32).default([]),
  description: z.string().trim().min(1).max(500),
  engine: EngineTypeSchema,
  model: z.string().trim().max(128).default(''),
  reasoningEffort: ReasoningEffortSchema.default('medium'),
  accessMode: AccessModeSchema.default('write'),
  concurrencyLimit: z.number().int().min(1).max(10).default(2),
  flowMode: FlowModeSchema.default('auto'),
  deliverableFormat: DeliverableFormatSchema.default('structured_markdown'),
  guideMarkdown: z.string().default(''),
  routable: z.boolean().default(true),
  scopeSummary: z.string().trim().max(300).default(''),
  notScopeSummary: z.string().trim().max(300).default(''),
  sortOrder: z.number().int().default(0),
});
export type RoleUpsert = z.infer<typeof RoleUpsertSchema>;
export type RoleUpsertInput = z.input<typeof RoleUpsertSchema>;

export const ProjectDtoSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  rootPath: z.string().min(1),
  pathMissing: z.boolean(),
  baseBranch: z.string().min(1),
  branchTemplate: z.string().min(1),
  worktreeDir: z.string().min(1),
  initScript: z.string(),
  routerNote: z.string(),
  allowWorkerNetwork: z.boolean(),
  guardrailOverride: z.boolean(),
  defaultWorkspaceMode: WorkspaceModeSchema.default('direct'),
  enabledRoleIds: z.array(z.string()),
  writableRoots: z.array(z.string()).default([]),
  isActive: z.boolean(),
  pausedCount: z.number().int().min(0),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ProjectDto = z.infer<typeof ProjectDtoSchema>;

export const DraftImageSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  localCachePath: z.string().min(1),
  mimeType: z.string().default('image/png'),
  sizeBytes: z.number().int().nonnegative().default(0),
});
export type DraftImage = z.infer<typeof DraftImageSchema>;

export const DraftFileSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  path: z.string().min(1),
  sizeBytes: z.number().int().nonnegative().default(0),
});
export type DraftFile = z.infer<typeof DraftFileSchema>;

export const DraftPasteSchema = z.object({
  id: z.string().min(1),
  content: z.string().min(1),
  lineCount: z.number().int().min(1),
});
export type DraftPaste = z.infer<typeof DraftPasteSchema>;

export const SessionDraftSchema = z.object({
  sessionId: z.string().min(1),
  textContent: z.string(),
  images: z.array(DraftImageSchema).max(4),
  files: z.array(DraftFileSchema),
  pastes: z.array(DraftPasteSchema),
  updatedAt: z.string(),
});
export type SessionDraft = z.infer<typeof SessionDraftSchema>;

export const SessionDtoSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  title: z.string().min(1),
  routerThreadId: z.string().nullable(),
  lastActiveAt: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  needYouCount: z.number().int().min(0).default(0),
  hasAbnormal: z.boolean().default(false),
  runningCount: z.number().int().min(0).default(0),
  queuedCount: z.number().int().min(0).default(0),
  reviewCount: z.number().int().min(0).default(0),
  totalRequirements: z.number().int().min(0).default(0),
  completedRequirements: z.number().int().min(0).default(0),
  activeRoleLabel: z.string().nullable().default(null),
  lastMessagePreview: z.string().nullable().default(null),
});
export type SessionDto = z.infer<typeof SessionDtoSchema>;

export const ThoughtToolCallSchema = z.object({
  tool: z.string(),
  summary: z.string(),
  status: z.enum(['running', 'completed', 'failed']),
});
export type ThoughtToolCall = z.infer<typeof ThoughtToolCallSchema>;

export const RouterThoughtPayloadSchema = z.object({
  status: z.enum(['thinking', 'completed', 'aborted']),
  durationMs: z.number().int().nonnegative(),
  reasoningText: z.string(),
  toolCalls: z.array(ThoughtToolCallSchema),
});
export type RouterThoughtPayload = z.infer<typeof RouterThoughtPayloadSchema>;

export const PlannedRequirementSpecSchema = z.object({
  draftKey: z.string().min(1),
  title: z.string().min(1).max(80),
  templateId: PipelineTemplateIdSchema,
  steps: z.array(PipelineNodeSpecSchema).min(1),
  initialBrief: z.string().min(1),
  acceptanceCriteria: z.array(z.string()).default([]),
  targetRequirementId: z.number().int().positive().optional(),
  workspaceMode: WorkspaceModeSchema.optional(),
  workspaceConflictHint: z.string().optional(),
  deliveryLevel: DeliveryLevelSchema.optional(),
});
export type PlannedRequirementSpec = z.infer<typeof PlannedRequirementSpecSchema>;

export const ConfirmCardPayloadSchema = z.object({
  cardVersion: z.number().int().min(1),
  confirmType: z.enum(['intent', 'role_gap', 'scope_split']),
  sourceMessageId: z.string().min(1),
  summary: z.string(),
  rationale: z.string().optional(),
  plannedRequirements: z.array(PlannedRequirementSpecSchema).min(1).max(5),
  status: z.enum(['pending', 'confirmed', 'revised', 'stale']),
  customNote: z.string().optional(),
});
export type ConfirmCardPayload = z.infer<typeof ConfirmCardPayloadSchema>;

export const MemoryCardPayloadSchema = z.object({
  cardVersion: z.number().int().min(1),
  memoryType: MemoryTypeSchema,
  ruleText: z.string(),
  status: z.enum(['pending', 'accepted', 'rejected']),
  editedContent: z.string().optional(),
  savedMemoryId: z.string().optional(),
});
export type MemoryCardPayload = z.infer<typeof MemoryCardPayloadSchema>;

export const ErrorCardPayloadSchema = z.object({
  errorCode: z.string(),
  message: z.string(),
  retryable: z.boolean(),
  showSettingsLink: z.boolean().default(false),
  settingsTarget: z.enum(['router', 'cli', 'roles']).optional(),
  originalRequestText: z.string().optional(),
  sourceMessageId: z.string().optional(),
});
export type ErrorCardPayload = z.infer<typeof ErrorCardPayloadSchema>;

export const RequirementChipSchema = z.object({
  requirementId: z.number().int().positive(),
  stageId: z.string().min(1).optional(),
  title: z.string(),
  roleName: z.string(),
  assignee: z.string(),
  status: RequirementStatusSchema,
});
export type RequirementChip = z.infer<typeof RequirementChipSchema>;

export const StageBriefSchema = z.object({
  id: z.string().min(1),
  roleName: z.string().min(1),
  assignee: z.string(),
  status: StageStatusSchema,
  startedAt: z.string().nullable().optional(),
  endedAt: z.string().nullable().optional(),
});
export type StageBrief = z.infer<typeof StageBriefSchema>;

export const MessageAttachmentsSchema = z.object({
  images: z.array(DraftImageSchema).default([]),
  files: z.array(DraftFileSchema).default([]),
  pastes: z.array(DraftPasteSchema).default([]),
});
export type MessageAttachments = z.infer<typeof MessageAttachmentsSchema>;

export const MessageDtoSchema = z.object({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  kind: MessageKindSchema,
  contentText: z.string(),
  attachments: MessageAttachmentsSchema.nullable(),
  thought: RouterThoughtPayloadSchema.nullable(),
  cardPayload: z.record(z.unknown()).nullable(),
  chips: z.array(RequirementChipSchema).nullable(),
  requirementId: z.number().int().positive().nullable().optional(),
  stageId: z.string().nullable().optional(),
  interactionId: z.string().nullable().optional(),
  createdAt: z.string(),
});
export type MessageDto = z.infer<typeof MessageDtoSchema>;

export const TokenUsageSnapshotSchema = z.object({
  inputTokens: z.number().int().nonnegative(),
  cachedInputTokens: z.number().int().nonnegative().default(0),
  cacheWriteInputTokens: z.number().int().nonnegative().default(0),
  outputTokens: z.number().int().nonnegative(),
  reasoningOutputTokens: z.number().int().nonnegative().default(0),
  totalTokens: z.number().int().nonnegative(),
  contextWindow: z.number().int().positive().nullable().default(null),
  contextPercent: z.number().min(0).max(100).nullable().default(null),
});
export type TokenUsageSnapshot = z.infer<typeof TokenUsageSnapshotSchema>;

export const DecisionOptionSchema = z.object({
  label: z.string().min(1),
  description: z.string().optional(),
  recommended: z.boolean().optional(),
});
export type DecisionOption = z.infer<typeof DecisionOptionSchema>;

export const PendingDecisionPayloadSchema = z.object({
  interactionId: z.string().min(1),
  question: z.string().min(1),
  context: z.string().default(''),
  options: z.array(DecisionOptionSchema).min(2).max(4),
});
export type PendingDecisionPayload = z.infer<typeof PendingDecisionPayloadSchema>;

export const PendingGuardrailPayloadSchema = z.object({
  interactionId: z.string().min(1),
  executionId: z.string().min(1),
  ruleId: z.string().min(1),
  ruleName: z.string().min(1),
  toolName: z.string().min(1),
  commandOrPath: z.string().min(1),
  accessRequest: z
    .object({
      paths: z.array(z.string()),
      reason: z.string(),
      scope: z.enum(['stage', 'project']),
    })
    .optional(),
});
export type PendingGuardrailPayload = z.infer<typeof PendingGuardrailPayloadSchema>;

export const DiffViolationSchema = z.object({
  ruleId: z.string().min(1),
  ruleName: z.string().min(1),
  target: z.string().min(1),
  kind: z.enum(['file', 'command']),
});
export type DiffViolation = z.infer<typeof DiffViolationSchema>;

export const RequirementCardDtoSchema = z.object({
  id: z.number().int().positive(),
  projectId: z.string().min(1),
  sessionId: z.string().min(1),
  title: z.string().min(1),
  currentStageId: z.string().nullable(),
  currentRoleId: z.string().min(1),
  roleName: z.string().min(1),
  assignee: z.string(),
  engine: EngineTypeSchema,
  engineLabel: z.string().min(1),
  model: z.string(),
  status: RequirementStatusSchema,
  reviewKind: ReviewKindSchema.nullable(),
  pauseReason: PauseReasonSchema.nullable(),
  pausedFromStatus: z.enum(['running', 'queued']).nullable(),
  pendingInteractionId: z.string().nullable(),
  pendingInteractionType: PendingInteractionTypeSchema.nullable(),
  pendingDecision: PendingDecisionPayloadSchema.nullable(),
  pendingGuardrail: PendingGuardrailPayloadSchema.nullable(),
  activeExecutionId: z.string().nullable(),
  priorityTier: z.union([z.literal(0), z.literal(1)]),
  queueOrder: z.number().int(),
  autoRelayHops: z.number().int().nonnegative(),
  branchName: z.string().nullable(),
  worktreePath: z.string().nullable(),
  workspaceMode: WorkspaceModeSchema.default('direct'),
  baseBranch: z.string().nullable(),
  baseCommitSha: z.string().nullable(),
  finalCommitSha: z.string().nullable(),
  lastReportSummary: z.string(),
  statusSubInfo: z.string(),
  diffViolations: z.array(DiffViolationSchema),
  usage: TokenUsageSnapshotSchema.nullable(),
  pendingFollowupCount: z.number().int().nonnegative().default(0),
  diffStats: z
    .object({
      additions: z.number().int().nonnegative(),
      deletions: z.number().int().nonnegative(),
      filesCount: z.number().int().nonnegative(),
    })
    .nullable()
    .default(null),
  lastActivityAt: z.string().nullable().optional(),
  stageStartedAt: z.string().nullable().optional(),
  stageSummaries: z.array(StageBriefSchema).optional(),
  sourceMessageId: z.string().nullable().optional(),
  sourceUserText: z.string().optional(),
  pipelineTemplateId: PipelineTemplateIdSchema.nullable().default(null),
  pipeline: RequirementPipelineSpecSchema.nullable().default(null),
  currentNodeId: z.string().nullable().default(null),
  reworkRound: z.number().int().nonnegative().default(0),
  nextOwner: NextOwnerSchema.default('worker'),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type RequirementCardDto = z.infer<typeof RequirementCardDtoSchema>;

export const RequirementStageDtoSchema = z.object({
  id: z.string().min(1),
  requirementId: z.number().int().positive(),
  stageIndex: z.number().int().nonnegative(),
  roleId: z.string().min(1),
  roleSnapshot: RoleSnapshotSchema,
  codexThreadId: z.string().nullable(),
  status: StageStatusSchema,
  inputSource: StageInputSourceSchema,
  promptSummary: z.string(),
  outputSummary: z.string(),
  usage: TokenUsageSnapshotSchema.nullable(),
  nudgeCount: z.number().int().nonnegative().default(0),
  grantedWritableRoots: z.array(z.string()).default([]),
  diagnosis: StageDiagnosisSchema.nullable().default(null),
  startedAt: z.string().nullable(),
  endedAt: z.string().nullable(),
  createdAt: z.string(),
});
export type RequirementStageDto = z.infer<typeof RequirementStageDtoSchema>;

export const WorkerEventDtoSchema = z.object({
  id: z.number().int().positive(),
  requirementId: z.number().int().positive(),
  stageId: z.string().min(1),
  eventType: WorkerEventTypeSchema,
  payload: z.record(z.unknown()),
  createdAt: z.string(),
});
export type WorkerEventDto = z.infer<typeof WorkerEventDtoSchema>;

export const StageDocumentDtoSchema = z.object({
  stageId: z.string().min(1),
  stageIndex: z.number().int().nonnegative(),
  roleName: z.string().min(1),
  assignee: z.string(),
  documentTitle: z.string().min(1),
  documentPath: z.string().nullable(),
  format: z.enum(['md', 'html']).default('md'),
  summary: z.string(),
  content: z.string(),
  filesTouched: z.array(z.string()),
  testsPassed: z.boolean().nullable(),
  outcome: StageOutcomeSchema.optional(),
  verdict: ReviewVerdictSchema.nullable().optional(),
  findings: z.array(ReviewFindingSchema).optional(),
  updatedAt: z.string(),
});
export type StageDocumentDto = z.infer<typeof StageDocumentDtoSchema>;

export const StageDeliveryCardPayloadSchema = z.object({
  cardVersion: z.number().int().min(1),
  requirementId: z.number().int().positive(),
  requirementTitle: z.string().min(1),
  stageId: z.string().min(1),
  stageIndex: z.number().int().nonnegative(),
  roleId: z.string().min(1),
  roleName: z.string().min(1),
  assignee: z.string(),
  durationMs: z.number().int().nonnegative().nullable().default(null),
  gateMode: PipelineGateModeSchema,
  reviewKind: ReviewKindSchema.nullable().default(null),
  nextRoleId: z.string().nullable().default(null),
  nextRoleName: z.string().nullable().default(null),
  nextAssignee: z.string().nullable().default(null),
  verdict: ReviewVerdictSchema.nullable().default(null),
  findingsCount: z.number().int().nonnegative().default(0),
  summaryPoints: z.array(z.string()).default([]),
  documentTitle: z.string().default(''),
  documentFormat: z.enum(['md', 'html']).default('md'),
  documentPath: z.string().nullable().default(null),
  hasDocument: z.boolean().default(true),
  deliveryMode: EffectiveDeliveryModeSchema.optional(),
  workspaceMode: WorkspaceModeSchema.default('direct'),
  diffStats: z
    .object({
      additions: z.number().int().nonnegative(),
      deletions: z.number().int().nonnegative(),
      filesCount: z.number().int().nonnegative(),
    })
    .nullable()
    .default(null),
  requiresCommit: z.boolean().default(true),
  status: z.enum([
    'completed',
    'pending_stage_review',
    'pending_final_review',
    'verdict_pass',
    'verdict_changes_requested',
    'approved_handoff',
    'rework_requested',
    'committed',
    'archived',
    'stopped',
  ]),
  resolvedSummary: z.string().optional(),
});
export type StageDeliveryCardPayload = z.infer<typeof StageDeliveryCardPayloadSchema>;

export const UpstreamDocumentChipSchema = z.object({
  stageId: z.string().min(1),
  title: z.string().min(1),
  roleName: z.string().min(1),
  format: z.enum(['md', 'html']).default('md'),
});
export type UpstreamDocumentChip = z.infer<typeof UpstreamDocumentChipSchema>;

export const StageHandoffCardPayloadSchema = z.object({
  cardVersion: z.number().int().min(1),
  requirementId: z.number().int().positive(),
  requirementTitle: z.string().min(1),
  stageId: z.string().min(1),
  stageIndex: z.number().int().nonnegative(),
  handoffKind: z.enum(['initial', 'advance', 'rework', 'review_rework']),
  fromRoleName: z.string().nullable().default(null),
  fromAssignee: z.string().nullable().default(null),
  toRoleId: z.string().min(1),
  toRoleName: z.string().min(1),
  toAssignee: z.string(),
  workspaceMode: WorkspaceModeSchema.default('direct'),
  workspaceLabel: z.string().min(1),
  branchName: z.string().nullable().default(null),
  upstreamDocuments: z.array(UpstreamDocumentChipSchema).default([]),
  stageGoals: z.array(z.string()).default([]),
  status: z.enum(['running', 'queued', 'completed', 'returned', 'blocked', 'failed', 'stopped']),
});
export type StageHandoffCardPayload = z.infer<typeof StageHandoffCardPayloadSchema>;

export const WorkerDecisionCardMessagePayloadSchema = z.object({
  cardVersion: z.number().int().min(1),
  requirementId: z.number().int().positive(),
  requirementTitle: z.string().min(1),
  stageId: z.string().min(1),
  roleId: z.string().min(1),
  roleName: z.string().min(1),
  assignee: z.string(),
  interactionId: z.string().min(1),
  question: z.string().min(1),
  context: z.string().default(''),
  options: z.array(DecisionOptionSchema).min(2).max(4),
  status: z.enum(['pending', 'resolved', 'stopped', 'expired']),
  resolvedAnswer: z.string().optional(),
  remembered: z.boolean().optional(),
});
export type WorkerDecisionCardMessagePayload = z.infer<typeof WorkerDecisionCardMessagePayloadSchema>;

export const GuardrailBlockCardMessagePayloadSchema = z.object({
  cardVersion: z.number().int().min(1),
  requirementId: z.number().int().positive(),
  requirementTitle: z.string().min(1),
  stageId: z.string().min(1),
  executionId: z.string().min(1),
  roleId: z.string().min(1),
  roleName: z.string().min(1),
  assignee: z.string(),
  interactionId: z.string().min(1),
  ruleId: z.string().min(1),
  ruleName: z.string().min(1),
  toolName: z.string().min(1),
  commandOrPath: z.string().min(1),
  accessRequest: z
    .object({
      paths: z.array(z.string()),
      reason: z.string(),
      scope: z.enum(['stage', 'project']),
    })
    .optional(),
  status: z.enum(['pending', 'allowed', 'denied', 'stopped', 'expired']),
  resolvedReason: z.string().optional(),
});
export type GuardrailBlockCardMessagePayload = z.infer<typeof GuardrailBlockCardMessagePayloadSchema>;

export const BlockedAlertCardPayloadSchema = z.object({
  cardVersion: z.number().int().min(1),
  requirementId: z.number().int().positive(),
  requirementTitle: z.string().min(1),
  stageId: z.string().nullable().default(null),
  roleId: z.string().min(1),
  roleName: z.string().min(1),
  assignee: z.string(),
  severity: z.enum(['blocked', 'failed']),
  reasonSummary: z.string().min(1),
  documentTitle: z.string().min(1).optional(),
  documentFormat: z.enum(['md', 'html']).optional(),
  status: z.enum(['pending', 'retried', 'stopped']),
  retryHint: z.string().optional(),
});
export type BlockedAlertCardPayload = z.infer<typeof BlockedAlertCardPayloadSchema>;

export const CommitContextDtoSchema = z.object({
  canAmend: z.boolean(),
  lastCommitMessage: z.string().nullable(),
  workspaceMode: WorkspaceModeSchema,
  hasChanges: z.boolean(),
  branchName: z.string().nullable(),
});
export type CommitContextDto = z.infer<typeof CommitContextDtoSchema>;

export const HandoffDocumentDtoSchema = z.object({
  title: z.string().min(1),
  markdown: z.string(),
  generatedAt: z.string(),
  roleName: z.string().min(1),
  assignee: z.string(),
});
export type HandoffDocumentDto = z.infer<typeof HandoffDocumentDtoSchema>;

export const RequirementDetailDtoSchema = z.object({
  requirement: RequirementCardDtoSchema,
  stages: z.array(RequirementStageDtoSchema),
  events: z.array(WorkerEventDtoSchema),
  pendingFollowups: z.array(z.string()),
  documents: z.array(StageDocumentDtoSchema).optional(),
});
export type RequirementDetailDto = z.infer<typeof RequirementDetailDtoSchema>;

export const MemoryDtoSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  memoryType: MemoryTypeSchema,
  content: z.string().min(1),
  source: z.string().min(1),
  enabled: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type MemoryDto = z.infer<typeof MemoryDtoSchema>;

export const GuardrailDtoSchema = z.object({
  id: z.string().min(1),
  ruleName: z.string().min(1),
  patternType: PatternTypeSchema,
  patternValue: z.string().min(1),
  enabled: z.boolean(),
  isBuiltin: z.boolean(),
  projectOverrideEnabled: z.boolean().nullable().optional(),
  createdAt: z.string(),
});
export type GuardrailDto = z.infer<typeof GuardrailDtoSchema>;

export const EngineHealthDtoSchema = z.object({
  codexAvailable: z.boolean(),
  codexLoggedIn: z.boolean(),
  codexVersion: z.string().nullable(),
  codexExecutablePath: z.string().nullable(),
  codexErrorCode: z.string().nullable(),
  codexMessage: z.string(),
  mockAvailable: z.boolean(),
  routerReady: z.boolean(),
  routerStatusMessage: z.string(),
  quotaReadable: z.boolean(),
  quotaPercent: z.number().min(0).max(100).nullable(),
  quotaLabel: z.string(),
});
export type EngineHealthDto = z.infer<typeof EngineHealthDtoSchema>;

export const ReasoningEffortOptionSchema = z.object({
  value: z.string().min(1),
  description: z.string(),
});
export type ReasoningEffortOption = z.infer<typeof ReasoningEffortOptionSchema>;

export const EngineModelInfoSchema = z.object({
  id: z.string().min(1),
  displayName: z.string().min(1),
  description: z.string(),
  isDefault: z.boolean(),
  hidden: z.boolean().default(false),
  supportedReasoningEfforts: z.array(ReasoningEffortOptionSchema),
  defaultReasoningEffort: z.string().nullable(),
});
export type EngineModelInfo = z.infer<typeof EngineModelInfoSchema>;

export const EngineModelCatalogDtoSchema = z.object({
  engine: EngineTypeSchema,
  available: z.boolean(),
  models: z.array(EngineModelInfoSchema),
  fetchedAt: z.string(),
  errorMessage: z.string().nullable().default(null),
});
export type EngineModelCatalogDto = z.infer<typeof EngineModelCatalogDtoSchema>;

export const WorktreeSummaryDtoSchema = z.object({
  requirementId: z.number().int().positive(),
  title: z.string(),
  status: RequirementStatusSchema,
  branchName: z.string(),
  worktreePath: z.string(),
  sizeBytes: z.number().int().nonnegative(),
  updatedAt: z.string(),
  canDelete: z.boolean(),
});
export type WorktreeSummaryDto = z.infer<typeof WorktreeSummaryDtoSchema>;

export const DiffFileSummarySchema = z.object({
  filePath: z.string(),
  changeType: z.enum(['added', 'modified', 'deleted', 'renamed']),
  additions: z.number().int().nonnegative(),
  deletions: z.number().int().nonnegative(),
  hasViolation: z.boolean().default(false),
});
export type DiffFileSummary = z.infer<typeof DiffFileSummarySchema>;

export const DiffSummaryResponseSchema = z.object({
  baseCommitSha: z.string().nullable(),
  files: z.array(DiffFileSummarySchema),
  totalAdditions: z.number().int().nonnegative(),
  totalDeletions: z.number().int().nonnegative(),
  violations: z.array(DiffViolationSchema),
});
export type DiffSummaryResponse = z.infer<typeof DiffSummaryResponseSchema>;

export const DiffFileContentResponseSchema = z.object({
  filePath: z.string(),
  oldText: z.string(),
  newText: z.string(),
  unifiedDiff: z.string(),
  truncated: z.boolean(),
  reason: z.string().optional(),
});
export type DiffFileContentResponse = z.infer<typeof DiffFileContentResponseSchema>;

export const GlobalCapsuleSummarySchema = z.object({
  runningCount: z.number().int().nonnegative(),
  maxConcurrency: z.number().int().positive(),
  needYouCount: z.number().int().nonnegative(),
  queuedCount: z.number().int().nonnegative(),
  pausedCount: z.number().int().nonnegative(),
  interruptedCount: z.number().int().nonnegative(),
  activeTasksBlockingCount: z.number().int().nonnegative(),
});
export type GlobalCapsuleSummary = z.infer<typeof GlobalCapsuleSummarySchema>;

export const UsageSummaryDtoSchema = z.object({
  sessionTotalTokens: z.number().int().nonnegative(),
  routerTokens: z.number().int().nonnegative(),
  requirementTokens: z.array(
    z.object({
      requirementId: z.number().int().positive(),
      title: z.string(),
      totalTokens: z.number().int().nonnegative(),
      contextPercent: z.number().min(0).max(100).nullable(),
    }),
  ),
  quotaReadable: z.boolean(),
  quotaPercent: z.number().min(0).max(100).nullable(),
  quotaLabel: z.string(),
});
export type UsageSummaryDto = z.infer<typeof UsageSummaryDtoSchema>;
