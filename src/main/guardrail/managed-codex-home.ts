import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ERROR_CODES } from '@shared/constants';
import { BeeclawError } from '@shared/result';

export type ManagedCodexHomeVariant = 'router' | 'worker' | 'probe' | 'auth-probe';

export interface PrepareManagedCodexHomeOptions {
  userDataDir: string;
  variant: ManagedCodexHomeVariant;
  enableHook: boolean;
  sourceCodexDir?: string;
  hookGuardScriptPath?: string;
  nodeExecPath?: string;
  electronAsNode?: boolean;
  platform?: NodeJS.Platform;
}

export interface ManagedCodexHomeResult {
  managedDir: string;
  hooksJsonPath: string | null;
  linkedEntries: string[];
}

export function resolveHookGuardScriptPath(options?: {
  appRoot?: string;
  resourcesPath?: string;
}): string {
  const candidates: string[] = [];
  if (options?.resourcesPath) {
    candidates.push(path.join(options.resourcesPath, 'hook-guard.cjs'));
  }
  const procResources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (procResources) {
    candidates.push(path.join(procResources, 'hook-guard.cjs'));
  }
  if (options?.appRoot) {
    candidates.push(path.join(options.appRoot, 'resources', 'hook-guard.cjs'));
  }
  candidates.push(path.resolve(process.cwd(), 'resources', 'hook-guard.cjs'));

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return candidates[candidates.length - 1];
}

function removeManagedLinkSafely(targetPath: string, platform: NodeJS.Platform): void {
  const stat = fs.lstatSync(targetPath);
  if (platform === 'win32' && stat.isDirectory()) {
    // Windows directory junctions must be removed with rmdirSync (removes junction point only, never target contents).
    fs.rmdirSync(targetPath);
    return;
  }
  if (stat.isSymbolicLink() || stat.isFile()) {
    fs.unlinkSync(targetPath);
  }
}

function isManagedLinkUpToDate(
  srcPath: string,
  destPath: string,
  platform: NodeJS.Platform,
): boolean {
  let destLstat: fs.Stats;
  try {
    destLstat = fs.lstatSync(destPath);
  } catch {
    return false;
  }

  try {
    if (destLstat.isSymbolicLink()) {
      const linkTarget = fs.readlinkSync(destPath);
      const resolvedLink = path.resolve(path.dirname(destPath), linkTarget);
      return path.resolve(srcPath) === resolvedLink && fs.existsSync(srcPath);
    }
    if (platform === 'win32' && destLstat.isFile()) {
      const srcStat = fs.statSync(srcPath);
      return (
        srcStat.isFile() &&
        ((srcStat.ino > 0 && srcStat.ino === destLstat.ino && srcStat.dev === destLstat.dev) ||
          (srcStat.size === destLstat.size && srcStat.mtimeMs === destLstat.mtimeMs))
      );
    }
  } catch {
    return false;
  }
  return false;
}

function linkSourceEntry(
  srcPath: string,
  destPath: string,
  platform: NodeJS.Platform,
): void {
  try {
    if (platform === 'win32') {
      const stat = fs.statSync(srcPath);
      if (stat.isDirectory()) {
        fs.symlinkSync(srcPath, destPath, 'junction');
      } else {
        try {
          fs.linkSync(srcPath, destPath);
        } catch (linkErr) {
          const code = (linkErr as NodeJS.ErrnoException).code;
          if (code === 'EXDEV') {
            // Cross-drive fallback via OS file symlink (never copy credentials per Red Line #2)
            fs.symlinkSync(srcPath, destPath, 'file');
          } else {
            throw linkErr;
          }
        }
      }
      return;
    }

    fs.symlinkSync(srcPath, destPath);
  } catch (error) {
    throw new BeeclawError(
      ERROR_CODES.ERR_CODEX_HOME_UNAVAILABLE,
      `Failed to link ~/.codex entry (${path.basename(srcPath)} -> ${destPath}): ${
        error instanceof Error ? error.message : String(error)
      }`,
      { srcPath, destPath },
    );
  }
}

function reconcileManagedLinks(
  managedDir: string,
  sourceCodexDir: string,
  sourceEntries: fs.Dirent[],
  platform: NodeJS.Platform,
): string[] {
  const expectedNames = new Set(
    sourceEntries.filter((entry) => entry.name !== 'hooks.json').map((entry) => entry.name),
  );

  // 1. Remove only stale entries no longer present in sourceCodexDir (never unlink healthy live links!)
  const existingEntries = fs.readdirSync(managedDir, { withFileTypes: true });
  for (const entry of existingEntries) {
    if (entry.name === 'hooks.json' || entry.name.startsWith('.hooks.json.')) continue;
    if (expectedNames.has(entry.name)) continue;
    const targetPath = path.join(managedDir, entry.name);
    try {
      removeManagedLinkSafely(targetPath, platform);
    } catch (error) {
      throw new BeeclawError(
        ERROR_CODES.ERR_CODEX_HOME_UNAVAILABLE,
        `Failed to prune stale managed codex-home entry ${entry.name}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }

  // 2. Reconcile expected links idempotently so concurrent workers never experience vanished symlinks
  const linkedEntries: string[] = [];
  for (const entry of sourceEntries) {
    if (entry.name === 'hooks.json') continue;
    const srcPath = path.join(sourceCodexDir, entry.name);
    const destPath = path.join(managedDir, entry.name);
    if (isManagedLinkUpToDate(srcPath, destPath, platform)) {
      linkedEntries.push(entry.name);
      continue;
    }
    try {
      fs.lstatSync(destPath);
      removeManagedLinkSafely(destPath, platform);
    } catch {
      // Destination does not exist yet
    }
    linkSourceEntry(srcPath, destPath, platform);
    linkedEntries.push(entry.name);
  }

  return linkedEntries;
}

function writeFileAtomicallyIfChanged(filePath: string, nextContent: string): void {
  try {
    if (fs.existsSync(filePath) && fs.readFileSync(filePath, 'utf8') === nextContent) {
      return;
    }
  } catch {
    // Proceed to overwrite
  }
  const tmpPath = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.${process.pid}-${Date.now()}.tmp`,
  );
  fs.writeFileSync(tmpPath, nextContent, 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function buildHookCommand(options: {
  scriptPath: string;
  execPath: string;
  electronAsNode: boolean;
  platform: NodeJS.Platform;
}): string {
  const quotedExec = `"${options.execPath}"`;
  const quotedScript = `"${options.scriptPath}"`;
  if (!options.electronAsNode) {
    return `${quotedExec} ${quotedScript}`;
  }
  if (options.platform === 'win32') {
    return `cmd /c set ELECTRON_RUN_AS_NODE=1&& ${quotedExec} ${quotedScript}`;
  }
  return `ELECTRON_RUN_AS_NODE=1 ${quotedExec} ${quotedScript}`;
}

/**
 * Prepares `<userDataDir>/codex-home-{router|worker}` using OS symlinks/junctions only.
 * Never reads, parses, or copies `~/.codex/config.toml` or `~/.codex/auth.json` (D52 / D72).
 */
export function prepareManagedCodexHome(
  options: PrepareManagedCodexHomeOptions,
): ManagedCodexHomeResult {
  const platform = options.platform ?? process.platform;
  const sourceCodexDir = options.sourceCodexDir ?? path.join(os.homedir(), '.codex');
  const managedDir = path.join(options.userDataDir, `codex-home-${options.variant}`);

  let sourceExists = false;
  try {
    sourceExists = fs.statSync(sourceCodexDir).isDirectory();
  } catch {
    sourceExists = false;
  }

  if (!sourceExists) {
    throw new BeeclawError(
      ERROR_CODES.ERR_CODEX_HOME_UNAVAILABLE,
      `Codex configuration directory not found or inaccessible: ${sourceCodexDir}`,
      { sourceCodexDir },
    );
  }

  try {
    fs.mkdirSync(managedDir, { recursive: true });
  } catch (error) {
    throw new BeeclawError(
      ERROR_CODES.ERR_CODEX_HOME_UNAVAILABLE,
      `Failed to create managed CODEX_HOME directory: ${
        error instanceof Error ? error.message : String(error)
      }`,
      { managedDir },
    );
  }

  let sourceEntries: fs.Dirent[];
  try {
    sourceEntries = fs.readdirSync(sourceCodexDir, { withFileTypes: true });
  } catch (error) {
    throw new BeeclawError(
      ERROR_CODES.ERR_CODEX_HOME_UNAVAILABLE,
      `Failed to list entries in ${sourceCodexDir}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  const linkedEntries = reconcileManagedLinks(managedDir, sourceCodexDir, sourceEntries, platform);

  const hooksJsonPath = path.join(managedDir, 'hooks.json');
  if (options.enableHook) {
    const scriptPath = options.hookGuardScriptPath ?? resolveHookGuardScriptPath();
    if (!fs.existsSync(scriptPath)) {
      throw new BeeclawError(
        ERROR_CODES.ERR_CODEX_HOME_UNAVAILABLE,
        `Guardrail hook helper script not found at ${scriptPath}`,
      );
    }

    const execPath = options.nodeExecPath ?? process.execPath;
    const electronAsNode =
      options.electronAsNode ??
      (!options.nodeExecPath && Boolean(process.versions.electron));
    const command = buildHookCommand({
      scriptPath,
      execPath,
      electronAsNode,
      platform,
    });

    const hooksConfig = {
      hooks: {
        PreToolUse: [
          {
            matcher: '.*',
            hooks: [
              {
                type: 'command',
                command,
                timeout: 1800,
              },
            ],
          },
        ],
      },
    };
    writeFileAtomicallyIfChanged(hooksJsonPath, `${JSON.stringify(hooksConfig, null, 2)}\n`);
    return {
      managedDir,
      hooksJsonPath,
      linkedEntries,
    };
  }

  if (fs.existsSync(hooksJsonPath)) {
    fs.unlinkSync(hooksJsonPath);
  }
  return {
    managedDir,
    hooksJsonPath: null,
    linkedEntries,
  };
}
