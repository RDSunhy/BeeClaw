import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ERROR_CODES } from '@shared/constants';
import type { DraftFile, DraftImage } from '@shared/domain';
import {
  IPC_CHANNELS,
  SessionAttachFilesRequestSchema,
  SessionCacheImageRequestSchema,
  SessionCreateRequestSchema,
  SessionDeleteRequestSchema,
  SessionListMessagesPageRequestSchema,
  SessionListRequestSchema,
  SessionRenameRequestSchema,
  SessionSaveDraftRequestSchema,
  SessionScopedRequestSchema,
  SessionSearchRequestSchema,
} from '@shared/ipc';
import { BeeclawError } from '@shared/result';
import { wrapIpcHandler, type AppServices, type IpcRegistrar } from './register-all';

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);

export function registerSessionHandlers(
  registrar: IpcRegistrar,
  services: AppServices,
): void {
  registrar.handle(
    IPC_CHANNELS.SESSION_LIST,
    wrapIpcHandler(SessionListRequestSchema, (input) =>
      services.sessionRepo.listByProject(input.projectId),
    ),
  );

  registrar.handle(
    IPC_CHANNELS.SESSION_SEARCH,
    wrapIpcHandler(SessionSearchRequestSchema, (input) =>
      services.sessionRepo.searchByProject(input.projectId, input.query),
    ),
  );

  registrar.handle(
    IPC_CHANNELS.SESSION_CREATE,
    wrapIpcHandler(SessionCreateRequestSchema, (input) =>
      services.sessionRepo.create(input.projectId, input.title ?? '新会话'),
    ),
  );

  registrar.handle(
    IPC_CHANNELS.SESSION_RENAME,
    wrapIpcHandler(SessionRenameRequestSchema, (input) => {
      const updated = services.sessionRepo.rename(
        input.projectId,
        input.sessionId,
        input.title,
      );
      if (!updated) {
        throw new BeeclawError(
          ERROR_CODES.ERR_CROSS_SESSION_FORBIDDEN,
          'Session does not belong to current project',
        );
      }
      return updated;
    }),
  );

  registrar.handle(
    IPC_CHANNELS.SESSION_DELETE,
    wrapIpcHandler(SessionDeleteRequestSchema, async (input) => {
      const session = services.sessionRepo.getByIdScoped(input.projectId, input.sessionId);
      if (!session) {
        throw new BeeclawError(
          ERROR_CODES.ERR_CROSS_SESSION_FORBIDDEN,
          'Session does not belong to current project',
        );
      }

      const activeReqs = services.reqRepo.listActiveForSessionDelete(
        input.projectId,
        input.sessionId,
      );
      if (activeReqs.length > 0 && !input.confirmStopActive) {
        return {
          deleted: false,
          requiresConfirm: true,
          activeRequirements: activeReqs,
        };
      }

      const sessionReqs = services.reqRepo.listBySession(input.projectId, input.sessionId);
      for (const req of activeReqs) {
        await services.scheduler.stopRequirement(input.projectId, input.sessionId, req.id);
      }
      services.sessionRepo.delete(input.projectId, input.sessionId);

      // Clean up orphaned disk scratch/artifact/attachment directories for the deleted session
      const cleanupPaths = [
        path.join(services.userDataDir, 'attachments', input.sessionId),
        ...sessionReqs.flatMap((req) => [
          path.join(services.userDataDir, 'stage-scratch', `req-${req.id}`),
          path.join(services.userDataDir, 'artifacts', `req-${req.id}`),
        ]),
      ];
      for (const targetPath of cleanupPaths) {
        try {
          fs.rmSync(targetPath, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup
        }
      }
      return { deleted: true };
    }),
  );

  registrar.handle(
    IPC_CHANNELS.SESSION_LIST_MESSAGES,
    wrapIpcHandler(SessionScopedRequestSchema, (input) => {
      const messages = services.sessionRepo.listMessages(input.projectId, input.sessionId);
      if (!messages) {
        throw new BeeclawError(
          ERROR_CODES.ERR_CROSS_SESSION_FORBIDDEN,
          'Session does not belong to current project',
        );
      }
      return messages;
    }),
  );

  registrar.handle(
    IPC_CHANNELS.SESSION_LIST_MESSAGES_PAGE,
    wrapIpcHandler(SessionListMessagesPageRequestSchema, (input) => {
      const page = services.sessionRepo.listMessagesPage(input.projectId, input.sessionId, {
        limit: input.limit,
        beforeMessageId: input.beforeMessageId,
      });
      if (!page) {
        throw new BeeclawError(
          ERROR_CODES.ERR_CROSS_SESSION_FORBIDDEN,
          'Session does not belong to current project',
        );
      }
      return page;
    }),
  );

  registrar.handle(
    IPC_CHANNELS.SESSION_GET_DRAFT,
    wrapIpcHandler(SessionScopedRequestSchema, (input) => {
      const draft = services.sessionRepo.getDraft(input.projectId, input.sessionId);
      if (!draft) {
        throw new BeeclawError(
          ERROR_CODES.ERR_CROSS_SESSION_FORBIDDEN,
          'Session does not belong to current project',
        );
      }
      return draft;
    }),
  );

  registrar.handle(
    IPC_CHANNELS.SESSION_SAVE_DRAFT,
    wrapIpcHandler(SessionSaveDraftRequestSchema, (input) => {
      const saved = services.sessionRepo.saveDraft(input.projectId, input.sessionId, {
        textContent: input.textContent,
        images: input.images,
        files: input.files,
        pastes: input.pastes,
      });
      if (!saved) {
        throw new BeeclawError(
          ERROR_CODES.ERR_CROSS_SESSION_FORBIDDEN,
          'Session does not belong to current project',
        );
      }
      return saved;
    }),
  );

  registrar.handle(
    IPC_CHANNELS.SESSION_ATTACH_FILES,
    wrapIpcHandler(SessionAttachFilesRequestSchema, async (input) => {
      const session = services.sessionRepo.getByIdScoped(input.projectId, input.sessionId);
      if (!session) {
        throw new BeeclawError(
          ERROR_CODES.ERR_CROSS_SESSION_FORBIDDEN,
          'Session does not belong to current project',
        );
      }

      const paths = input.filePaths ?? (await services.dialogPort.pickFiles());
      const images: DraftImage[] = [];
      const files: DraftFile[] = [];
      const cacheDir = path.join(services.userDataDir, 'attachments', input.sessionId);

      for (const filePath of paths) {
        if (!fs.existsSync(filePath)) continue;
        const stat = fs.statSync(filePath);
        const ext = path.extname(filePath).toLowerCase();
        const name = path.basename(filePath);
        const id = `att-${randomUUID().slice(0, 8)}`;

        if (IMAGE_EXTS.has(ext)) {
          fs.mkdirSync(cacheDir, { recursive: true });
          const destPath = path.join(cacheDir, `${id}-${name}`);
          fs.copyFileSync(filePath, destPath);
          images.push({
            id,
            name,
            localCachePath: destPath,
            mimeType: ext === '.png' ? 'image/png' : 'image/jpeg',
            sizeBytes: stat.size,
          });
        } else {
          files.push({
            id,
            name,
            path: filePath,
            sizeBytes: stat.size,
          });
        }
      }

      return { images, files };
    }),
  );

  registrar.handle(
    IPC_CHANNELS.SESSION_CACHE_IMAGE,
    wrapIpcHandler(SessionCacheImageRequestSchema, (input) => {
      const session = services.sessionRepo.getByIdScoped(input.projectId, input.sessionId);
      if (!session) {
        throw new BeeclawError(
          ERROR_CODES.ERR_CROSS_SESSION_FORBIDDEN,
          'Session does not belong to current project',
        );
      }
      const cacheDir = path.join(services.userDataDir, 'attachments', input.sessionId);
      fs.mkdirSync(cacheDir, { recursive: true });
      const id = `img-${randomUUID().slice(0, 8)}`;
      const safeName = path.basename(input.name).replace(/[^a-zA-Z0-9._-]/g, '_');
      const destPath = path.join(cacheDir, `${id}-${safeName}`);
      const buffer = Buffer.from(input.base64Data, 'base64');
      fs.writeFileSync(destPath, buffer);
      return {
        id,
        name: input.name,
        localCachePath: destPath,
        mimeType: input.mimeType,
        sizeBytes: buffer.length,
      };
    }),
  );
}
