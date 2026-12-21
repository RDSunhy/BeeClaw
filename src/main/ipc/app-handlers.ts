import fs from 'node:fs';
import { z } from 'zod';
import type {
  EngineHealthDto,
  EngineModelCatalogDto,
  EngineType,
  UsageSummaryDto,
} from '@shared/domain';
import {
  EngineListModelsRequestSchema,
  IPC_CHANNELS,
  SettingsUpdateRequestSchema,
  UiSetActiveDrawerRequestSchema,
  UpdaterInstallRequestSchema,
} from '@shared/ipc';
import type { EngineAvailability } from '@main/engine/agent-adapter';
import { resolveEffectivePath } from '@main/engine/shell-path';
import { wrapIpcHandler, type AppServices, type IpcRegistrar } from './register-all';

const HEALTH_CACHE_TTL_MS = 5000;
const MODEL_CATALOG_CACHE_TTL_MS = 30_000;
const availabilityCache = new WeakMap<
  AppServices,
  { expiresAt: number; value: EngineAvailability }
>();
const modelCatalogCache = new WeakMap<
  AppServices,
  Map<EngineType, { expiresAt: number; value: EngineModelCatalogDto }>
>();

async function getEngineModelsCached(
  services: AppServices,
  engine: EngineType,
  forceRefresh = false,
): Promise<EngineModelCatalogDto> {
  const now = Date.now();
  let engineMap = modelCatalogCache.get(services);
  if (!engineMap) {
    engineMap = new Map();
    modelCatalogCache.set(services, engineMap);
  }
  const cached = engineMap.get(engine);
  if (!forceRefresh && cached && cached.expiresAt > now) {
    return cached.value;
  }
  const fresh =
    engine === 'mock'
      ? await services.mockAdapter.listModels()
      : await services.codexAdapter.listModels();
  if (fresh.available && fresh.models.length > 0) {
    engineMap.set(engine, {
      expiresAt: now + MODEL_CATALOG_CACHE_TTL_MS,
      value: fresh,
    });
  } else {
    engineMap.delete(engine);
  }
  return fresh;
}

async function getCodexAvailabilityCached(
  services: AppServices,
  forceRefresh = false,
): Promise<EngineAvailability> {
  const now = Date.now();
  const cached = availabilityCache.get(services);
  if (!forceRefresh && cached && cached.expiresAt > now) {
    return cached.value;
  }
  const fresh = await services.codexAdapter.detectAvailability();
  availabilityCache.set(services, {
    expiresAt: now + HEALTH_CACHE_TTL_MS,
    value: fresh,
  });
  return fresh;
}

async function computeEngineHealth(
  services: AppServices,
  forceRefresh = false,
): Promise<EngineHealthDto> {
  const settings = services.settingsRepo.getAll();
  const isMockRouter = settings.routerEngine === 'mock';
  const codex = await getCodexAvailabilityCached(services, forceRefresh);
  const quota = services.codexAdapter.probeQuota();
  const codexReady = codex.available && codex.loggedIn;

  const routerReady = isMockRouter
    ? true
    : codexReady && settings.routerModel.trim().length > 0;

  let routerStatusMessage: string;
  if (isMockRouter) {
    routerStatusMessage =
      `Router ${settings.routerNickname || ''} · ${settings.routerModel || 'mock-router'} (MockAdapter)`.trim();
  } else if (!codexReady) {
    routerStatusMessage = codex.message;
  } else if (!settings.routerModel.trim()) {
    routerStatusMessage = 'Router 未配置模型（请在设置中选择 Codex 模型）';
  } else {
    routerStatusMessage =
      `Router ${settings.routerNickname || ''} · ${settings.routerModel} (Codex ${codex.version ?? ''})`.trim();
  }

  return {
    codexAvailable: codex.available,
    codexLoggedIn: codex.loggedIn,
    codexVersion: codex.version,
    codexExecutablePath: codex.executablePath,
    codexErrorCode: codex.errorCode,
    codexMessage: codex.message,
    mockAvailable: true,
    routerReady,
    routerStatusMessage,
    quotaReadable: isMockRouter ? false : quota.readable,
    quotaPercent: isMockRouter ? null : quota.percent,
    quotaLabel:
      !isMockRouter && quota.readable && quota.percent !== null
        ? quota.label
        : '当前引擎/模型暂不提供订阅窗口额度查询',
  };
}

export async function computeUsageSummary(
  services: AppServices,
  projectId?: string,
  sessionId?: string,
): Promise<UsageSummaryDto> {
  const health = await computeEngineHealth(services, false);
  const quotaLabel =
    health.quotaReadable && health.quotaPercent !== null
      ? health.quotaLabel
      : '当前引擎/模型暂不提供订阅窗口额度查询';
  if (!projectId || !sessionId) {
    return {
      sessionTotalTokens: 0,
      routerTokens: 0,
      requirementTokens: [],
      quotaReadable: health.quotaReadable,
      quotaPercent: health.quotaPercent,
      quotaLabel,
    };
  }

  const reqs = services.reqRepo.listBySession(projectId, sessionId);
  const requirementTokens = reqs.map((req) => {
    const stages = services.stageRepo.listByRequirement(req.id);
    const totalTokens =
      stages.length > 0
        ? stages.reduce((acc, st) => acc + (st.usage?.totalTokens ?? 0), 0)
        : (req.usage?.totalTokens ?? 0);
    return {
      requirementId: req.id,
      title: req.title,
      totalTokens,
      contextPercent: req.usage?.contextPercent ?? null,
    };
  });
  const reqSum = requirementTokens.reduce((acc, item) => acc + item.totalTokens, 0);
  const routerTokens = services.routerLoop.getSessionRouterTokens(sessionId);

  return {
    sessionTotalTokens: reqSum + routerTokens,
    routerTokens,
    requirementTokens,
    quotaReadable: health.quotaReadable,
    quotaPercent: health.quotaPercent,
    quotaLabel,
  };
}

export function registerAppHandlers(
  registrar: IpcRegistrar,
  services: AppServices,
): void {
  registrar.handle(
    IPC_CHANNELS.APP_BOOTSTRAP,
    wrapIpcHandler(z.object({}).optional(), async () => {
      // Warm Codex availability cache before snapshotting settings so slow subprocess checks
      // cannot return stale settings paired with newer settings updates.
      await getCodexAvailabilityCached(services, false);
      const settings = services.settingsRepo.getAll();
      const projects = services.projectRepo.list();
      const activeProject = services.projectRepo.getActive() ?? projects[0] ?? null;
      const roles = services.roleRepo.list();
      const guardrails = services.guardrailRepo.listGlobal(activeProject?.id);
      const sessions = activeProject
        ? services.sessionRepo.listByProject(activeProject.id)
        : [];
      const activeSessionId = sessions[0]?.id ?? null;
      const capsule = services.reqRepo.getCapsuleSummary(
        activeProject?.id ?? null,
        settings.maxConcurrency,
      );
      const engineHealth = await computeEngineHealth(services, false);
      const usage = await computeUsageSummary(
        services,
        activeProject?.id,
        activeSessionId ?? undefined,
      );
      const restartInterruptedCount = activeProject
        ? services.reqRepo.countInterruptedInProject(activeProject.id)
        : 0;

      return {
        projects,
        activeProject,
        roles,
        guardrails,
        settings,
        engineHealth,
        sessions,
        activeSessionId,
        capsule,
        usage,
        restartInterruptedCount,
        logsDir: services.logsDir,
      };
    }),
  );

  registrar.handle(
    IPC_CHANNELS.APP_GET_HEALTH,
    wrapIpcHandler(z.object({}).optional(), () => computeEngineHealth(services, true)),
  );

  registrar.handle(
    IPC_CHANNELS.APP_GET_EFFECTIVE_PATH,
    wrapIpcHandler(z.object({}).optional(), () => {
      const settings = services.settingsRepo.getAll();
      return resolveEffectivePath({ extraPath: settings.extraPath });
    }),
  );

  registrar.handle(
    IPC_CHANNELS.SETTINGS_UPDATE,
    wrapIpcHandler(SettingsUpdateRequestSchema, (patch) => {
      const updated = services.settingsRepo.updatePartial(patch);
      if (patch.logLevel !== undefined) {
        services.appLogger.setLevel(updated.logLevel);
      }
      services.appLogger.logApp('settings.updated', 'Updated application settings', {
        keys: Object.keys(patch).sort(),
        logLevel: updated.logLevel,
      });
      if (patch.codexPathOverride !== undefined) {
        services.codexAdapter.setImportedOverrideFallbackPath(null);
        availabilityCache.delete(services);
        modelCatalogCache.delete(services);
      }
      const activeProject = services.projectRepo.getActive();
      if (activeProject) {
        services.scheduler.scheduleNext(activeProject.id);
      }
      return updated;
    }),
  );

  registrar.handle(
    IPC_CHANNELS.ENGINE_RECHECK,
    wrapIpcHandler(z.object({}).optional(), () => {
      modelCatalogCache.delete(services);
      return computeEngineHealth(services, true);
    }),
  );

  registrar.handle(
    IPC_CHANNELS.ENGINE_LIST_MODELS,
    wrapIpcHandler(EngineListModelsRequestSchema, (input) =>
      getEngineModelsCached(services, input.engine, input.forceRefresh),
    ),
  );

  registrar.handle(
    IPC_CHANNELS.USAGE_REFRESH,
    wrapIpcHandler(
      z.object({ projectId: z.string().optional(), sessionId: z.string().optional() }).optional(),
      (input) => computeUsageSummary(services, input?.projectId, input?.sessionId),
    ),
  );

  registrar.handle(
    IPC_CHANNELS.UPDATER_CHECK,
    wrapIpcHandler(z.object({}).optional(), () => services.updaterService.checkForUpdates()),
  );

  registrar.handle(
    IPC_CHANNELS.UPDATER_DOWNLOAD,
    wrapIpcHandler(z.object({}).optional(), () => services.updaterService.downloadUpdate()),
  );

  registrar.handle(
    IPC_CHANNELS.UPDATER_INSTALL,
    wrapIpcHandler(UpdaterInstallRequestSchema, (input) =>
      services.updaterService.installUpdate({ confirm: input.confirm }),
    ),
  );

  registrar.handle(
    IPC_CHANNELS.LOGS_OPEN_DIR,
    wrapIpcHandler(z.object({}).optional(), async () => {
      fs.mkdirSync(services.logsDir, { recursive: true });
      services.appLogger.logApp('logs.open_dir', 'Opened local logs directory', {
        logsDir: services.logsDir,
      });
      await services.dialogPort.openPath(services.logsDir);
      return { ok: true as const, dirPath: services.logsDir };
    }),
  );

  registrar.handle(
    IPC_CHANNELS.UI_SET_ACTIVE_DRAWER,
    wrapIpcHandler(UiSetActiveDrawerRequestSchema, (input) => {
      services.setActiveDrawerReqId(input.reqId);
      return { ok: true as const };
    }),
  );
}
