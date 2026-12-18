import {
  BackupApplyRequestSchema,
  BackupExportRequestSchema,
  BackupPreviewImportRequestSchema,
  IPC_CHANNELS,
} from '@shared/ipc';
import { wrapIpcHandler, type AppServices, type IpcRegistrar } from './register-all';

export function registerBackupHandlers(
  registrar: IpcRegistrar,
  services: AppServices,
): void {
  registrar.handle(
    IPC_CHANNELS.BACKUP_EXPORT,
    wrapIpcHandler(BackupExportRequestSchema.optional(), async (input) => {
      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const targetPath =
        input?.filePath ??
        (await services.dialogPort.pickBackupSavePath(
          `beeclaw-backup-${today}.beeclaw-backup.json`,
        ));
      if (!targetPath) return null;
      return services.backupService.exportBackup(targetPath);
    }),
  );

  registrar.handle(
    IPC_CHANNELS.BACKUP_PREVIEW_IMPORT,
    wrapIpcHandler(BackupPreviewImportRequestSchema.optional(), async (input) => {
      const filePath =
        input?.filePath ?? (await services.dialogPort.pickBackupOpenPath());
      if (!filePath) return null;
      return services.backupService.previewImport(filePath);
    }),
  );

  registrar.handle(
    IPC_CHANNELS.BACKUP_APPLY_IMPORT,
    wrapIpcHandler(BackupApplyRequestSchema, (input) =>
      services.backupService.applyImport(input),
    ),
  );
}
