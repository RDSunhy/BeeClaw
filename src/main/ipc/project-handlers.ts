import path from 'node:path';
import { z } from 'zod';
import { ERROR_CODES } from '@shared/constants';
import { RoleUpsertSchema } from '@shared/domain';
import {
  GuardrailDeleteRequestSchema,
  GuardrailListRequestSchema,
  GuardrailProjectOverrideRequestSchema,
  GuardrailUpsertRequestSchema,
  IPC_CHANNELS,
  MemoryDeleteRequestSchema,
  MemoryListRequestSchema,
  MemoryToggleRequestSchema,
  MemoryUpsertRequestSchema,
  ProjectRegisterPathRequestSchema,
  ProjectRemoveRequestSchema,
  ProjectSwitchRequestSchema,
  ProjectUpdateRequestSchema,
  RoleDeleteRequestSchema,
  RoleImportPresetsRequestSchema,
  RoleToggleRequestSchema,
} from '@shared/ipc';
import { BeeclawError } from '@shared/result';
import { validateWritableRootPath } from '@main/guardrail/sandbox-roots';
import { wrapIpcHandler, type AppServices, type IpcRegistrar } from './register-all';

async function registerOrActivateGitProject(services: AppServices, rootPath: string) {
  const verified = await services.gitService.verifyGitRepo(rootPath);
  const existing = services.projectRepo.getByRootPath(verified.rootPath);
  if (existing) {
    const baseBranch = await services.gitService.getCurrentBranch(verified.rootPath);
    services.projectRepo.update(existing.id, { baseBranch, pathMissing: false });
    const activated = services.projectRepo.setActive(existing.id)!;
    if (services.sessionRepo.listByProject(activated.id).length === 0) {
      services.sessionRepo.create(activated.id, '新会话');
    }
    services.scheduler.resumeAll(activated.id, 'project_switch');
    await services.headWatcher.watchProject(activated);
    return activated;
  }

  const baseBranch = await services.gitService.getCurrentBranch(verified.rootPath);
  const repoName = path.basename(verified.rootPath) || 'repo';
  const enabledRoleIds = services.roleRepo
    .list()
    .filter((r) => r.enabled)
    .map((r) => r.id);

  const created = services.projectRepo.create({
    name: repoName,
    rootPath: verified.rootPath,
    baseBranch,
    worktreeDir: `../${repoName}.sa-worktrees`,
    enabledRoleIds,
    activate: true,
  });

  services.sessionRepo.create(created.id, '新会话');
  await services.headWatcher.watchProject(created);
  return created;
}

export function registerProjectHandlers(
  registrar: IpcRegistrar,
  services: AppServices,
): void {
  registrar.handle(
    IPC_CHANNELS.PROJECT_PICK_FOLDER,
    wrapIpcHandler(z.object({}).optional(), async () => {
      const picked = await services.dialogPort.pickDirectory();
      if (!picked) return null;
      return registerOrActivateGitProject(services, picked);
    }),
  );

  registrar.handle(
    IPC_CHANNELS.PROJECT_REGISTER_PATH,
    wrapIpcHandler(ProjectRegisterPathRequestSchema, async (input) =>
      registerOrActivateGitProject(services, input.rootPath),
    ),
  );

  registrar.handle(
    IPC_CHANNELS.PROJECT_SWITCH,
    wrapIpcHandler(ProjectSwitchRequestSchema, async (input) => {
      const res = await services.scheduler.switchProject(
        input.targetProjectId,
        input.confirmPause,
      );
      return {
        switched: res.switched,
        requiresConfirm: res.requiresConfirm,
        affectedRequirements: res.affectedRequirements,
        activeProject: res.activeProject ?? undefined,
      };
    }),
  );

  registrar.handle(
    IPC_CHANNELS.PROJECT_UPDATE,
    wrapIpcHandler(ProjectUpdateRequestSchema, (input) => {
      const project = services.projectRepo.getById(input.projectId);
      if (!project) {
        throw new BeeclawError(ERROR_CODES.ERR_PROJECT_NOT_FOUND, 'Project not found');
      }
      const writableRoots = input.writableRoots
        ? Array.from(
            new Set(
              input.writableRoots.flatMap((root) =>
                validateWritableRootPath(root, {
                  accessMode: 'write',
                  repoRootPath: project.rootPath,
                }),
              ),
            ),
          )
        : undefined;
      const updated = services.projectRepo.update(input.projectId, {
        name: input.name,
        branchTemplate: input.branchTemplate,
        worktreeDir: input.worktreeDir,
        initScript: input.initScript,
        routerNote: input.routerNote,
        allowWorkerNetwork: input.allowWorkerNetwork,
        guardrailOverride: input.guardrailOverride,
        defaultWorkspaceMode: input.defaultWorkspaceMode,
        enabledRoleIds: input.enabledRoleIds,
        writableRoots,
      });
      if (!updated) {
        throw new BeeclawError(ERROR_CODES.ERR_PROJECT_NOT_FOUND, 'Project not found');
      }
      return updated;
    }),
  );

  registrar.handle(
    IPC_CHANNELS.PROJECT_REMOVE,
    wrapIpcHandler(ProjectRemoveRequestSchema, async (input) => {
      const project = services.projectRepo.getById(input.projectId);
      if (!project) {
        throw new BeeclawError(ERROR_CODES.ERR_PROJECT_NOT_FOUND, 'Project not found');
      }
      const active = services.reqRepo.listActiveForSwitchModal(input.projectId);
      if (active.length > 0) {
        throw new BeeclawError(
          ERROR_CODES.ERR_ACTIVE_TASKS_BLOCKING,
          `项目「${project.name}」仍有 ${active.length} 个进行中/排队中/H1 拦截任务，请先停止或暂停后再移除`,
        );
      }
      services.projectRepo.delete(input.projectId);
      const remaining = services.projectRepo.list();
      if (project.isActive && remaining.length > 0) {
        const nextActive = services.projectRepo.setActive(remaining[0].id);
        await services.headWatcher.watchProject(nextActive);
      } else if (project.isActive) {
        await services.headWatcher.watchProject(null);
      }
      return { removedProjectId: input.projectId };
    }),
  );

  // Roles
  registrar.handle(
    IPC_CHANNELS.ROLE_LIST,
    wrapIpcHandler(z.object({}).optional(), () => services.roleRepo.list()),
  );

  registrar.handle(
    IPC_CHANNELS.ROLE_UPSERT,
    wrapIpcHandler(RoleUpsertSchema, (input) => services.roleRepo.upsert(input)),
  );

  registrar.handle(
    IPC_CHANNELS.ROLE_TOGGLE_ENABLED,
    wrapIpcHandler(RoleToggleRequestSchema, (input) => {
      const updated = services.roleRepo.toggleEnabled(input.roleId, input.enabled);
      if (!updated) {
        throw new BeeclawError(ERROR_CODES.ERR_VALIDATION_FAILED, 'Role not found');
      }
      return updated;
    }),
  );

  registrar.handle(
    IPC_CHANNELS.ROLE_DELETE,
    wrapIpcHandler(RoleDeleteRequestSchema, (input) => {
      const affectedProjects = services.projectRepo.listAffectedByRole(input.roleId);
      if (affectedProjects.length > 0 && !input.confirm) {
        return {
          deleted: false,
          requiresConfirm: true,
          affectedProjects,
        };
      }
      services.projectRepo.removeRoleFromAllProjects(input.roleId);
      services.roleRepo.delete(input.roleId);
      return {
        deleted: true,
        affectedProjects,
      };
    }),
  );

  registrar.handle(
    IPC_CHANNELS.ROLE_IMPORT_PRESETS,
    wrapIpcHandler(RoleImportPresetsRequestSchema, (input) =>
      services.roleRepo.importPresets(input?.roleIds),
    ),
  );

  // Memories
  registrar.handle(
    IPC_CHANNELS.MEMORY_LIST,
    wrapIpcHandler(MemoryListRequestSchema, (input) =>
      services.memoryRepo.listByProject(input.projectId),
    ),
  );

  registrar.handle(
    IPC_CHANNELS.MEMORY_UPSERT,
    wrapIpcHandler(MemoryUpsertRequestSchema, (input) =>
      services.memoryRepo.upsert({
        id: input.id,
        projectId: input.projectId,
        memoryType: input.memoryType,
        content: input.content,
        source: input.source,
        enabled: input.enabled,
      }),
    ),
  );

  registrar.handle(
    IPC_CHANNELS.MEMORY_TOGGLE,
    wrapIpcHandler(MemoryToggleRequestSchema, (input) => {
      const updated = services.memoryRepo.toggleEnabled(
        input.projectId,
        input.memoryId,
        input.enabled,
      );
      if (!updated) {
        throw new BeeclawError(ERROR_CODES.ERR_CROSS_SESSION_FORBIDDEN, 'Memory not found');
      }
      return updated;
    }),
  );

  registrar.handle(
    IPC_CHANNELS.MEMORY_DELETE,
    wrapIpcHandler(MemoryDeleteRequestSchema, (input) => {
      const okDel = services.memoryRepo.delete(input.projectId, input.memoryId);
      if (!okDel) {
        throw new BeeclawError(ERROR_CODES.ERR_CROSS_SESSION_FORBIDDEN, 'Memory not found');
      }
      return { deletedId: input.memoryId };
    }),
  );

  // Guardrails
  registrar.handle(
    IPC_CHANNELS.GUARDRAIL_LIST,
    wrapIpcHandler(GuardrailListRequestSchema.optional(), (input) =>
      services.guardrailRepo.listGlobal(input?.projectId),
    ),
  );

  registrar.handle(
    IPC_CHANNELS.GUARDRAIL_UPSERT,
    wrapIpcHandler(GuardrailUpsertRequestSchema, (input) =>
      services.guardrailRepo.upsertGlobal(input),
    ),
  );

  registrar.handle(
    IPC_CHANNELS.GUARDRAIL_DELETE,
    wrapIpcHandler(GuardrailDeleteRequestSchema, (input) => {
      services.guardrailRepo.deleteGlobal(input.guardrailId);
      return { deletedId: input.guardrailId };
    }),
  );

  registrar.handle(
    IPC_CHANNELS.GUARDRAIL_RESET,
    wrapIpcHandler(z.object({}).optional(), () => services.guardrailRepo.resetBuiltins()),
  );

  registrar.handle(
    IPC_CHANNELS.GUARDRAIL_SET_PROJECT_OVERRIDE,
    wrapIpcHandler(GuardrailProjectOverrideRequestSchema, (input) => {
      services.guardrailRepo.setProjectOverride(
        input.projectId,
        input.guardrailId,
        input.enabled,
      );
      return services.guardrailRepo.listGlobal(input.projectId);
    }),
  );
}
