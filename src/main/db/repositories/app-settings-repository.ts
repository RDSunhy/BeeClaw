import { AllowedAppSettingsSchema, type AppSettings } from '@shared/backup';
import { DEFAULT_APP_SETTINGS } from '@shared/constants';
import { withTransaction, type SqliteDatabase } from '../database';

export class AppSettingsRepository {
  constructor(private readonly db: SqliteDatabase) {}

  getAll(): AppSettings {
    const rows = this.db
      .prepare('SELECT key, value_json FROM app_settings')
      .all() as Array<{ key: string; value_json: string }>;

    const raw: Record<string, unknown> = { ...DEFAULT_APP_SETTINGS };
    for (const row of rows) {
      if (row.key in DEFAULT_APP_SETTINGS) {
        try {
          raw[row.key] = JSON.parse(row.value_json);
        } catch {
          // Keep default if corrupt JSON is encountered.
        }
      }
    }
    return AllowedAppSettingsSchema.parse(raw);
  }

  updatePartial(patch: Partial<AppSettings>): AppSettings {
    const current = this.getAll();
    const merged = AllowedAppSettingsSchema.parse({ ...current, ...patch });
    const now = new Date().toISOString();

    withTransaction(this.db, () => {
      const upsertStmt = this.db.prepare(
        `INSERT INTO app_settings (key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      );
      const deleteStmt = this.db.prepare(`DELETE FROM app_settings WHERE key = ?`);
      for (const key of Object.keys(patch) as Array<keyof AppSettings>) {
        if (patch[key] === undefined) continue;
        if (
          key === 'routerSystemPrompt' &&
          merged.routerSystemPrompt === DEFAULT_APP_SETTINGS.routerSystemPrompt
        ) {
          deleteStmt.run(key);
          continue;
        }
        upsertStmt.run(key, JSON.stringify(merged[key]), now);
      }
    });

    return merged;
  }

  replaceAll(settings: AppSettings): AppSettings {
    const validated = AllowedAppSettingsSchema.parse(settings);
    const now = new Date().toISOString();

    withTransaction(this.db, () => {
      this.db.prepare('DELETE FROM app_settings').run();
      const stmt = this.db.prepare(
        `INSERT INTO app_settings (key, value_json, updated_at) VALUES (?, ?, ?)`,
      );
      for (const [key, value] of Object.entries(validated)) {
        if (
          key === 'routerSystemPrompt' &&
          validated.routerSystemPrompt === DEFAULT_APP_SETTINGS.routerSystemPrompt
        ) {
          continue;
        }
        stmt.run(key, JSON.stringify(value), now);
      }
    });

    return validated;
  }
}
