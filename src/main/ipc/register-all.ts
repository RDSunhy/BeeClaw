import { AsyncLocalStorage } from 'node:async_hooks';
import { ZodError, type ZodType, type ZodTypeDef } from 'zod';
import { ERROR_CODES } from '@shared/constants';
import { BeeclawError, err, ok, type Result } from '@shared/result';
import type { SqliteDatabase } from '@main/db/database';
import type { AppSettingsRepository } from '@main/db/repositories/app-settings-repository';
import type { GuardrailRepository } from '@main/db/repositories/guardrail-repository';
import type { MemoryRepository } from '@main/db/repositories/memory-repository';
import type { ProjectRepository } from '@main/db/repositories/project-repository';
import type { RequirementRepository } from '@main/db/repositories/requirement-repository';
import type { RoleRepository } from '@main/db/repositories/role-repository';
import type { SessionRepository } from '@main/db/repositories/session-repository';
import type { StageRepository } from '@main/db/repositories/stage-repository';
import type { BackupService } from '@main/backup/backup-service';
import type { CodexAdapter } from '@main/engine/codex-adapter';
import type { MockAdapter } from '@main/engine/mock-adapter';
import type { DiffService } from '@main/git/diff-service';
import type { ExternalToolsService } from '@main/git/external-tools';
import type { GitService } from '@main/git/git-service';
import type { HeadWatcher } from '@main/git/head-watcher';
import type { WorktreeManager } from '@main/git/worktree-manager';
import type { ActiveProcessRegistry } from '@main/guardrail/process-tree-killer';
import type { AppLogger } from '@main/logging/app-logger';
import type { DirectService } from '@main/orchestrator/direct-service';
import type { RouterLoop } from '@main/orchestrator/router-loop';
import type { Scheduler } from '@main/orchestrator/scheduler';
import type { StageDocumentStore } from '@main/orchestrator/stage-document-store';
import type { UpdaterService } from '@main/updater/updater-service';
import type { IpcEventBus } from './event-bus';
import { registerAppHandlers } from './app-handlers';
import { registerBackupHandlers } from './backup-handlers';
import { registerCardHandlers } from './card-handlers';
import { registerChatHandlers } from './chat-handlers';
import { registerDocumentHandlers } from './document-handlers';
import { registerGitHandlers } from './git-handlers';
import { registerProjectHandlers } from './project-handlers';
import { registerRequirementHandlers } from './requirement-handlers';
import { registerSessionHandlers } from './session-handlers';

export interface IpcRegistrar {
  handle(
    channel: string,
    listener: (event: unknown, rawArgs: unknown) => Promise<unknown>,
  ): void;
}

export interface DialogPort {
  pickDirectory(): Promise<string | null>;
  pickFiles(): Promise<string[]>;
  pickBackupSavePath(defaultName: string): Promise<string | null>;
  pickBackupOpenPath(): Promise<string | null>;
  pickDocumentSavePath?(defaultName: string, ext: 'md' | 'html'): Promise<string | null>;
  openPath(targetPath: string): Promise<string>;
}

export interface AppServices {
  db: SqliteDatabase;
  userDataDir: string;
  logsDir: string;
  settingsRepo: AppSettingsRepository;
  projectRepo: ProjectRepository;
  roleRepo: RoleRepository;
  sessionRepo: SessionRepository;
  reqRepo: RequirementRepository;
  stageRepo: StageRepository;
  memoryRepo: MemoryRepository;
  guardrailRepo: GuardrailRepository;
  scheduler: Scheduler;
  routerLoop: RouterLoop;
  directService: DirectService;
  stageDocStore?: StageDocumentStore;
  backupService: BackupService;
  gitService: GitService;
  worktreeManager: WorktreeManager;
  headWatcher: HeadWatcher;
  diffService: DiffService;
  externalTools: ExternalToolsService;
  codexAdapter: CodexAdapter;
  mockAdapter: MockAdapter;
  activeProcessRegistry: ActiveProcessRegistry;
  appLogger: AppLogger;
  updaterService: UpdaterService;
  eventBus: IpcEventBus;
  dialogPort: DialogPort;
  getActiveDrawerReqId: () => number | null;
  setActiveDrawerReqId: (reqId: number | null) => void;
}

let activeIpcLogger: AppLogger | null = null;
const ipcChannelStorage = new AsyncLocalStorage<string>();

export function wrapIpcHandler<TInput, TOutput>(
  schema: ZodType<TInput, ZodTypeDef, unknown> | null,
  handler: (input: TInput) => Promise<TOutput> | TOutput,
): (_event: unknown, rawArgs: unknown) => Promise<Result<TOutput>> {
  return async (_event: unknown, rawArgs: unknown): Promise<Result<TOutput>> => {
    const channel = ipcChannelStorage.getStore();
    try {
      const parsedInput = schema ? schema.parse(rawArgs ?? {}) : (rawArgs as TInput);
      const data = await handler(parsedInput);
      return ok(data);
    } catch (error) {
      if (error instanceof BeeclawError) {
        activeIpcLogger?.logApp(
          'ipc.business_error',
          error.message,
          { code: error.code, ...(channel ? { channel } : {}) },
          'WARN',
        );
        return err(error.code, error.message, error.details);
      }
      if (error instanceof ZodError) {
        const detailsMsg = error.issues
          .map((i) => `${i.path.join('.') || 'input'}: ${i.message}`)
          .join('; ');
        activeIpcLogger?.logApp(
          'ipc.validation_error',
          detailsMsg,
          channel ? { channel } : undefined,
          'WARN',
        );
        return err(ERROR_CODES.ERR_VALIDATION_FAILED, detailsMsg);
      }
      const message = error instanceof Error ? error.message : String(error);
      activeIpcLogger?.logApp(
        'ipc.internal_error',
        message,
        { error, ...(channel ? { channel } : {}) },
        'ERROR',
      );
      return err(ERROR_CODES.ERR_INTERNAL, message);
    }
  };
}

export function registerAllIpcHandlers(
  registrar: IpcRegistrar,
  services: AppServices,
): void {
  activeIpcLogger = services.appLogger;
  const loggingRegistrar: IpcRegistrar = {
    handle(channel, listener) {
      registrar.handle(channel, (event, rawArgs) =>
        ipcChannelStorage.run(channel, () => listener(event, rawArgs)),
      );
    },
  };
  registerAppHandlers(loggingRegistrar, services);
  registerProjectHandlers(loggingRegistrar, services);
  registerSessionHandlers(loggingRegistrar, services);
  registerChatHandlers(loggingRegistrar, services);
  registerCardHandlers(loggingRegistrar, services);
  registerRequirementHandlers(loggingRegistrar, services);
  registerGitHandlers(loggingRegistrar, services);
  registerDocumentHandlers(loggingRegistrar, services);
  registerBackupHandlers(loggingRegistrar, services);
}
