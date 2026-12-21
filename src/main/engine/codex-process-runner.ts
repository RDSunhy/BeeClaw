import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import readline from 'node:readline';
import { promisify } from 'node:util';
import { ERROR_CODES, MIN_CODEX_VERSION } from '@shared/constants';
import type { EngineModelInfo, TokenUsageSnapshot } from '@shared/domain';
import { ActiveProcessRegistry, killProcessTree } from '@main/guardrail/process-tree-killer';
import { redactText } from '@main/logging/redaction';
import type { AgentEvent, AgentLaunchConfig, AgentTurnHandle, AgentTurnInput } from './agent-adapter';
import { resolveEffectivePath, writeEnvPathValue } from './shell-path';

const execFileAsync = promisify(execFile);

export interface CodexBinaryResolution {
  ok: boolean;
  executablePath: string | null;
  isOverride: boolean;
  errorCode: string | null;
  message: string;
}

export interface CodexVersionCheckResult {
  supported: boolean;
  version: string | null;
  rawOutput: string;
}

export interface ParsedJsonlOutcome {
  events: AgentEvent[];
  turnCompleted?: boolean;
  suspendedForDecision?: boolean;
  finalResponseText?: string;
  usage?: TokenUsageSnapshot | null;
  errorMessage?: string;
  reasoningItem?: {
    itemId: string;
    text: string;
    isCompleted: boolean;
  };
}

export function redactSecrets(input: string): string {
  return redactText(input);
}

export function parseCodexVersion(raw: string): string | null {
  const match = /(\d+\.\d+\.\d+)/.exec(raw);
  return match ? match[1] : null;
}

export function isVersionAtLeast(actual: string, minimum = MIN_CODEX_VERSION): boolean {
  const parseTuple = (v: string) => v.split('.').map((part) => Number(part));
  const [aMaj = 0, aMin = 0, aPat = 0] = parseTuple(actual);
  const [mMaj = 0, mMin = 0, mPat = 0] = parseTuple(minimum);
  if (aMaj !== mMaj) return aMaj > mMaj;
  if (aMin !== mMin) return aMin > mMin;
  return aPat >= mPat;
}

export function stripApiKeyEnvVars(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const cleaned: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (value === undefined) continue;
    if (/^(OPENAI_API_KEY|CODEX_API_KEY)$/i.test(key)) {
      continue;
    }
    cleaned[key] = value;
  }
  return cleaned;
}

export function getPlatformPackageDescriptor(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): { packageName: string; targetTriple: string; binaryName: string } | null {
  const key = `${platform}:${arch}`;
  switch (key) {
    case 'darwin:arm64':
      return {
        packageName: '@openai/codex-darwin-arm64',
        targetTriple: 'aarch64-apple-darwin',
        binaryName: 'codex',
      };
    case 'darwin:x64':
      return {
        packageName: '@openai/codex-darwin-x64',
        targetTriple: 'x86_64-apple-darwin',
        binaryName: 'codex',
      };
    case 'linux:x64':
      return {
        packageName: '@openai/codex-linux-x64',
        targetTriple: 'x86_64-unknown-linux-musl',
        binaryName: 'codex',
      };
    case 'linux:arm64':
      return {
        packageName: '@openai/codex-linux-arm64',
        targetTriple: 'aarch64-unknown-linux-musl',
        binaryName: 'codex',
      };
    case 'win32:x64':
      return {
        packageName: '@openai/codex-win32-x64',
        targetTriple: 'x86_64-pc-windows-msvc',
        binaryName: 'codex.exe',
      };
    case 'win32:arm64':
      return {
        packageName: '@openai/codex-win32-arm64',
        targetTriple: 'aarch64-pc-windows-msvc',
        binaryName: 'codex.exe',
      };
    default:
      return null;
  }
}

export function resolveCodexBinary(options?: {
  codexPathOverride?: string;
  appRoot?: string;
  resourcesPath?: string;
  platform?: NodeJS.Platform;
  arch?: string;
}): CodexBinaryResolution {
  const override = options?.codexPathOverride?.trim() ?? '';
  if (override) {
    if (fs.existsSync(override)) {
      return {
        ok: true,
        executablePath: override,
        isOverride: true,
        errorCode: null,
        message: `Using custom Codex CLI path: ${override}`,
      };
    }
    return {
      ok: false,
      executablePath: null,
      isOverride: true,
      errorCode: ERROR_CODES.ERR_CODEX_NOT_FOUND,
      message: `Custom codexPathOverride executable not found: ${override}`,
    };
  }

  const descriptor = getPlatformPackageDescriptor(options?.platform, options?.arch);
  if (!descriptor) {
    return {
      ok: false,
      executablePath: null,
      isOverride: false,
      errorCode: ERROR_CODES.ERR_CODEX_NOT_FOUND,
      message: `Unsupported platform/arch for bundled Codex: ${options?.platform ?? process.platform}/${options?.arch ?? process.arch}`,
    };
  }

  const [, pkgLeaf] = descriptor.packageName.split('/');
  const candidates: string[] = [];

  const pushSearchRoot = (root: string) => {
    const normalized = root.replace(/app\.asar(?=[\\/]|$)/, 'app.asar.unpacked');
    if (normalized !== root) {
      candidates.push(
        path.join(
          normalized,
          'node_modules',
          '@openai',
          pkgLeaf,
          'vendor',
          descriptor.targetTriple,
          'bin',
          descriptor.binaryName,
        ),
      );
    }
    candidates.push(
      path.join(
        root,
        'node_modules',
        '@openai',
        pkgLeaf,
        'vendor',
        descriptor.targetTriple,
        'bin',
        descriptor.binaryName,
      ),
      path.join(
        root,
        'node_modules',
        '@openai',
        'codex',
        'vendor',
        descriptor.targetTriple,
        'bin',
        descriptor.binaryName,
      ),
    );
  };

  if (options?.resourcesPath) {
    pushSearchRoot(path.join(options.resourcesPath, 'app.asar.unpacked'));
    pushSearchRoot(options.resourcesPath);
  }
  const procResources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (procResources) {
    pushSearchRoot(path.join(procResources, 'app.asar.unpacked'));
  }
  if (options?.appRoot) {
    pushSearchRoot(options.appRoot);
  }
  pushSearchRoot(process.cwd());

  try {
    const req = createRequire(import.meta.url);
    const pkgJsonPath = req.resolve(`${descriptor.packageName}/package.json`);
    const resolvedVendorBin = path
      .join(
        path.dirname(pkgJsonPath),
        'vendor',
        descriptor.targetTriple,
        'bin',
        descriptor.binaryName,
      )
      .replace(/app\.asar(?=[\\/]|$)/, 'app.asar.unpacked');
    candidates.push(resolvedVendorBin);
  } catch {
    // Package resolution optional when searching custom appRoot
  }

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return {
        ok: true,
        executablePath: candidate,
        isOverride: false,
        errorCode: null,
        message: `Resolved bundled Codex binary: ${candidate}`,
      };
    }
  }

  return {
    ok: false,
    executablePath: null,
    isOverride: false,
    errorCode: ERROR_CODES.ERR_CODEX_NOT_FOUND,
    message: `Bundled ${descriptor.packageName} binary not found`,
  };
}

export function probeCodexEnv(options?: {
  baseEnv?: NodeJS.ProcessEnv;
  extraPath?: string;
  platform?: NodeJS.Platform;
  cachedShellPath?: string | null;
  homeDir?: string;
}): NodeJS.ProcessEnv {
  const env = stripApiKeyEnvVars(options?.baseEnv ?? process.env);
  const resolved = resolveEffectivePath({
    baseEnv: env,
    extraPath: options?.extraPath,
    platform: options?.platform,
    cachedShellPath: options?.cachedShellPath,
    homeDir: options?.homeDir,
  });
  writeEnvPathValue(env, resolved.effectivePath, options?.platform);
  return env;
}

export async function probeCodexVersion(
  executablePath: string,
  options?: { extraPath?: string },
): Promise<CodexVersionCheckResult> {
  try {
    const { stdout, stderr } = await execFileAsync(executablePath, ['--version'], {
      env: probeCodexEnv({ extraPath: options?.extraPath }),
      timeout: 5000,
      maxBuffer: 256 * 1024,
    });
    const rawOutput = `${stdout}\n${stderr}`.trim();
    const version = parseCodexVersion(rawOutput);
    return {
      supported: version !== null && isVersionAtLeast(version, MIN_CODEX_VERSION),
      version,
      rawOutput,
    };
  } catch (error) {
    return {
      supported: false,
      version: null,
      rawOutput: error instanceof Error ? error.message : String(error),
    };
  }
}

export interface CodexAccountProbeResult {
  loggedIn: boolean;
  requiresOpenaiAuth: boolean;
  accountType: string | null;
  email: string | null;
  planType: string | null;
}

async function withCodexAppServer<T>(
  options: {
    executablePath: string;
    codexHome: string;
    timeoutMs?: number;
    extraPath?: string;
    operationName: string;
  },
  handler: (sendRequest: (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>) => Promise<T>,
): Promise<T> {
  const timeoutMs = options.timeoutMs ?? 8000;
  const env = {
    ...probeCodexEnv({ extraPath: options.extraPath }),
    CODEX_HOME: options.codexHome,
  };

  const child = spawn(options.executablePath, ['app-server', '--listen', 'stdio://'], {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const stderrLines: string[] = [];
  child.stderr?.on('data', (chunk) => {
    const text = redactSecrets(String(chunk)).trim();
    if (text) {
      stderrLines.push(text);
      if (stderrLines.length > 20) stderrLines.shift();
    }
  });

  const rl = readline.createInterface({ input: child.stdout });
  const pending = new Map<
    number,
    { resolve: (result: Record<string, unknown>) => void; reject: (error: Error) => void }
  >();
  let nextRequestId = 1;
  let closed = false;

  const failAllPending = (error: Error) => {
    for (const entry of pending.values()) {
      entry.reject(error);
    }
    pending.clear();
  };

  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return;
    }
    const id = typeof msg.id === 'number' ? msg.id : null;
    if (id === null) return;
    const waiter = pending.get(id);
    if (!waiter) return;
    pending.delete(id);
    if (msg.error && typeof msg.error === 'object') {
      const errObj = msg.error as Record<string, unknown>;
      waiter.reject(
        new Error(redactSecrets(String(errObj.message ?? 'Codex app-server error'))),
      );
      return;
    }
    waiter.resolve((msg.result as Record<string, unknown>) ?? {});
  });

  child.once('error', (error) => {
    failAllPending(new Error(redactSecrets(error.message)));
  });
  child.once('close', (code) => {
    closed = true;
    const detail = stderrLines.slice(-4).join('\n');
    failAllPending(
      new Error(
        `Codex app-server exited unexpectedly (code=${code ?? 'null'})${
          detail ? `: ${detail}` : ''
        }`,
      ),
    );
  });

  const sendRequest = (method: string, params?: Record<string, unknown>) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      if (closed || !child.stdin.writable) {
        reject(new Error('Codex app-server stdio stream closed'));
        return;
      }
      const id = nextRequestId++;
      pending.set(id, { resolve, reject });
      const payload = JSON.stringify({
        jsonrpc: '2.0',
        id,
        method,
        ...(params ? { params } : {}),
      });
      child.stdin.write(`${payload}\n`, (writeErr) => {
        if (writeErr) {
          pending.delete(id);
          reject(writeErr);
        }
      });
    });

  const sendNotification = (method: string) => {
    if (!closed && child.stdin.writable) {
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method })}\n`);
    }
  };

  const cleanup = async () => {
    rl.close();
    try {
      child.stdin.end();
    } catch {
      // ignore
    }
    if (!closed && child.pid) {
      await killProcessTree(child.pid, { graceMs: 300 });
    }
  };

  let timer: NodeJS.Timeout | undefined;
  const runPromise = (async (): Promise<T> => {
    await sendRequest('initialize', {
      clientInfo: { name: 'beeclaw', version: '0.1.0' },
    });
    sendNotification('initialized');
    return await handler(sendRequest);
  })();

  runPromise.catch(() => undefined);

  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`Codex ${options.operationName} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });

  try {
    return await Promise.race([runPromise, timeoutPromise]);
  } finally {
    if (timer) clearTimeout(timer);
    await cleanup();
  }
}

export async function probeCodexAccount(options: {
  executablePath: string;
  codexHome: string;
  timeoutMs?: number;
  extraPath?: string;
}): Promise<CodexAccountProbeResult> {
  return withCodexAppServer(
    { ...options, operationName: 'account/read' },
    async (sendRequest) => {
      const result = await sendRequest('account/read', { refreshToken: false });
      const account =
        result.account && typeof result.account === 'object'
          ? (result.account as Record<string, unknown>)
          : null;
      const requiresOpenaiAuth = result.requiresOpenaiAuth !== false;
      const accountType =
        typeof account?.type === 'string' && account.type.trim() ? account.type.trim() : null;
      const email =
        typeof account?.email === 'string' && account.email.trim() ? account.email.trim() : null;
      const planType =
        typeof account?.planType === 'string' && account.planType.trim()
          ? account.planType.trim()
          : null;

      return {
        loggedIn: account !== null || !requiresOpenaiAuth,
        requiresOpenaiAuth,
        accountType,
        email,
        planType,
      };
    },
  );
}

export async function probeCodexModels(options: {
  executablePath: string;
  codexHome: string;
  timeoutMs?: number;
  extraPath?: string;
}): Promise<EngineModelInfo[]> {
  return withCodexAppServer(
    { ...options, operationName: 'model/list' },
    async (sendRequest) => {
      const collected: EngineModelInfo[] = [];
      const seenIds = new Set<string>();
      let cursor: string | null = null;
      for (let page = 0; page < 20; page++) {
        const result = await sendRequest('model/list', {
          limit: 100,
          includeHidden: false,
          ...(cursor ? { cursor } : {}),
        });
        const data = Array.isArray(result.data) ? result.data : [];
        for (const rawItem of data) {
          if (!rawItem || typeof rawItem !== 'object') continue;
          const item = rawItem as Record<string, unknown>;
          const id = String(item.model ?? item.id ?? '').trim();
          if (!id || seenIds.has(id)) continue;
          seenIds.add(id);

          const supportedReasoningEfforts = Array.isArray(item.supportedReasoningEfforts)
            ? item.supportedReasoningEfforts
                .map((opt) => {
                  if (!opt || typeof opt !== 'object') return null;
                  const rec = opt as Record<string, unknown>;
                  const value = String(rec.reasoningEffort ?? '').trim();
                  if (!value) return null;
                  return {
                    value,
                    description: String(rec.description ?? ''),
                  };
                })
                .filter((v): v is { value: string; description: string } => v !== null)
            : [];

          const rawDefaultEffort = item.defaultReasoningEffort;
          const defaultReasoningEffort =
            typeof rawDefaultEffort === 'string' && rawDefaultEffort.trim().length > 0
              ? rawDefaultEffort.trim()
              : null;

          collected.push({
            id,
            displayName: String(item.displayName ?? id).trim() || id,
            description: String(item.description ?? ''),
            isDefault: Boolean(item.isDefault),
            hidden: Boolean(item.hidden),
            supportedReasoningEfforts,
            defaultReasoningEffort,
          });
        }

        const nextCursor =
          typeof result.nextCursor === 'string' && result.nextCursor.length > 0
            ? result.nextCursor
            : null;
        if (!nextCursor) break;
        cursor = nextCursor;
      }

      return collected;
    },
  );
}

export function buildSanitizedCodexEnv(options: {
  baseEnv?: NodeJS.ProcessEnv;
  managedCodexHome: string;
  turnId: string;
  extraPath?: string;
  platform?: NodeJS.Platform;
  cachedShellPath?: string | null;
  homeDir?: string;
  mcpToken?: string;
  guardrailUrl?: string;
  guardrailToken?: string;
  envTags?: Record<string, string>;
  scratchTempDir?: string;
}): NodeJS.ProcessEnv {
  const env = probeCodexEnv({
    baseEnv: options.baseEnv,
    extraPath: options.extraPath,
    platform: options.platform,
    cachedShellPath: options.cachedShellPath,
    homeDir: options.homeDir,
  });
  for (const key of Object.keys(env)) {
    if (
      /^npm_/i.test(key) ||
      key === 'INIT_CWD' ||
      key === 'ELECTRON_EXEC_PATH' ||
      key === 'ELECTRON_RUN_AS_NODE'
    ) {
      delete env[key];
    }
  }
  env.CODEX_HOME = options.managedCodexHome;
  env.BEECLAW_TURN_ID = options.turnId;
  if (options.scratchTempDir) {
    env.TMPDIR = options.scratchTempDir;
    env.TMP = options.scratchTempDir;
    env.TEMP = options.scratchTempDir;
  }

  if (options.mcpToken) {
    env.BEECLAW_MCP_TOKEN = options.mcpToken;
  }
  if (options.guardrailUrl) {
    env.BEECLAW_GUARDRAIL_URL = options.guardrailUrl;
  }
  if (options.guardrailToken) {
    env.BEECLAW_GUARDRAIL_TOKEN = options.guardrailToken;
  }
  if (options.envTags) {
    for (const [key, value] of Object.entries(options.envTags)) {
      if (!/^(OPENAI_API_KEY|CODEX_API_KEY)$/i.test(key)) {
        env[key] = value;
      }
    }
  }
  return env;
}

export const ROUTER_DISABLED_CODEX_FEATURES = [
  'shell_tool',
  'unified_exec',
  'shell_snapshot',
  'sleep_tool',
  'multi_agent',
  'memories',
  'apps',
  'plugins',
  'browser_use',
  'computer_use',
  'skill_search',
] as const;

export function buildCodexExecArgs(
  config: AgentLaunchConfig,
  input: AgentTurnInput,
  options?: { skipGitRepoCheck?: boolean },
): string[] {
  const enableHookTrust = config.mode === 'worker' && Boolean(config.guardrailSocketUrl);
  // Router stays read-only; Workers use workspace-write so read-only roles keep network/tmp while repo write is blocked via writable_roots + Hook.
  const sandboxMode = config.mode === 'router' ? 'read-only' : 'workspace-write';

  const sharedConfigArgs: string[] = [];
  if (config.model) {
    sharedConfigArgs.push('--model', config.model);
  }
  sharedConfigArgs.push(
    '-c',
    'approval_policy="never"',
    '-c',
    'model_reasoning_summary="auto"',
    '-c',
    `sandbox_workspace_write.network_access=${config.networkAccessEnabled ? 'true' : 'false'}`,
  );
  if (config.mode === 'worker' && config.writableRoots && config.writableRoots.length > 0) {
    sharedConfigArgs.push(
      '-c',
      `sandbox_workspace_write.writable_roots=${JSON.stringify(config.writableRoots)}`,
    );
  }
  if (config.reasoningEffort) {
    sharedConfigArgs.push('-c', `model_reasoning_effort="${config.reasoningEffort}"`);
  }
  if (config.mode === 'router' && config.disabledMcpServers && config.disabledMcpServers.length > 0) {
    for (const serverName of config.disabledMcpServers) {
      if (/^[a-zA-Z0-9._-]+$/.test(serverName) && serverName !== 'beeclaw') {
        sharedConfigArgs.push('-c', `mcp_servers.${serverName}.enabled=false`);
      }
    }
  }
  if (config.mcpServerUrl) {
    sharedConfigArgs.push(
      '-c',
      `mcp_servers.beeclaw.url="${config.mcpServerUrl}"`,
      '-c',
      'mcp_servers.beeclaw.enabled=true',
      '-c',
      'mcp_servers.beeclaw.default_tools_approval_mode="approve"',
      '-c',
      'mcp_servers.beeclaw.bearer_token_env_var="BEECLAW_MCP_TOKEN"',
    );
  }
  if (config.mode === 'router') {
    for (const feature of ROUTER_DISABLED_CODEX_FEATURES) {
      sharedConfigArgs.push('--disable', feature);
    }
    if (config.ephemeral && !input.resumeThreadId) {
      sharedConfigArgs.push('--ephemeral');
    }
  }
  if (options?.skipGitRepoCheck || config.mode === 'router') {
    sharedConfigArgs.push('--skip-git-repo-check');
  }
  for (const imagePath of input.images ?? []) {
    sharedConfigArgs.push('--image', imagePath);
  }

  if (input.resumeThreadId) {
    return [
      'exec',
      '--sandbox',
      sandboxMode,
      '--cd',
      config.workingDirectory,
      'resume',
      '--json',
      ...(enableHookTrust ? ['--dangerously-bypass-hook-trust'] : []),
      ...sharedConfigArgs,
      input.resumeThreadId,
      '-',
    ];
  }

  return [
    'exec',
    '--json',
    ...(enableHookTrust ? ['--dangerously-bypass-hook-trust'] : []),
    '--sandbox',
    sandboxMode,
    '--cd',
    config.workingDirectory,
    ...sharedConfigArgs,
    '-',
  ];
}

export function estimateContextWindow(model?: string): number | null {
  if (!model) return null;
  const lower = model.toLowerCase();
  if (lower.includes('gpt-5') || lower.includes('codex') || lower.includes('o3') || lower.includes('o4')) {
    return 200_000;
  }
  if (lower.includes('gpt-4')) {
    return 128_000;
  }
  return null;
}

function extractReasoningSegments(value: unknown): string[] {
  if (typeof value === 'string') {
    return value ? [value] : [];
  }
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const entry of value) {
      if (typeof entry === 'string' && entry) {
        parts.push(entry);
      } else if (entry && typeof entry === 'object') {
        const text = (entry as Record<string, unknown>).text;
        if (typeof text === 'string' && text) {
          parts.push(text);
        }
      }
    }
    return parts;
  }
  return [];
}

function extractReasoningText(item: Record<string, unknown>): string {
  if (typeof item.text === 'string' && item.text) {
    return item.text;
  }
  const summaryParts = extractReasoningSegments(item.summary);
  if (summaryParts.length > 0) {
    return summaryParts.join('\n');
  }
  const contentParts = extractReasoningSegments(item.content);
  if (contentParts.length > 0) {
    return contentParts.join('\n');
  }
  return '';
}

export function parseCodexJsonlLine(line: string, model?: string): ParsedJsonlOutcome | null {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.startsWith('{')) return null;

  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return null;
  }

  const eventType = String(raw.type ?? '');
  const events: AgentEvent[] = [];

  if (eventType === 'thread.started' && typeof raw.thread_id === 'string') {
    events.push({ type: 'thread.started', threadId: raw.thread_id });
    return { events };
  }

  if (eventType === 'turn.failed' || eventType === 'error') {
    const errObj = raw.error as Record<string, unknown> | undefined;
    const message = String(errObj?.message ?? raw.message ?? 'Codex turn failed');
    events.push({ type: 'turn.failed', message });
    return { events, errorMessage: message };
  }

  if (eventType === 'turn.completed') {
    const rawUsage = (raw.usage ?? {}) as Record<string, unknown>;
    const inputTokens = Number(rawUsage.input_tokens ?? 0);
    const cachedInputTokens = Number(rawUsage.cached_input_tokens ?? 0);
    const cacheWriteInputTokens = Number(rawUsage.cache_write_input_tokens ?? 0);
    const outputTokens = Number(rawUsage.output_tokens ?? 0);
    const reasoningOutputTokens = Number(rawUsage.reasoning_output_tokens ?? 0);
    const totalTokens = inputTokens + outputTokens;
    const contextWindow = estimateContextWindow(model);
    const contextPercent =
      contextWindow && contextWindow > 0
        ? Math.min(100, Math.round((totalTokens / contextWindow) * 100))
        : null;

    const usage: TokenUsageSnapshot = {
      inputTokens,
      cachedInputTokens,
      cacheWriteInputTokens,
      outputTokens,
      reasoningOutputTokens,
      totalTokens,
      contextWindow,
      contextPercent,
    };
    events.push({ type: 'usage.reported', usage });
    return { events, usage, turnCompleted: true };
  }

  if (
    eventType === 'reasoning_content_delta' ||
    eventType === 'reasoning_raw_content_delta' ||
    eventType === 'agent_reasoning'
  ) {
    const delta =
      typeof raw.delta === 'string'
        ? raw.delta
        : typeof raw.text === 'string'
          ? raw.text
          : '';
    if (delta) {
      events.push({ type: 'thinking.delta', text: delta });
    }
    return { events };
  }

  if (eventType === 'item.started' || eventType === 'item.updated' || eventType === 'item.completed') {
    const item = (raw.item ?? {}) as Record<string, unknown>;
    const itemType = String(item.type ?? '');
    const itemId = String(item.id ?? `item-${randomUUID().slice(0, 8)}`);

    if (itemType === 'reasoning') {
      const text = extractReasoningText(item);
      if (text) {
        events.push({ type: 'thinking.delta', text });
      }
      return {
        events,
        reasoningItem: {
          itemId,
          text,
          isCompleted: eventType === 'item.completed',
        },
      };
    }

    if (itemType === 'agent_message' && eventType === 'item.completed') {
      const text = typeof item.text === 'string' ? item.text : '';
      events.push({ type: 'message.completed', text });
      return { events, finalResponseText: text };
    }

    if (itemType === 'command_execution') {
      const command = String(item.command ?? '');
      if (eventType === 'item.started') {
        events.push({ type: 'command.started', itemId, command });
      } else {
        events.push({
          type: 'command.completed',
          itemId,
          command,
          exitCode: Number(item.exit_code ?? 0),
          output: String(item.aggregated_output ?? ''),
        });
      }
      return { events };
    }

    if (itemType === 'file_change' && eventType === 'item.completed') {
      const rawChanges = Array.isArray(item.changes) ? item.changes : [];
      const changes = rawChanges
        .filter((c): c is Record<string, unknown> => typeof c === 'object' && c !== null)
        .map((c) => {
          const kindRaw = String(c.kind ?? 'update');
          const kind: 'add' | 'update' | 'delete' =
            kindRaw === 'add' || kindRaw === 'delete' ? kindRaw : 'update';
          return {
            path: String(c.path ?? ''),
            kind,
          };
        });
      if (changes.length > 0) {
        events.push({ type: 'file.changed', changes });
      }
      return { events };
    }

    if (itemType === 'mcp_tool_call') {
      const server = String(item.server ?? 'beeclaw');
      const tool = String(item.tool ?? '');
      const statusRaw = String(item.status ?? '');
      const status =
        statusRaw === 'completed'
          ? ('completed' as const)
          : statusRaw === 'failed'
            ? ('failed' as const)
            : ('in_progress' as const);
      const errObj = item.error as Record<string, unknown> | undefined;
      const errMsg = typeof errObj?.message === 'string' ? errObj.message : undefined;
      events.push({ type: 'mcp.called', server, tool, status, error: errMsg });

      let suspendedForDecision = false;
      if (tool === 'ask_decision' && status === 'completed') {
        const resultText = JSON.stringify(item.result ?? '');
        if (resultText.includes('suspended_for_user_input')) {
          suspendedForDecision = true;
        }
      }
      return { events, suspendedForDecision };
    }
  }

  return null;
}

export class CodexProcessRunner {
  constructor(private readonly processRegistry: ActiveProcessRegistry) {}

  runTurn(params: {
    executablePath: string;
    config: AgentLaunchConfig;
    input: AgentTurnInput;
    managedCodexHome: string;
    extraPath?: string;
    mcpToken?: string;
    guardrailToken?: string;
    turnId?: string;
    skipGitRepoCheck?: boolean;
    postTurnExitGraceMs?: number;
    postExitCloseGraceMs?: number;
    onEvent: (ev: AgentEvent) => void;
  }): AgentTurnHandle {
    const turnId = params.turnId ?? `turn-${randomUUID().slice(0, 10)}`;
    const postTurnExitGraceMs = params.postTurnExitGraceMs ?? 5000;
    const postExitCloseGraceMs = params.postExitCloseGraceMs ?? 2000;
    const args = buildCodexExecArgs(params.config, params.input, {
      skipGitRepoCheck: params.skipGitRepoCheck,
    });
    const env = buildSanitizedCodexEnv({
      managedCodexHome: params.managedCodexHome,
      turnId,
      extraPath: params.extraPath,
      mcpToken: params.mcpToken,
      guardrailUrl: params.config.guardrailSocketUrl,
      guardrailToken: params.guardrailToken,
      envTags: params.config.envTags,
      scratchTempDir: params.config.scratchTempDir,
    });

    let child: ReturnType<typeof spawn> | null = null;
    let aborted = false;
    let settled = false;
    let sawTurnCompleted = false;
    let forcingPostTurnCleanup = false;
    let postTurnTimer: NodeJS.Timeout | null = null;
    let postExitTimer: NodeJS.Timeout | null = null;
    let threadId: string | null = params.input.resumeThreadId ?? null;
    let finalResponse = '';
    let usage: TokenUsageSnapshot | null = null;
    let streamError = '';
    let suspendedForDecision = false;
    const stderrLines: string[] = [];

    const completion = new Promise<{
      threadId: string | null;
      finalResponse: string;
      usage: TokenUsageSnapshot | null;
      aborted?: boolean;
      errorMessage?: string;
      suspendedForDecision?: boolean;
    }>((resolve) => {
      const finish = (outcome: {
        threadId: string | null;
        finalResponse: string;
        usage: TokenUsageSnapshot | null;
        aborted?: boolean;
        errorMessage?: string;
        suspendedForDecision?: boolean;
      }) => {
        if (settled) return;
        settled = true;
        if (postTurnTimer) {
          clearTimeout(postTurnTimer);
          postTurnTimer = null;
        }
        if (postExitTimer) {
          clearTimeout(postExitTimer);
          postExitTimer = null;
        }
        this.processRegistry.unregister(turnId);
        resolve(outcome);
      };

      const resolveFromExitCode = (code: number | null, signal: NodeJS.Signals | null) => {
        if (aborted) {
          finish({
            threadId,
            finalResponse,
            usage,
            aborted: true,
            suspendedForDecision,
          });
          return;
        }

        if (forcingPostTurnCleanup) {
          finish({
            threadId,
            finalResponse,
            usage,
            suspendedForDecision,
          });
          return;
        }

        if (streamError) {
          finish({
            threadId,
            finalResponse,
            usage,
            errorMessage: redactSecrets(streamError),
            suspendedForDecision,
          });
          return;
        }

        if (code !== 0 && !sawTurnCompleted) {
          const detail = stderrLines.slice(-6).join('\n');
          const msg = `Codex exited with code ${code ?? 'null'}${signal ? ` (${signal})` : ''}${
            detail ? `: ${detail}` : ''
          }`;
          params.onEvent({ type: 'turn.failed', message: msg });
          finish({
            threadId,
            finalResponse,
            usage,
            errorMessage: msg,
            suspendedForDecision,
          });
          return;
        }

        finish({
          threadId,
          finalResponse,
          usage,
          suspendedForDecision,
        });
      };

      try {
        child = spawn(params.executablePath, args, {
          cwd: params.config.workingDirectory,
          env,
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        });
      } catch (error) {
        const message = redactSecrets(error instanceof Error ? error.message : String(error));
        params.onEvent({ type: 'turn.failed', message });
        finish({
          threadId,
          finalResponse: '',
          usage: null,
          errorMessage: message,
        });
        return;
      }

      if (child.pid) {
        this.processRegistry.register({
          turnId,
          pid: child.pid,
          mode: params.config.mode,
          label: params.config.meta?.requirementId
            ? `req-#${params.config.meta.requirementId}`
            : 'router',
        });
      }

      child.stdin?.write(params.input.text);
      child.stdin?.end();

      if (child.stdout) {
        const lastReasoningByItemId = new Map<string, string>();
        const emittedRouterReasoningIds = new Set<string>();
        const emittedWorkerReasoningIds = new Set<string>();
        const rl = readline.createInterface({ input: child.stdout });
        rl.on('line', (line) => {
          const parsed = parseCodexJsonlLine(line, params.config.model);
          if (!parsed) return;
          if (parsed.reasoningItem) {
            const { itemId, text, isCompleted } = parsed.reasoningItem;
            if (params.config.mode === 'router') {
              if (text) {
                const prev = lastReasoningByItemId.get(itemId) ?? '';
                if (text !== prev) {
                  let delta = '';
                  if (!prev) {
                    delta = text;
                  } else if (text.startsWith(prev)) {
                    delta = text.slice(prev.length);
                  }
                  if (delta) {
                    const needsLeadingNewline =
                      emittedRouterReasoningIds.size > 0 && !emittedRouterReasoningIds.has(itemId);
                    emittedRouterReasoningIds.add(itemId);
                    lastReasoningByItemId.set(itemId, text);
                    params.onEvent({
                      type: 'thinking.delta',
                      text: needsLeadingNewline ? `\n${delta}` : delta,
                    });
                  } else {
                    lastReasoningByItemId.set(itemId, text);
                  }
                }
              }
            } else if (isCompleted && text && !emittedWorkerReasoningIds.has(itemId)) {
              emittedWorkerReasoningIds.add(itemId);
              params.onEvent({ type: 'thinking.delta', text });
            }
          } else {
            for (const ev of parsed.events) {
              if (ev.type === 'thread.started') {
                threadId = ev.threadId;
              }
              params.onEvent(ev);
            }
          }
          if (parsed.finalResponseText !== undefined) {
            finalResponse = parsed.finalResponseText;
          }
          if (parsed.usage !== undefined) {
            usage = parsed.usage;
          }
          if (parsed.errorMessage) {
            streamError = parsed.errorMessage;
          }
          if (parsed.suspendedForDecision) {
            suspendedForDecision = true;
          }
          if (parsed.turnCompleted && !settled && !aborted && !postTurnTimer) {
            sawTurnCompleted = true;
            postTurnTimer = setTimeout(() => {
              if (settled || aborted) return;
              forcingPostTurnCleanup = true;
              const pid = child?.pid;
              if (pid) {
                void killProcessTree(pid, { turnId, graceMs: 1000 }).finally(() => {
                  finish({
                    threadId,
                    finalResponse,
                    usage,
                    suspendedForDecision,
                  });
                });
              } else {
                finish({
                  threadId,
                  finalResponse,
                  usage,
                  suspendedForDecision,
                });
              }
            }, postTurnExitGraceMs);
            postTurnTimer.unref();
          }
        });
      }

      child.stderr?.on('data', (chunk) => {
        const text = redactSecrets(String(chunk)).trim();
        if (text) {
          stderrLines.push(text);
          if (stderrLines.length > 40) {
            stderrLines.shift();
          }
        }
      });

      child.once('error', (error) => {
        const message = redactSecrets(error.message);
        if (!aborted) {
          params.onEvent({ type: 'turn.failed', message });
        }
        finish({
          threadId,
          finalResponse,
          usage,
          aborted,
          errorMessage: aborted ? undefined : message,
          suspendedForDecision,
        });
      });

      child.once('exit', (code, signal) => {
        if (settled || aborted || postExitTimer) return;
        postExitTimer = setTimeout(() => {
          if (settled) return;
          forcingPostTurnCleanup = forcingPostTurnCleanup || sawTurnCompleted;
          const pid = child?.pid;
          if (pid) {
            void killProcessTree(pid, { turnId, graceMs: 500 }).finally(() => {
              resolveFromExitCode(code, signal);
            });
          } else {
            resolveFromExitCode(code, signal);
          }
        }, postExitCloseGraceMs);
        postExitTimer.unref();
      });

      child.once('close', (code, signal) => {
        resolveFromExitCode(code, signal);
      });
    });

    return {
      abort: async (_reason) => {
        aborted = true;
        if (child?.pid) {
          await killProcessTree(child.pid, { turnId, graceMs: 1500 });
        }
        await completion.catch(() => undefined);
      },
      completion,
    };
  }
}
