import { z } from 'zod';
import {
  BACKUP_MAGIC,
  BACKUP_SCHEMA_VERSION,
  COLOR_PALETTES,
  DEFAULT_COLOR_PALETTE,
  ERROR_CODES,
  FONT_SCALE_MAX,
  FONT_SCALE_MIN,
  parseFontScaleInput,
} from './constants';
import {
  AccessModeSchema,
  DeliverableFormatSchema,
  DispatchConfirmModeSchema,
  EngineTypeSchema,
  FlowModeSchema,
  MemoryTypeSchema,
  PatternTypeSchema,
  ReasoningEffortSchema,
} from './domain';

export const FontScaleSchema = z.preprocess(
  (val) => {
    const parsed = parseFontScaleInput(val);
    return parsed === null ? val : parsed;
  },
  z.number().min(FONT_SCALE_MIN).max(FONT_SCALE_MAX),
);

export const ColorPaletteSchema = z.enum(COLOR_PALETTES).default(DEFAULT_COLOR_PALETTE);

export const AllowedAppSettingsSchema = z.object({
  themeMode: z.enum(['system', 'light', 'dark']),
  colorPalette: ColorPaletteSchema,
  fontScale: FontScaleSchema,
  maxConcurrency: z.number().int().min(1).max(10),
  stuckMinutes: z.number().int().min(1).max(120),
  cleanupThreshold: z.number().int().min(0).max(100),
  maxAutoRelayHops: z.number().int().min(1).max(20),
  defaultEditor: z.enum(['VS Code', 'Cursor', 'IntelliJ IDEA', 'Android Studio', 'custom']),
  customEditorCommand: z.string().max(260),
  closeBehavior: z.enum(['tray', 'quit']),
  language: z.enum(['system', 'zh-CN', 'en-US']),
  logLevel: z.enum(['INFO', 'DEBUG']),
  logRetentionDays: z.number().int().min(1).max(365),
  autoCheckUpdate: z.boolean(),
  notifyAll: z.boolean(),
  routerEngine: EngineTypeSchema,
  routerNickname: z.string().max(32),
  routerModel: z.string().max(128),
  routerReasoningEffort: ReasoningEffortSchema,
  routerSystemPrompt: z.string(),
  codexPathOverride: z.string().max(512).default(''),
  extraPath: z.string().max(4096).default(''),
  dispatchConfirmMode: DispatchConfirmModeSchema.default('always'),
});
export type AppSettings = z.infer<typeof AllowedAppSettingsSchema>;

export const RoleBackupSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  enabled: z.boolean(),
  nicknames: z.array(z.string()),
  description: z.string(),
  engine: EngineTypeSchema,
  model: z.string(),
  reasoningEffort: ReasoningEffortSchema,
  accessMode: AccessModeSchema,
  concurrencyLimit: z.number().int().min(1),
  flowMode: FlowModeSchema,
  deliverableFormat: DeliverableFormatSchema.optional(),
  guideMarkdown: z.string(),
  routable: z.boolean().optional(),
  scopeSummary: z.string().optional(),
  notScopeSummary: z.string().optional(),
  sortOrder: z.number().int(),
});
export type RoleBackup = z.infer<typeof RoleBackupSchema>;

export const GuardrailBackupSchema = z.object({
  id: z.string().min(1),
  ruleName: z.string().min(1),
  patternType: PatternTypeSchema,
  patternValue: z.string().min(1),
  enabled: z.boolean(),
  isBuiltin: z.boolean(),
});
export type GuardrailBackup = z.infer<typeof GuardrailBackupSchema>;

export { MemoryTypeSchema };

export const BackupPayloadSchema = z
  .object({
    magic: z.literal(BACKUP_MAGIC),
    schemaVersion: z.literal(BACKUP_SCHEMA_VERSION),
    appVersion: z.string().min(1),
    exportedAt: z.string().datetime(),
    redactedSecrets: z.literal(true),
    global: z
      .object({
        settings: AllowedAppSettingsSchema.strict(),
        roles: z.array(RoleBackupSchema.strict()),
        guardrails: z.array(GuardrailBackupSchema.strict()),
      })
      .strict(),
  })
  .strict()
  .superRefine((data, ctx) => {
    const roleIds = new Set<string>();
    for (const [index, role] of data.global.roles.entries()) {
      if (roleIds.has(role.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['global', 'roles', index, 'id'],
          message: `${ERROR_CODES.ERR_BACKUP_INVALID_SCHEMA}: duplicate role id ${role.id}`,
        });
      }
      roleIds.add(role.id);
    }

    const guardrailIds = new Set<string>();
    for (const [index, guardrail] of data.global.guardrails.entries()) {
      if (guardrailIds.has(guardrail.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['global', 'guardrails', index, 'id'],
          message: `${ERROR_CODES.ERR_BACKUP_INVALID_SCHEMA}: duplicate guardrail id ${guardrail.id}`,
        });
      }
      guardrailIds.add(guardrail.id);
    }
  });
export type BackupPayload = z.infer<typeof BackupPayloadSchema>;

export const BackupPreviewSummarySchema = z.object({
  appVersion: z.string(),
  schemaVersion: z.number().int(),
  exportedAt: z.string(),
  rolesCount: z.number().int().nonnegative(),
  guardrailsCount: z.number().int().nonnegative(),
  codexPathOverride: z.string(),
  activeTasksBlockingCount: z.number().int().nonnegative(),
});
export type BackupPreviewSummary = z.infer<typeof BackupPreviewSummarySchema>;

export const BackupPreviewResponseSchema = z.object({
  previewToken: z.string().min(1),
  filePath: z.string().min(1),
  fileSha256: z.string().length(64),
  expiresAt: z.string(),
  summary: BackupPreviewSummarySchema,
});
export type BackupPreviewResponse = z.infer<typeof BackupPreviewResponseSchema>;

export const BackupApplyRequestSchema = z.object({
  previewToken: z.string().min(1),
  filePath: z.string().min(1),
  mode: z.enum(['merge', 'overwrite']),
});
export type BackupApplyRequest = z.infer<typeof BackupApplyRequestSchema>;

export const BackupApplyResponseSchema = z.object({
  mode: z.enum(['merge', 'overwrite']),
  rollbackSnapshotPath: z.string().min(1),
  rolesCount: z.number().int().nonnegative(),
  guardrailsCount: z.number().int().nonnegative(),
  codexOverrideWarning: z.string().nullable(),
});
export type BackupApplyResponse = z.infer<typeof BackupApplyResponseSchema>;
