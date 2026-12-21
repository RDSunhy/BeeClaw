import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const SHELL_PATH_MARKER = '__BEECLAW_PATH__';
export const DEFAULT_SHELL_PROBE_TIMEOUT_MS = 3000;

export interface ShellPathFsDeps {
  isDirectory?: (dirPath: string) => boolean;
  readFileUtf8?: (filePath: string) => string;
  readdirNames?: (dirPath: string) => string[];
}

export type ExecFileLike = (
  file: string,
  args: string[],
  options: {
    env: NodeJS.ProcessEnv;
    timeout: number;
    killSignal: NodeJS.Signals;
    maxBuffer: number;
    windowsHide?: boolean;
  },
  callback: (err: Error | null, stdout: string, stderr: string) => void,
) => unknown;

export interface CachedShellPathInfo {
  probed: boolean;
  shellUsed: string | null;
  shellPath: string | null;
}

export interface EffectivePathResolution {
  platform: NodeJS.Platform;
  delimiter: string;
  shellUsed: string | null;
  shellProbed: boolean;
  shellPathFound: boolean;
  extraPathConfigured: boolean;
  extraEntriesApplied: string[];
  extraEntriesMissing: string[];
  entries: string[];
  effectivePath: string;
}

let cachedInfo: CachedShellPathInfo = {
  probed: false,
  shellUsed: null,
  shellPath: null,
};

let inflightInitPromise: Promise<CachedShellPathInfo> | null = null;

function defaultIsDirectory(dirPath: string): boolean {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function defaultReadFileUtf8(filePath: string): string {
  return fs.readFileSync(filePath, 'utf8');
}

function defaultReaddirNames(dirPath: string): string[] {
  return fs.readdirSync(dirPath);
}

function stripSensitiveKeys(baseEnv: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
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

export function getPathDelimiter(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? ';' : ':';
}

export function getEnvKeyCaseInsensitive(env: NodeJS.ProcessEnv, name: string): string | undefined {
  if (name in env) return name;
  const target = name.toLowerCase();
  return Object.keys(env).find((key) => key.toLowerCase() === target);
}

function getEnvValueCaseInsensitive(
  env: NodeJS.ProcessEnv,
  name: string,
  platform: NodeJS.Platform,
): string | undefined {
  if (platform !== 'win32') {
    return env[name];
  }
  const key = getEnvKeyCaseInsensitive(env, name);
  return key ? env[key] : undefined;
}

/**
 * Returns the canonical PATH env key to reuse (`Path` / `PATH`).
 * On Windows, reuses the existing key casing when present so we never emit duplicate PATH + Path entries.
 */
export function getPathEnvKey(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === 'win32') {
    return getEnvKeyCaseInsensitive(env, 'Path') ?? 'Path';
  }
  return 'PATH';
}

export function readEnvPathValue(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string {
  const key = getPathEnvKey(env, platform);
  const direct = env[key];
  if (typeof direct === 'string') return direct;
  if (platform === 'win32') {
    const anyKey = Object.keys(env).find((k) => k.toLowerCase() === 'path');
    return anyKey && typeof env[anyKey] === 'string' ? env[anyKey] : '';
  }
  return '';
}

/**
 * Writes the merged PATH back into `env` while collapsing any duplicate case variants on Windows.
 */
export function writeEnvPathValue(
  env: NodeJS.ProcessEnv,
  pathValue: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const targetKey = getPathEnvKey(env, platform);
  if (platform === 'win32') {
    for (const key of Object.keys(env)) {
      if (key.toLowerCase() === 'path' && key !== targetKey) {
        delete env[key];
      }
    }
  }
  env[targetKey] = pathValue;
  return targetKey;
}

/**
 * Extracts the PATH payload enclosed between `__BEECLAW_PATH__` markers,
 * ignoring any banners, MOTD, or shell startup noise printed around it.
 */
export function extractMarkedShellPath(stdout: string): string | null {
  const start = stdout.indexOf(SHELL_PATH_MARKER);
  if (start === -1) return null;
  const contentStart = start + SHELL_PATH_MARKER.length;
  const end = stdout.indexOf(SHELL_PATH_MARKER, contentStart);
  if (end === -1) return null;
  const extracted = stdout.slice(contentStart, end).trim();
  return extracted.length > 0 ? extracted : null;
}

function normalizePathKey(entry: string, platform: NodeJS.Platform): string {
  if (platform === 'win32') {
    const trimmed = entry.trim();
    if (/^[a-zA-Z]:[\\/]?$/.test(trimmed)) {
      return `${trimmed[0].toLowerCase()}:\\`;
    }
    return trimmed.replace(/[\\/]+$/, '').toLowerCase();
  }
  const trimmed = entry.trim();
  if (trimmed === '/') return '/';
  return trimmed.replace(/\/+$/, '');
}

function expandHomePrefix(entry: string, homeDir: string, platform: NodeJS.Platform): string {
  const joiner = platform === 'win32' ? path.win32.join : path.posix.join;
  if (entry === '~') return homeDir;
  if (entry.startsWith('~/') || (platform === 'win32' && entry.startsWith('~\\'))) {
    return joiner(homeDir, entry.slice(2));
  }
  return entry;
}

export function splitPathList(rawPath: string | null | undefined, platform: NodeJS.Platform): string[] {
  if (!rawPath) return [];
  const delimiter = getPathDelimiter(platform);
  return rawPath
    .split(delimiter)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

export function mergePathEntries(
  groups: ReadonlyArray<ReadonlyArray<string>>,
  options?: { platform?: NodeJS.Platform },
): string[] {
  const platform = options?.platform ?? process.platform;
  const seen = new Set<string>();
  const result: string[] = [];
  for (const group of groups) {
    for (const rawEntry of group) {
      const entry = rawEntry.trim();
      if (!entry) continue;
      const key = normalizePathKey(entry, platform);
      if (seen.has(key)) continue;
      seen.add(key);
      result.push(entry);
    }
  }
  return result;
}

/**
 * Parses user-configured `extraPath` supporting both newlines and the platform delimiter
 * (`:` on POSIX, `;` on Windows — never splitting `C:\...` drive colons on Windows).
 */
export function parseExtraPathEntries(
  extraPath: string | undefined,
  options?: {
    platform?: NodeJS.Platform;
    homeDir?: string;
    deps?: ShellPathFsDeps;
  },
): { valid: string[]; missing: string[] } {
  const raw = extraPath?.trim() ?? '';
  if (!raw) {
    return { valid: [], missing: [] };
  }
  const platform = options?.platform ?? process.platform;
  const homeDir = options?.homeDir ?? os.homedir();
  const isDirectory = options?.deps?.isDirectory ?? defaultIsDirectory;
  const delimiter = getPathDelimiter(platform);

  const candidates: string[] = [];
  for (const line of raw.split(/\r?\n/)) {
    for (const piece of line.split(delimiter)) {
      const trimmed = piece.trim();
      if (!trimmed) continue;
      candidates.push(expandHomePrefix(trimmed, homeDir, platform));
    }
  }

  const deduped = mergePathEntries([candidates], { platform });
  const valid: string[] = [];
  const missing: string[] = [];
  for (const dir of deduped) {
    if (isDirectory(dir)) {
      valid.push(dir);
    } else {
      missing.push(dir);
    }
  }
  return { valid, missing };
}

function parseSemverTuple(versionName: string): [number, number, number] | null {
  const cleaned = versionName.trim().replace(/^v/i, '');
  const match = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(cleaned);
  if (!match) return null;
  return [Number(match[1]), Number(match[2] ?? 0), Number(match[3] ?? 0)];
}

function compareSemverDesc(a: string, b: string): number {
  const ta = parseSemverTuple(a);
  const tb = parseSemverTuple(b);
  if (ta && tb) {
    if (tb[0] !== ta[0]) return tb[0] - ta[0];
    if (tb[1] !== ta[1]) return tb[1] - ta[1];
    if (tb[2] !== ta[2]) return tb[2] - ta[2];
  } else if (ta) {
    return -1;
  } else if (tb) {
    return 1;
  }
  return b.localeCompare(a);
}

/**
 * Resolves `~/.nvm/versions/node/<version>/bin` on POSIX preferring `~/.nvm/alias/default`,
 * falling back to the highest installed semver directory.
 */
export function detectNvmNodeBinDir(homeDir: string, deps?: ShellPathFsDeps): string | null {
  const isDirectory = deps?.isDirectory ?? defaultIsDirectory;
  const readFileUtf8 = deps?.readFileUtf8 ?? defaultReadFileUtf8;
  const readdirNames = deps?.readdirNames ?? defaultReaddirNames;

  const nvmDir = path.posix.join(homeDir, '.nvm');
  const versionsDir = path.posix.join(nvmDir, 'versions', 'node');
  if (!isDirectory(versionsDir)) {
    return null;
  }

  let installed: string[];
  try {
    installed = readdirNames(versionsDir)
      .filter((name) => !name.startsWith('.') && isDirectory(path.posix.join(versionsDir, name, 'bin')))
      .sort(compareSemverDesc);
  } catch {
    return null;
  }

  if (installed.length === 0) {
    return null;
  }

  const pickBySpec = (specRaw: string): string | null => {
    let spec = specRaw.trim();
    if (!spec || spec === 'system') return null;

    // Resolve up to 3 alias hops (e.g. default -> lts/* -> v22.14.1)
    for (let hop = 0; hop < 3; hop += 1) {
      const normalized = spec.startsWith('v') ? spec : `v${spec}`;
      if (installed.includes(normalized)) {
        return path.posix.join(versionsDir, normalized, 'bin');
      }
      if (installed.includes(spec)) {
        return path.posix.join(versionsDir, spec, 'bin');
      }
      const prefix = spec.startsWith('v') ? `${spec}.` : `v${spec}.`;
      const prefixMatches = installed.filter((v) => v.startsWith(prefix));
      if (prefixMatches.length > 0) {
        return path.posix.join(versionsDir, prefixMatches[0], 'bin');
      }
      const aliasFile = path.posix.join(nvmDir, 'alias', spec);
      try {
        const nextSpec = readFileUtf8(aliasFile).trim();
        if (!nextSpec || nextSpec === spec) break;
        spec = nextSpec;
      } catch {
        break;
      }
    }
    return null;
  };

  try {
    const defaultSpec = readFileUtf8(path.posix.join(nvmDir, 'alias', 'default'));
    const fromDefault = pickBySpec(defaultSpec);
    if (fromDefault) return fromDefault;
  } catch {
    // No default alias configured; fall back to highest installed version.
  }

  return path.posix.join(versionsDir, installed[0], 'bin');
}

export function collectPlatformFallbackDirs(options: {
  platform?: NodeJS.Platform;
  homeDir?: string;
  baseEnv?: NodeJS.ProcessEnv;
  existingEntries?: readonly string[];
  deps?: ShellPathFsDeps;
}): string[] {
  const platform = options.platform ?? process.platform;
  const homeDir = options.homeDir ?? os.homedir();
  const baseEnv = options.baseEnv ?? process.env;
  const existingEntries = options.existingEntries ?? [];
  const isDirectory = options.deps?.isDirectory ?? defaultIsDirectory;

  const candidates: string[] = [];

  if (platform === 'win32') {
    const appData = getEnvValueCaseInsensitive(baseEnv, 'APPDATA', platform);
    const localAppData = getEnvValueCaseInsensitive(baseEnv, 'LOCALAPPDATA', platform);
    const nvmSymlink = getEnvValueCaseInsensitive(baseEnv, 'NVM_SYMLINK', platform);
    const userProfile = getEnvValueCaseInsensitive(baseEnv, 'USERPROFILE', platform) || homeDir;

    if (appData) candidates.push(path.win32.join(appData, 'npm'));
    if (nvmSymlink) candidates.push(nvmSymlink);
    if (localAppData) {
      candidates.push(path.win32.join(localAppData, 'Volta', 'bin'));
      candidates.push(path.win32.join(localAppData, 'fnm_multishells'));
    }
    if (appData) candidates.push(path.win32.join(appData, 'fnm'));
    if (userProfile) {
      candidates.push(path.win32.join(userProfile, 'scoop', 'shims'));
      candidates.push(path.win32.join(userProfile, '.cargo', 'bin'));
    }
    if (localAppData) {
      candidates.push(path.win32.join(localAppData, 'Programs', 'Git', 'cmd'));
    }
  } else {
    candidates.push(
      '/opt/homebrew/bin',
      '/opt/homebrew/sbin',
      '/usr/local/bin',
      path.posix.join(homeDir, '.local', 'bin'),
      path.posix.join(homeDir, '.cargo', 'bin'),
      path.posix.join(homeDir, '.volta', 'bin'),
      path.posix.join(homeDir, '.fnm', 'current', 'bin'),
    );

    const hasNvmNodeInPath = existingEntries.some((entry) =>
      entry.includes('/.nvm/versions/node/'),
    );
    if (!hasNvmNodeInPath) {
      const nvmBin = detectNvmNodeBinDir(homeDir, options.deps);
      if (nvmBin) {
        candidates.push(nvmBin);
      }
    }
  }

  return candidates.filter((dir) => dir.trim().length > 0 && isDirectory(dir));
}

export async function probeLoginShellPath(options?: {
  platform?: NodeJS.Platform;
  baseEnv?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  execFileImpl?: ExecFileLike;
}): Promise<{ shellUsed: string | null; shellPath: string | null }> {
  const platform = options?.platform ?? process.platform;
  if (platform === 'win32') {
    return { shellUsed: null, shellPath: null };
  }

  const baseEnv = options?.baseEnv ?? process.env;
  const shellBin = baseEnv.SHELL?.trim() || '/bin/zsh';
  const timeoutMs = options?.timeoutMs ?? DEFAULT_SHELL_PROBE_TIMEOUT_MS;
  const execImpl: ExecFileLike = options?.execFileImpl ?? (execFile as unknown as ExecFileLike);
  const command = `printf "${SHELL_PATH_MARKER}%s${SHELL_PATH_MARKER}" "$PATH"`;
  const env = stripSensitiveKeys(baseEnv);

  return new Promise((resolve) => {
    let settled = false;
    const finish = (shellPath: string | null) => {
      if (settled) return;
      settled = true;
      resolve({ shellUsed: shellBin, shellPath });
    };

    try {
      execImpl(
        shellBin,
        ['-ilc', command],
        {
          env,
          timeout: timeoutMs,
          killSignal: 'SIGKILL',
          maxBuffer: 1024 * 1024,
        },
        (err, stdout) => {
          if (err) {
            // Even if rc emitted noise or exited non-zero after printing, only accept marker if no hard error.
            finish(null);
            return;
          }
          finish(extractMarkedShellPath(String(stdout ?? '')));
        },
      );
    } catch {
      finish(null);
    }
  });
}

/**
 * Probes the user's login shell PATH once per app lifecycle, caches the result,
 * and updates `process.env.PATH` (or `Path` on Windows) with platform fallback directories.
 */
export async function initLoginShellPath(options?: {
  platform?: NodeJS.Platform;
  homeDir?: string;
  baseEnv?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  execFileImpl?: ExecFileLike;
  deps?: ShellPathFsDeps;
  force?: boolean;
}): Promise<CachedShellPathInfo> {
  if (!options?.force && cachedInfo.probed) {
    return cachedInfo;
  }
  if (!options?.force && inflightInitPromise) {
    return inflightInitPromise;
  }

  const run = async (): Promise<CachedShellPathInfo> => {
    const platform = options?.platform ?? process.platform;
    const targetEnv = options?.baseEnv ?? process.env;
    const probed = await probeLoginShellPath({
      platform,
      baseEnv: targetEnv,
      timeoutMs: options?.timeoutMs,
      execFileImpl: options?.execFileImpl,
    });
    const nextCache: CachedShellPathInfo = {
      probed: true,
      shellUsed: probed.shellUsed,
      shellPath: probed.shellPath,
    };
    cachedInfo = nextCache;

    const resolved = resolveEffectivePath({
      baseEnv: targetEnv,
      platform,
      homeDir: options?.homeDir,
      cachedShellPath: probed.shellPath,
      deps: options?.deps,
    });
    writeEnvPathValue(targetEnv, resolved.effectivePath, platform);

    return nextCache;
  };

  inflightInitPromise = run().finally(() => {
    inflightInitPromise = null;
  });
  return inflightInitPromise;
}

export function resolveEffectivePath(options?: {
  baseEnv?: NodeJS.ProcessEnv;
  extraPath?: string;
  platform?: NodeJS.Platform;
  homeDir?: string;
  cachedShellPath?: string | null;
  deps?: ShellPathFsDeps;
}): EffectivePathResolution {
  const platform = options?.platform ?? process.platform;
  const homeDir = options?.homeDir ?? os.homedir();
  const baseEnv = options?.baseEnv ?? process.env;
  const delimiter = getPathDelimiter(platform);
  const shellPathValue =
    options?.cachedShellPath !== undefined ? options.cachedShellPath : cachedInfo.shellPath;

  const extraParsed = parseExtraPathEntries(options?.extraPath, {
    platform,
    homeDir,
    deps: options?.deps,
  });
  const shellEntries = splitPathList(shellPathValue, platform);
  const envEntries = splitPathList(readEnvPathValue(baseEnv, platform), platform);
  const primaryEntries = mergePathEntries([extraParsed.valid, shellEntries, envEntries], {
    platform,
  });
  const fallbackDirs = collectPlatformFallbackDirs({
    platform,
    homeDir,
    baseEnv,
    existingEntries: primaryEntries,
    deps: options?.deps,
  });
  const entries = mergePathEntries([primaryEntries, fallbackDirs], { platform });

  return {
    platform,
    delimiter,
    shellUsed: platform === 'win32' ? null : cachedInfo.shellUsed,
    shellProbed: platform === 'win32' ? true : cachedInfo.probed,
    shellPathFound: Boolean(shellPathValue),
    extraPathConfigured: Boolean(options?.extraPath?.trim()),
    extraEntriesApplied: extraParsed.valid,
    extraEntriesMissing: extraParsed.missing,
    entries,
    effectivePath: entries.join(delimiter),
  };
}

export function getCachedShellPathInfo(): CachedShellPathInfo {
  return { ...cachedInfo };
}

export function setCachedShellPathForTest(info: CachedShellPathInfo): void {
  cachedInfo = { ...info };
}

export function resetShellPathCacheForTest(): void {
  cachedInfo = {
    probed: false,
    shellUsed: null,
    shellPath: null,
  };
  inflightInitPromise = null;
}
