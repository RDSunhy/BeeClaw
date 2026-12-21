import { z } from 'zod';
import {
  DecisionOptionSchema,
  DeliveryLevelSchema,
  MemoryTypeSchema,
  PipelineTemplateIdSchema,
  ReviewFindingSchema,
  ReviewVerdictSchema,
  StageOutcomeSchema,
} from './domain';

export interface McpToolAnnotation {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: false;
}

export const MCP_TOOL_NAMES = {
  QUERY_SESSION_TASKS: 'query_session_tasks',
  CREATE_REQUIREMENT: 'create_requirement',
  SEND_TO_REQUIREMENT: 'send_to_requirement',
  ASK_USER_CONFIRM: 'ask_user_confirm',
  SUGGEST_MEMORY: 'suggest_memory',
  ASK_DECISION: 'ask_decision',
  REPORT_STAGE: 'report_stage',
  READ_STAGE_DOCUMENT: 'read_stage_document',
  REQUEST_WRITE_ACCESS: 'request_write_access',
  CHECKPOINT_DIAGNOSIS: 'checkpoint_diagnosis',
} as const;

export type McpToolName = (typeof MCP_TOOL_NAMES)[keyof typeof MCP_TOOL_NAMES];

export const MCP_WRITE_TOOL_NAMES = [
  MCP_TOOL_NAMES.CREATE_REQUIREMENT,
  MCP_TOOL_NAMES.SEND_TO_REQUIREMENT,
  MCP_TOOL_NAMES.ASK_USER_CONFIRM,
  MCP_TOOL_NAMES.SUGGEST_MEMORY,
  MCP_TOOL_NAMES.ASK_DECISION,
  MCP_TOOL_NAMES.REPORT_STAGE,
  MCP_TOOL_NAMES.REQUEST_WRITE_ACCESS,
  MCP_TOOL_NAMES.CHECKPOINT_DIAGNOSIS,
] as const;

export const MCP_TOOL_ANNOTATIONS: Record<McpToolName, McpToolAnnotation> = {
  query_session_tasks: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  create_requirement: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  send_to_requirement: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  ask_user_confirm: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  suggest_memory: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  ask_decision: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  report_stage: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  read_stage_document: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
  request_write_access: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  checkpoint_diagnosis: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
};

export const QuerySessionTasksInputSchema = z.object({}).strict();
export type QuerySessionTasksInput = z.infer<typeof QuerySessionTasksInputSchema>;

export const CreateRequirementInputSchema = z.object({
  requestId: z.string().min(1),
  title: z.string().trim().min(1).max(80),
  targetRoleId: z.string().min(1),
  prompt: z.string().min(1),
  summary: z.string().default(''),
  attachments: z.array(z.string()).optional(),
  templateId: PipelineTemplateIdSchema.optional(),
  roleIds: z.array(z.string().min(1)).optional(),
  acceptanceCriteria: z.array(z.string().min(1)).optional(),
  deliveryLevel: DeliveryLevelSchema.optional(),
});
export type CreateRequirementInput = z.infer<typeof CreateRequirementInputSchema>;

export const SendToRequirementInputSchema = z
  .object({
    requestId: z.string().min(1),
    requirementId: z.number().int().positive(),
    action: z.enum(['followup', 'handoff', 'deliver_final', 'block']),
    targetRoleId: z.string().min(1).optional(),
    message: z.string().min(1),
  })
  .superRefine((val, ctx) => {
    if (val.action === 'handoff' && !val.targetRoleId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['targetRoleId'],
        message: 'targetRoleId is required for handoff action',
      });
    }
  });
export type SendToRequirementInput = z.infer<typeof SendToRequirementInputSchema>;

export const PlannedRequirementInputSchema = z.object({
  title: z.string().trim().min(1).max(80),
  templateId: PipelineTemplateIdSchema.default('quick_dev'),
  roleIds: z.array(z.string().min(1)).optional(),
  initialBrief: z.string().min(1),
  acceptanceCriteria: z.array(z.string().min(1)).default([]),
  targetRequirementId: z.number().int().positive().optional(),
  deliveryLevel: DeliveryLevelSchema.optional(),
});
export type PlannedRequirementInput = z.infer<typeof PlannedRequirementInputSchema>;

export const AskUserConfirmInputSchema = z.object({
  requestId: z.string().min(1),
  confirmType: z.enum(['intent', 'role_gap', 'scope_split']).default('intent'),
  summary: z.string().min(1),
  rationale: z.string().optional(),
  plannedRequirements: z.array(PlannedRequirementInputSchema).min(1).max(5),
});
export type AskUserConfirmInput = z.infer<typeof AskUserConfirmInputSchema>;

export const SuggestMemoryInputSchema = z.object({
  requestId: z.string().min(1),
  memoryType: MemoryTypeSchema,
  ruleText: z.string().min(1),
});
export type SuggestMemoryInput = z.infer<typeof SuggestMemoryInputSchema>;

export const AskDecisionInputSchema = z.object({
  requestId: z.string().min(1),
  turnId: z.string().min(1),
  question: z.string().min(1),
  context: z.string().default(''),
  options: z.array(DecisionOptionSchema).min(2).max(4),
});
export type AskDecisionInput = z.infer<typeof AskDecisionInputSchema>;

export const ReportStageInputSchema = z.object({
  turnId: z.string().min(1),
  summary: z.string().min(1),
  outcome: StageOutcomeSchema.default('completed'),
  verdict: ReviewVerdictSchema.optional(),
  findings: z.array(ReviewFindingSchema).default([]),
  filesTouched: z.array(z.string()).default([]),
  testsPassed: z.boolean().nullable().optional(),
  testCommand: z.string().optional(),
  testSuggestion: z.string().optional(),
  blocked: z.boolean().optional(),
  notes: z.string().optional(),
  documentTitle: z.string().trim().min(1).max(120).optional(),
});
export type ReportStageInput = z.infer<typeof ReportStageInputSchema>;

export const RequestWriteAccessInputSchema = z.object({
  requestId: z.string().min(1),
  turnId: z.string().min(1),
  paths: z.array(z.string().trim().min(1)).min(1).max(8),
  reason: z.string().trim().min(1).max(500),
  scope: z.enum(['stage', 'project']).default('stage'),
});
export type RequestWriteAccessInput = z.infer<typeof RequestWriteAccessInputSchema>;

export const CheckpointDiagnosisInputSchema = z.object({
  requestId: z.string().min(1),
  turnId: z.string().min(1),
  rootCause: z.string().trim().min(1).max(2000),
  targetFiles: z.array(z.string().trim().min(1)).max(30).default([]),
  fixPlan: z.string().trim().min(1).max(3000),
});
export type CheckpointDiagnosisInput = z.infer<typeof CheckpointDiagnosisInputSchema>;

export const ReadStageDocumentInputSchema = z.object({
  stageId: z.string().min(1).optional(),
  offset: z.number().int().nonnegative().optional(),
  limit: z.number().int().min(1).max(30_000).optional(),
});
export type ReadStageDocumentInput = z.infer<typeof ReadStageDocumentInputSchema>;

/** Canonical JSON serialization with sorted keys for deterministic SHA-256 idempotency comparison. */
export function canonicalizeJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries
    .map(([k, v]) => `${JSON.stringify(k)}:${canonicalizeJson(v)}`)
    .join(',')}}`;
}
