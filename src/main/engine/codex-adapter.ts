import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { ERROR_CODES, MIN_CODEX_VERSION } from '@shared/constants';
import type { EngineModelCatalogDto } from '@shared/domain';
import { BeeclawError } from '@shared/result';
import type { AppSettingsRepository } from '@main/db/repositories/app-settings-repository';
import type { GuardrailHookServer } from '@main/guardrail/guardrail-hook-server';
import { prepareManagedCodexHome } from '@main/guardrail/managed-codex-home';
import { ActiveProcessRegistry } from '@main/guardrail/process-tree-killer';
import type { LocalHttpMcpBridge } from '@main/mcp/local-http-mcp-bridge';
import type {
  AgentAdapter,
  AgentEvent,
  AgentLaunchConfig,
  AgentTurnHandle,
  AgentTurnInput,
  EngineAvailability,
} from './agent-adapter';
import {
  CodexProcessRunner,
  probeCodexAccount,
  probeCodexEnv,
  probeCodexModels,
  probeCodexVersion,
  resolveCodexBinary,
  type CodexBinaryResolution,
} from './codex-process-runner';

const execFileAsync = promisify(execFile);

export interface QuotaProbeResult {
  readable: boolean;
  percent: number | null;
  label: string;
}

/** Ensures the global empty coordination workspace `<userData>/router-workspace` exists (separate from `CODEX_HOME`). */
export function resolveRouterWorkspaceDir(userDataDir: string): string {
  const dir = path.join(userDataDir, 'router-workspace');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export class CodexAdapter implements AgentAdapter {
  readonly id = 'codex' as const;
  private readonly runner: CodexProcessRunner;
  private readonly verifiedOverridePaths = new Set<string>();
  private importedOverrideFallbackPath: string | null = null;
  private discoveredExternalMcpNames: string[] | null = null;

  constructor(
    private readonly settingsRepo: AppSettingsRepository,
    private readonly userDataDir: string,
    private readonly mcpBridge: LocalHttpMcpBridge,
    private readonly guardrailServer: GuardrailHookServer,
    readonly processRegistry: ActiveProcessRegistry,
    private readonly options?: {
      appRoot?: string;
      resourcesPath?: string;
      sourceCodexDir?: string;
      hookGuardScriptPath?: string;
    },
  ) {
    this.runner = new CodexProcessRunner(processRegistry);
  }

  /** Redline #2: discover external MCP server names solely via `codex mcp list` without ever reading config.toml. */
  private async refreshExternalMcpNames(
    executablePath: string,
    managedCodexHome: string,
    extraPath?: string,
  ): Promise<void> {
    try {
      const { stdout } = await execFileAsync(executablePath, ['mcp', 'list', '--json'], {
        env: {
          ...probeCodexEnv({ extraPath }),
          CODEX_HOME: managedCodexHome,
        },
        timeout: 2500,
        maxBuffer: 256 * 1024,
      });
      const parsed = JSON.parse(stdout) as unknown;
      const names = new Set<string>();
      const rows = Array.isArray(parsed)
        ? parsed
        : parsed && typeof parsed === 'object' && Array.isArray((parsed as { servers?: unknown[] }).servers)
          ? (parsed as { servers: unknown[] }).servers
          : [];
      for (const item of rows) {
        const name =
          typeof item === 'string'
            ? item.trim()
            : item && typeof item === 'object' && typeof (item as { name?: unknown }).name === 'string'
              ? (item as { name: string }).name.trim()
              : '';
        if (name && name !== 'beeclaw') names.add(name);
      }
      this.discoveredExternalMcpNames = Array.from(names);
    } catch {
      this.discoveredExternalMcpNames = [];
    }
  }

  /** Marks an imported invalid codexPathOverride to fall back to bundled binary until edited. */
  setImportedOverrideFallbackPath(overridePath: string | null): void {
    const trimmed = overridePath?.trim() ?? '';
    this.importedOverrideFallbackPath = trimmed || null;
  }

  private resolveEffectiveBinary(codexPathOverride: string): {
    resolution: CodexBinaryResolution;
    fallbackFromImportedOverride: boolean;
  } {
    const trimmed = codexPathOverride.trim();
    const shouldFallback =
      Boolean(trimmed) &&
      Boolean(this.importedOverrideFallbackPath) &&
      trimmed === this.importedOverrideFallbackPath;
    const resolution = resolveCodexBinary({
      codexPathOverride: shouldFallback ? '' : trimmed,
      appRoot: this.options?.appRoot,
      resourcesPath: this.options?.resourcesPath,
    });
    return {
      resolution,
      fallbackFromImportedOverride: shouldFallback,
    };
  }

  async detectAvailability(): Promise<EngineAvailability> {
    const settings = this.settingsRepo.getAll();
    const { resolution: binary, fallbackFromImportedOverride } = this.resolveEffectiveBinary(
      settings.codexPathOverride,
    );
    const fallbackNote = fallbackFromImportedOverride
      ? '；导入的自定义路径不可用，已自动回退内置二进制'
      : '';

    if (!binary.ok || !binary.executablePath) {
      return {
        available: false,
        loggedIn: false,
        version: null,
        executablePath: null,
        errorCode: binary.errorCode ?? ERROR_CODES.ERR_CODEX_NOT_FOUND,
        message: binary.message,
      };
    }

    const versionCheck = await probeCodexVersion(binary.executablePath, {
      extraPath: settings.extraPath,
    });
    if (!versionCheck.supported || !versionCheck.version) {
      this.verifiedOverridePaths.delete(binary.executablePath);
      return {
        available: false,
        loggedIn: false,
        version: versionCheck.version,
        executablePath: binary.executablePath,
        errorCode: ERROR_CODES.ERR_CODEX_VERSION_UNSUPPORTED,
        message: `Codex CLI version ${versionCheck.version ?? 'unknown'} does not meet minimum requirement >= ${MIN_CODEX_VERSION}`,
      };
    }
    if (binary.isOverride) {
      this.verifiedOverridePaths.add(binary.executablePath);
    }

    const sourceCodexDir = this.options?.sourceCodexDir ?? path.join(os.homedir(), '.codex');
    let codexHomeExists = false;
    try {
      codexHomeExists = fs.statSync(sourceCodexDir).isDirectory();
    } catch {
      codexHomeExists = false;
    }

    if (!codexHomeExists) {
      return {
        available: true,
        loggedIn: false,
        version: versionCheck.version,
        executablePath: binary.executablePath,
        errorCode: ERROR_CODES.ERR_CODEX_HOME_UNAVAILABLE,
        message: `未检测到宿主 Codex 目录（${sourceCodexDir}），请先安装并完成 codex login 登录`,
      };
    }

    let managedAuthProbeHome: string;
    try {
      managedAuthProbeHome = prepareManagedCodexHome({
        userDataDir: this.userDataDir,
        variant: 'auth-probe',
        enableHook: false,
        sourceCodexDir: this.options?.sourceCodexDir,
      }).managedDir;
    } catch (error) {
      return {
        available: true,
        loggedIn: false,
        version: versionCheck.version,
        executablePath: binary.executablePath,
        errorCode:
          error instanceof BeeclawError ? error.code : ERROR_CODES.ERR_CODEX_HOME_UNAVAILABLE,
        message: error instanceof Error ? error.message : String(error),
      };
    }

    // 1. Fast path: run `codex login status` inside isolated CODEX_HOME with API keys stripped.
    let loginFailureDetail = '';
    try {
      const { stdout, stderr } = await execFileAsync(binary.executablePath, ['login', 'status'], {
        env: {
          ...probeCodexEnv({ extraPath: settings.extraPath }),
          CODEX_HOME: managedAuthProbeHome,
        },
        timeout: 5000,
        maxBuffer: 128 * 1024,
      });
      const output = `${stdout}\n${stderr}`.trim();
      const notLoggedIn = /not logged in/i.test(output);
      if (!notLoggedIn) {
        await this.refreshExternalMcpNames(
          binary.executablePath,
          managedAuthProbeHome,
          settings.extraPath,
        );
        return {
          available: true,
          loggedIn: true,
          version: versionCheck.version,
          executablePath: binary.executablePath,
          errorCode: null,
          message: `Codex CLI ${versionCheck.version} 订阅已就绪（${output || 'Logged in'}${fallbackNote}）`,
        };
      }
      loginFailureDetail = output;
    } catch (error) {
      const execErr = error as { stdout?: string | Buffer; stderr?: string | Buffer; message?: string };
      const combined = [
        typeof execErr.stdout === 'string' ? execErr.stdout : execErr.stdout?.toString('utf8') ?? '',
        typeof execErr.stderr === 'string' ? execErr.stderr : execErr.stderr?.toString('utf8') ?? '',
      ]
        .map((s) => s.trim())
        .filter(Boolean)
        .join(' / ');
      loginFailureDetail =
        combined || (error instanceof Error ? error.message.split('\n')[0] : String(error));
    }

    // 2. Fallback: query `codex app-server` `account/read` (supports custom providers with
    // `requiresOpenaiAuth: false` and desktop/Keychain-backed sessions without ever reading config.toml/auth.json).
    try {
      const accountProbe = await probeCodexAccount({
        executablePath: binary.executablePath,
        codexHome: managedAuthProbeHome,
        timeoutMs: 5000,
        extraPath: settings.extraPath,
      });
      if (accountProbe.loggedIn) {
        await this.refreshExternalMcpNames(
          binary.executablePath,
          managedAuthProbeHome,
          settings.extraPath,
        );
        const detail = !accountProbe.requiresOpenaiAuth
          ? '当前配置免 OpenAI 登录 / 自定义 Provider'
          : accountProbe.email || accountProbe.planType || accountProbe.accountType || 'Logged in';
        return {
          available: true,
          loggedIn: true,
          version: versionCheck.version,
          executablePath: binary.executablePath,
          errorCode: null,
          message: `Codex CLI ${versionCheck.version} 已就绪（${detail}${fallbackNote}）`,
        };
      }
      return {
        available: true,
        loggedIn: false,
        version: versionCheck.version,
        executablePath: binary.executablePath,
        errorCode: ERROR_CODES.ERR_CODEX_AUTH_INVALID,
        message: 'Codex CLI 已就绪，但当前宿主尚未登录个人订阅账号（请运行 codex login）',
      };
    } catch {
      return {
        available: true,
        loggedIn: false,
        version: versionCheck.version,
        executablePath: binary.executablePath,
        errorCode: ERROR_CODES.ERR_CODEX_AUTH_INVALID,
        message: `Codex 登录态未就绪（请运行 codex login）：${loginFailureDetail || 'Not logged in'}`,
      };
    }
  }

  probeQuota(): QuotaProbeResult {
    // Graceful degradation (D53): never parse auth.json or config.toml directly.
    return {
      readable: false,
      percent: null,
      label: '当前账号未返回窗口额度',
    };
  }

  async listModels(): Promise<EngineModelCatalogDto> {
    const fetchedAt = new Date().toISOString();
    const settings = this.settingsRepo.getAll();
    const { resolution: binary } = this.resolveEffectiveBinary(settings.codexPathOverride);

    if (!binary.ok || !binary.executablePath) {
      return {
        engine: 'codex',
        available: false,
        models: [],
        fetchedAt,
        errorMessage: binary.message,
      };
    }

    if (binary.isOverride && !this.verifiedOverridePaths.has(binary.executablePath)) {
      const versionCheck = await probeCodexVersion(binary.executablePath, {
      extraPath: settings.extraPath,
    });
      if (!versionCheck.supported || !versionCheck.version) {
        this.verifiedOverridePaths.delete(binary.executablePath);
        return {
          engine: 'codex',
          available: false,
          models: [],
          fetchedAt,
          errorMessage: `Codex CLI version ${versionCheck.version ?? 'unknown'} does not meet minimum requirement >= ${MIN_CODEX_VERSION}`,
        };
      }
      this.verifiedOverridePaths.add(binary.executablePath);
    }

    const sourceCodexDir = this.options?.sourceCodexDir ?? path.join(os.homedir(), '.codex');
    let sourceExists = false;
    try {
      sourceExists = fs.statSync(sourceCodexDir).isDirectory();
    } catch {
      sourceExists = false;
    }

    let codexHome: string;
    if (sourceExists) {
      try {
        codexHome = prepareManagedCodexHome({
          userDataDir: this.userDataDir,
          variant: 'probe',
          enableHook: false,
          sourceCodexDir: this.options?.sourceCodexDir,
        }).managedDir;
      } catch (error) {
        return {
          engine: 'codex',
          available: false,
          models: [],
          fetchedAt,
          errorMessage: error instanceof Error ? error.message : String(error),
        };
      }
    } else {
      codexHome = path.join(this.userDataDir, 'codex-home-probe-empty');
      fs.mkdirSync(codexHome, { recursive: true });
    }

    try {
      const models = await probeCodexModels({
        executablePath: binary.executablePath,
        codexHome,
        extraPath: settings.extraPath,
      });
      return {
        engine: 'codex',
        available: true,
        models,
        fetchedAt,
        errorMessage: null,
      };
    } catch (error) {
      return {
        engine: 'codex',
        available: false,
        models: [],
        fetchedAt,
        errorMessage: error instanceof Error ? error.message : String(error),
      };
    }
  }

  runTurn(
    config: AgentLaunchConfig,
    input: AgentTurnInput,
    onEvent: (ev: AgentEvent) => void,
  ): AgentTurnHandle {
    const settings = this.settingsRepo.getAll();
    const { resolution: binary } = this.resolveEffectiveBinary(settings.codexPathOverride);

    if (!binary.ok || !binary.executablePath) {
      const msg = `${binary.errorCode ?? ERROR_CODES.ERR_CODEX_NOT_FOUND}: ${binary.message}`;
      onEvent({ type: 'turn.failed', message: msg });
      return {
        abort: async () => undefined,
        completion: Promise.resolve({
          threadId: input.resumeThreadId ?? null,
          finalResponse: '',
          usage: null,
          errorMessage: msg,
        }),
      };
    }

    const enableHook = config.mode === 'worker' && Boolean(config.guardrailSocketUrl);
    let managedHomeDir: string;
    try {
      const prepared = prepareManagedCodexHome({
        userDataDir: this.userDataDir,
        variant: config.mode,
        enableHook,
        sourceCodexDir: this.options?.sourceCodexDir,
        hookGuardScriptPath: this.options?.hookGuardScriptPath,
      });
      managedHomeDir = prepared.managedDir;
    } catch (error) {
      const code =
        error instanceof BeeclawError ? error.code : ERROR_CODES.ERR_CODEX_HOME_UNAVAILABLE;
      const msg = `${code}: ${error instanceof Error ? error.message : String(error)}`;
      onEvent({ type: 'turn.failed', message: msg });
      return {
        abort: async () => undefined,
        completion: Promise.resolve({
          threadId: input.resumeThreadId ?? null,
          finalResponse: '',
          usage: null,
          errorMessage: msg,
        }),
      };
    }

    const buildLaunchConfig = (): AgentLaunchConfig => {
      const effectiveConfig: AgentLaunchConfig =
        config.mode === 'router'
          ? {
              ...config,
              workingDirectory:
                config.workingDirectory || resolveRouterWorkspaceDir(this.userDataDir),
              disabledMcpServers:
                config.disabledMcpServers ?? this.discoveredExternalMcpNames ?? undefined,
            }
          : config;
      if (effectiveConfig.mode === 'router') {
        fs.mkdirSync(effectiveConfig.workingDirectory, { recursive: true });
      }
      return effectiveConfig;
    };

    const executionId =
      typeof config.meta?.executionId === 'string'
        ? config.meta.executionId.trim()
        : '';
    const turnId = executionId || `codex-${randomUUID().slice(0, 10)}`;
    const launchWithRunner = (execPath: string) => {
      const effectiveConfig = buildLaunchConfig();
      const hasGitDir = fs.existsSync(path.join(effectiveConfig.workingDirectory, '.git'));
      return this.runner.runTurn({
        executablePath: execPath,
        config: effectiveConfig,
        input,
        managedCodexHome: managedHomeDir,
        extraPath: settings.extraPath,
        mcpToken: effectiveConfig.mcpServerUrl ? this.mcpBridge.authToken : undefined,
        guardrailToken: enableHook ? this.guardrailServer.authToken : undefined,
        turnId,
        skipGitRepoCheck: effectiveConfig.mode === 'router' || !hasGitDir,
        onEvent,
      });
    };

    const needsVersionProbe = binary.isOverride && !this.verifiedOverridePaths.has(binary.executablePath);
    const needsRouterMcpDiscovery =
      config.mode === 'router' &&
      !config.disabledMcpServers &&
      this.discoveredExternalMcpNames === null;

    if (needsVersionProbe || needsRouterMcpDiscovery) {
      let innerHandle: AgentTurnHandle | null = null;
      let abortedBeforeSpawn = false;
      const execPath = binary.executablePath;
      const completion = (async () => {
        if (needsVersionProbe) {
          const versionCheck = await probeCodexVersion(execPath, {
            extraPath: settings.extraPath,
          });
          if (!versionCheck.supported || !versionCheck.version) {
            const msg = `${ERROR_CODES.ERR_CODEX_VERSION_UNSUPPORTED}: Codex CLI version ${
              versionCheck.version ?? 'unknown'
            } does not meet minimum requirement >= ${MIN_CODEX_VERSION}`;
            onEvent({ type: 'turn.failed', message: msg });
            return {
              threadId: input.resumeThreadId ?? null,
              finalResponse: '',
              usage: null,
              errorMessage: msg,
            };
          }
          this.verifiedOverridePaths.add(execPath);
        }
        if (needsRouterMcpDiscovery && !abortedBeforeSpawn) {
          await this.refreshExternalMcpNames(execPath, managedHomeDir, settings.extraPath);
        }
        if (abortedBeforeSpawn) {
          return {
            threadId: input.resumeThreadId ?? null,
            finalResponse: '',
            usage: null,
            aborted: true,
          };
        }
        innerHandle = launchWithRunner(execPath);
        return innerHandle.completion;
      })();

      return {
        abort: async (reason) => {
          abortedBeforeSpawn = true;
          if (innerHandle) {
            await innerHandle.abort(reason);
          } else {
            await completion.catch(() => undefined);
          }
        },
        completion,
      };
    }

    return launchWithRunner(binary.executablePath);
  }
}
