import { describe, expect, it } from 'vitest';
import {
  BACKUP_MAGIC,
  BACKUP_SCHEMA_VERSION,
  DEFAULT_APP_SETTINGS,
  ERROR_CODES,
} from '../../../src/shared/constants';
import { BackupPayloadSchema } from '../../../src/shared/backup';

function createValidBackup() {
  return {
    magic: BACKUP_MAGIC,
    schemaVersion: BACKUP_SCHEMA_VERSION,
    appVersion: '0.1.0',
    exportedAt: '2026-11-30T10:00:00.000Z',
    redactedSecrets: true as const,
    global: {
      settings: {
        ...DEFAULT_APP_SETTINGS,
        customEditorCommand: 'code --wait {dir}',
        codexPathOverride: '/usr/local/bin/codex',
      },
      roles: [
        {
          id: 'role-dev',
          name: '开发',
          enabled: true,
          nicknames: ['阿码'],
          description: '功能实现',
          engine: 'codex' as const,
          model: 'gpt-5-codex',
          reasoningEffort: 'medium' as const,
          accessMode: 'write' as const,
          concurrencyLimit: 2,
          flowMode: 'auto' as const,
          guideMarkdown: '# guide',
          sortOrder: 1,
        },
      ],
      guardrails: [
        {
          id: 'g-git-push',
          ruleName: 'git push',
          patternType: 'command_regex' as const,
          patternValue: '\\bgit\\s+push\\b',
          enabled: true,
          isBuiltin: true,
        },
      ],
    },
  };
}

describe('shared/backup BackupPayloadSchema', () => {
  it('accepts valid backup payload including codexPathOverride and customEditorCommand', () => {
    const payload = createValidBackup();
    const parsed = BackupPayloadSchema.parse(payload);
    expect(parsed.global.settings.codexPathOverride).toBe('/usr/local/bin/codex');
    expect(parsed.global.settings.customEditorCommand).toBe('code --wait {dir}');
  });

  it('rejects out-of-range numeric settings and invalid enums', () => {
    const tooManyConcurrency = createValidBackup();
    tooManyConcurrency.global.settings.maxConcurrency = 99;
    expect(BackupPayloadSchema.safeParse(tooManyConcurrency).success).toBe(false);

    const invalidRelayHops = createValidBackup();
    invalidRelayHops.global.settings.maxAutoRelayHops = 0;
    expect(BackupPayloadSchema.safeParse(invalidRelayHops).success).toBe(false);

    const invalidTheme = createValidBackup();
    (invalidTheme.global.settings as Record<string, unknown>).themeMode = 'midnight';
    expect(BackupPayloadSchema.safeParse(invalidTheme).success).toBe(false);
  });

  it('rejects duplicate role ids and duplicate guardrail ids', () => {
    const dupRole = createValidBackup();
    dupRole.global.roles.push({ ...dupRole.global.roles[0], name: '开发2' });
    const roleResult = BackupPayloadSchema.safeParse(dupRole);
    expect(roleResult.success).toBe(false);
    if (!roleResult.success) {
      expect(roleResult.error.issues[0].message).toContain(ERROR_CODES.ERR_BACKUP_INVALID_SCHEMA);
    }

    const dupGuardrail = createValidBackup();
    dupGuardrail.global.guardrails.push({ ...dupGuardrail.global.guardrails[0], ruleName: 'dup' });
    const guardrailResult = BackupPayloadSchema.safeParse(dupGuardrail);
    expect(guardrailResult.success).toBe(false);
    if (!guardrailResult.success) {
      expect(guardrailResult.error.issues[0].message).toContain(
        ERROR_CODES.ERR_BACKUP_INVALID_SCHEMA,
      );
    }
  });

  it('rejects unknown top-level keys or forbidden project/secret fields', () => {
    const withUnknownRoot = {
      ...createValidBackup(),
      projects: [],
    };
    expect(BackupPayloadSchema.safeParse(withUnknownRoot).success).toBe(false);

    const withApiKeySetting = createValidBackup();
    (withApiKeySetting.global.settings as Record<string, unknown>).openaiApiKey = 'sk-secret';
    expect(BackupPayloadSchema.safeParse(withApiKeySetting).success).toBe(false);
  });
});
