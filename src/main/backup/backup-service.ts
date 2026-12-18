import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  BackupPayloadSchema,
  type BackupApplyRequest,
  type BackupApplyResponse,
  type BackupPayload,
  type BackupPreviewResponse,
} from '@shared/backup';
import {
  APP_VERSION,
  BACKUP_MAGIC,
  BACKUP_PREVIEW_TTL_MS,
  BACKUP_SCHEMA_VERSION,
  ERROR_CODES,
  MIN_CODEX_VERSION,
} from '@shared/constants';
import { BeeclawError } from '@shared/result';
import { withTransaction, type SqliteDatabase } from '@main/db/database';
import type { AppSettingsRepository } from '@main/db/repositories/app-settings-repository';
import type { GuardrailRepository } from '@main/db/repositories/guardrail-repository';
import type { ProjectRepository } from '@main/db/repositories/project-repository';
import type { RequirementRepository } from '@main/db/repositories/requirement-repository';
import type { RoleRepository } from '@main/db/repositories/role-repository';
import { probeCodexVersion } from '@main/engine/codex-process-runner';
import type { AppLogger } from '@main/logging/app-logger';

interface PreviewTokenEntry {
  previewToken: string;
  filePath: string;
  fileSha256: string;
  expiresAtMs: number;
}

function computeFileSha256(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

export class BackupService {
  private readonly previewTokens = new Map<string, PreviewTokenEntry>();

  constructor(
    private readonly db: SqliteDatabase,
    private readonly backupsDir: string,
    private readonly settingsRepo: AppSettingsRepository,
    private readonly roleRepo: RoleRepository,
    private readonly guardrailRepo: GuardrailRepository,
    private readonly projectRepo: ProjectRepository,
    private readonly reqRepo: RequirementRepository,
    private readonly logger?: AppLogger,
    private readonly onInvalidCodexOverrideImported?: (overridePath: string | null) => void,
  ) {}

  private pruneExpiredPreviewTokens(nowMs = Date.now()): void {
    for (const [token, entry] of this.previewTokens.entries()) {
      if (nowMs > entry.expiresAtMs) {
        this.previewTokens.delete(token);
      }
    }
  }

  /** Exposed for unit tests to verify expired preview token cleanup. */
  getPreviewTokenCountForTest(): number {
    return this.previewTokens.size;
  }

  buildPayload(): BackupPayload {
    const settings = this.settingsRepo.getAll();
    const roles = this.roleRepo.list().map((r) => ({
      id: r.id,
      name: r.name,
      enabled: r.enabled,
      nicknames: r.nicknames,
      description: r.description,
      engine: r.engine,
      model: r.model,
      reasoningEffort: r.reasoningEffort,
      accessMode: r.accessMode,
      concurrencyLimit: r.concurrencyLimit,
      flowMode: r.flowMode,
      deliverableFormat: r.deliverableFormat,
      guideMarkdown: r.guideMarkdown,
      routable: r.routable,
      scopeSummary: r.scopeSummary,
      notScopeSummary: r.notScopeSummary,
      sortOrder: r.sortOrder,
    }));
    const guardrails = this.guardrailRepo.listGlobal().map((g) => ({
      id: g.id,
      ruleName: g.ruleName,
      patternType: g.patternType,
      patternValue: g.patternValue,
      enabled: g.enabled,
      isBuiltin: g.isBuiltin,
    }));

    return BackupPayloadSchema.parse({
      magic: BACKUP_MAGIC,
      schemaVersion: BACKUP_SCHEMA_VERSION,
      appVersion: APP_VERSION,
      exportedAt: new Date().toISOString(),
      redactedSecrets: true,
      global: {
        settings,
        roles,
        guardrails,
      },
    });
  }

  exportBackup(filePath: string): { filePath: string } {
    const payload = this.buildPayload();
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(payload, null, 2), 'utf8');
    this.logger?.logApp('backup.export', 'Exported global configuration backup', {
      filePath,
      rolesCount: payload.global.roles.length,
      guardrailsCount: payload.global.guardrails.length,
    });
    return { filePath };
  }

  /** D62 / D63: Creates an automatic global config snapshot before installing an app update. */
  createPreUpdateSnapshot(): { filePath: string } {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const snapshotPath = path.join(
      this.backupsDir,
      `auto-before-update-${stamp}.beeclaw-backup.json`,
    );
    const result = this.exportBackup(snapshotPath);
    this.logger?.logApp('backup.pre_update_snapshot', 'Created pre-update configuration snapshot', {
      snapshotPath: result.filePath,
    });
    return result;
  }

  previewImport(filePath: string): BackupPreviewResponse {
    if (!fs.existsSync(filePath)) {
      throw new BeeclawError(
        ERROR_CODES.ERR_BACKUP_INVALID_SCHEMA,
        `备份文件不存在: ${filePath}`,
      );
    }

    const raw = fs.readFileSync(filePath, 'utf8');
    const fileSha256 = computeFileSha256(raw);

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch {
      throw new BeeclawError(
        ERROR_CODES.ERR_BACKUP_INVALID_SCHEMA,
        '备份文件不是合法的 JSON 格式',
      );
    }

    const parsed = BackupPayloadSchema.safeParse(parsedJson);
    if (!parsed.success) {
      throw new BeeclawError(
        ERROR_CODES.ERR_BACKUP_INVALID_SCHEMA,
        `备份文件校验失败: ${parsed.error.issues[0]?.message ?? 'schema mismatch'}`,
      );
    }

    const nowMs = Date.now();
    this.pruneExpiredPreviewTokens(nowMs);
    const expiresAtMs = nowMs + BACKUP_PREVIEW_TTL_MS;
    const previewToken = `bkp-${randomUUID()}`;
    this.previewTokens.set(previewToken, {
      previewToken,
      filePath,
      fileSha256,
      expiresAtMs,
    });

    const activeTasksBlockingCount = this.reqRepo.countAllActiveAcrossAllProjects();

    this.logger?.logApp('backup.preview', 'Previewed backup import file', {
      filePath,
      rolesCount: parsed.data.global.roles.length,
      guardrailsCount: parsed.data.global.guardrails.length,
      activeTasksBlockingCount,
    });

    return {
      previewToken,
      filePath,
      fileSha256,
      expiresAt: new Date(expiresAtMs).toISOString(),
      summary: {
        appVersion: parsed.data.appVersion,
        schemaVersion: parsed.data.schemaVersion,
        exportedAt: parsed.data.exportedAt,
        rolesCount: parsed.data.global.roles.length,
        guardrailsCount: parsed.data.global.guardrails.length,
        codexPathOverride: parsed.data.global.settings.codexPathOverride,
        activeTasksBlockingCount,
      },
    };
  }

  /** Exposed for unit tests to test 15-minute TTL expiration deterministically. */
  expirePreviewTokenForTest(previewToken: string): void {
    const entry = this.previewTokens.get(previewToken);
    if (entry) {
      entry.expiresAtMs = Date.now() - 1;
    }
  }

  async applyImport(input: BackupApplyRequest): Promise<BackupApplyResponse> {
    this.pruneExpiredPreviewTokens();
    const tokenEntry = this.previewTokens.get(input.previewToken);
    if (!tokenEntry || tokenEntry.filePath !== input.filePath) {
      throw new BeeclawError(
        ERROR_CODES.ERR_BACKUP_FILE_CHANGED,
        '预览令牌无效或与目标文件不匹配，请重新预览',
      );
    }
    if (Date.now() > tokenEntry.expiresAtMs) {
      this.previewTokens.delete(input.previewToken);
      throw new BeeclawError(
        ERROR_CODES.ERR_BACKUP_FILE_CHANGED,
        '备份预览已过期（超过 15 分钟），请重新预览文件',
      );
    }

    if (!fs.existsSync(input.filePath)) {
      throw new BeeclawError(
        ERROR_CODES.ERR_BACKUP_FILE_CHANGED,
        '备份文件已不存在，请重新选择',
      );
    }

    const raw = fs.readFileSync(input.filePath, 'utf8');
    const currentSha256 = computeFileSha256(raw);
    if (currentSha256 !== tokenEntry.fileSha256) {
      throw new BeeclawError(
        ERROR_CODES.ERR_BACKUP_FILE_CHANGED,
        '备份文件在预览后被修改，已拒绝导入，请重新预览',
      );
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch {
      throw new BeeclawError(ERROR_CODES.ERR_BACKUP_INVALID_SCHEMA, '备份 JSON 解析失败');
    }

    const parsed = BackupPayloadSchema.safeParse(parsedJson);
    if (!parsed.success) {
      throw new BeeclawError(
        ERROR_CODES.ERR_BACKUP_INVALID_SCHEMA,
        `备份文件校验失败: ${parsed.error.issues[0]?.message ?? 'schema mismatch'}`,
      );
    }

    if (input.mode === 'overwrite') {
      const blockingCount = this.reqRepo.countAllActiveAcrossAllProjects();
      if (blockingCount > 0) {
        throw new BeeclawError(
          ERROR_CODES.ERR_ACTIVE_TASKS_BLOCKING,
          `当前共有 ${blockingCount} 个跨项目活跃或 H1 拦截任务，请先暂停全部项目活跃任务再覆盖恢复`,
          { blockingCount },
        );
      }
    }

    // Write automatic rollback snapshot before touching SQLite
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const rollbackSnapshotPath = path.join(
      this.backupsDir,
      `auto-before-import-${stamp}.beeclaw-backup.json`,
    );
    this.exportBackup(rollbackSnapshotPath);

    const payload = parsed.data;
    withTransaction(this.db, () => {
      if (input.mode === 'merge') {
        this.roleRepo.insertOrIgnoreMany(payload.global.roles);
        this.guardrailRepo.insertOrIgnoreMany(payload.global.guardrails);
      } else {
        this.settingsRepo.replaceAll(payload.global.settings);
        this.roleRepo.replaceAll(payload.global.roles);
        this.guardrailRepo.replaceAllGlobal(payload.global.guardrails);
        const validRoleIds = new Set(payload.global.roles.map((r) => r.id));
        this.projectRepo.pruneMissingRoleIds(validRoleIds);
      }
    });

    this.previewTokens.delete(input.previewToken);

    const overridePath = payload.global.settings.codexPathOverride.trim();
    let codexOverrideWarning: string | null = null;
    if (input.mode === 'overwrite') {
      if (!overridePath) {
        this.onInvalidCodexOverrideImported?.(null);
      } else if (!fs.existsSync(overridePath)) {
        codexOverrideWarning = `导入配置中的自定义 Codex 路径在本机不存在（${overridePath}），已保留配置记录并在运行期回退内置二进制。`;
        this.onInvalidCodexOverrideImported?.(overridePath);
      } else {
        const versionCheck = await probeCodexVersion(overridePath);
        if (!versionCheck.supported) {
          const detected = versionCheck.version ?? '未知版本';
          codexOverrideWarning = `导入配置中的自定义 Codex 版本低于 ${MIN_CODEX_VERSION}（路径：${overridePath}，检测版本：${detected}），已保留配置记录并在运行期回退内置二进制。`;
          this.onInvalidCodexOverrideImported?.(overridePath);
        } else {
          this.onInvalidCodexOverrideImported?.(null);
        }
      }
    }

    const finalRolesCount = this.roleRepo.list().length;
    const finalGuardrailsCount = this.guardrailRepo.listGlobal().length;
    this.logger?.logApp('backup.apply', 'Applied backup configuration import', {
      mode: input.mode,
      rollbackSnapshotPath,
      rolesCount: finalRolesCount,
      guardrailsCount: finalGuardrailsCount,
      hasCodexOverrideWarning: Boolean(codexOverrideWarning),
    });

    return {
      mode: input.mode,
      rollbackSnapshotPath,
      rolesCount: finalRolesCount,
      guardrailsCount: finalGuardrailsCount,
      codexOverrideWarning,
    };
  }
}
