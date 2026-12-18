import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ERROR_CODES, SANDBOX_WRITABLE_PRESETS } from '@shared/constants';
import type { AccessMode } from '@shared/domain';
import { BeeclawError } from '@shared/result';

const FORBIDDEN_SYSTEM_REL_DIRS = [
  '.ssh',
  '.aws',
  '.gnupg',
  '.kube',
  '.codex',
  '.config',
  '.beeclaw',
  'Library/Keychains',
  'AppData/Local/Microsoft/Credentials',
  'AppData/Local/Microsoft/Vault',
  'AppData/Roaming/Microsoft/Protect',
];

const FORBIDDEN_SYSTEM_ABS_PREFIXES = [
  '/System',
  '/etc',
  '/private/etc',
  '/usr',
  '/bin',
  '/sbin',
  '/var/root',
  '/var/db',
  '/var/log',
  '/var/spool',
  '/private/var/root',
  '/private/var/db',
  '/private/var/log',
  '/private/var/spool',
  '/Library/Keychains',
];

const FORBIDDEN_WINDOWS_PREFIXES = [
  'c:/windows',
  'c:/program files',
  'c:/program files (x86)',
  'c:/programdata',
];

const FORBIDDEN_EXACT_DIRS = new Set(['/var', '/private/var', '/Library']);

function normalizeComparePath(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function isWindowsSystemPath(rawCandidate: string, resolvedCandidate: string): boolean {
  const candidates = [normalizeComparePath(rawCandidate), normalizeComparePath(resolvedCandidate)];
  const envPrefixes = [
    process.env.SystemRoot,
    process.env.ProgramFiles,
    process.env['ProgramFiles(x86)'],
    process.env.ProgramData,
  ]
    .filter((v): v is string => Boolean(v && v.trim()))
    .map(normalizeComparePath);
  const allPrefixes = Array.from(new Set([...FORBIDDEN_WINDOWS_PREFIXES, ...envPrefixes]));

  for (const cand of candidates) {
    for (const prefix of allPrefixes) {
      if (cand === prefix || cand.startsWith(`${prefix}/`)) {
        return true;
      }
    }
  }
  return false;
}

function isPathInsideOrEqual(targetPath: string, baseDir: string): boolean {
  const resolvedTarget = path.resolve(targetPath);
  const resolvedBase = path.resolve(baseDir);
  const rel = path.relative(resolvedBase, resolvedTarget);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function expandHomeAndPresetPaths(rawEntry: string): string[] {
  const trimmed = rawEntry.trim();
  if (!trimmed) return [];
  const preset = SANDBOX_WRITABLE_PRESETS.find((p) => p.id === trimmed);
  if (preset) {
    const home = os.homedir();
    return preset.relativePaths.map((rel) => path.resolve(home, rel));
  }
  if (trimmed === '~') {
    return [os.homedir()];
  }
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return [path.resolve(os.homedir(), trimmed.slice(2))];
  }
  return [path.resolve(trimmed)];
}

export function validateWritableRootPath(
  rawPath: string,
  options: {
    accessMode: AccessMode;
    repoRootPath?: string | null;
    worktreePath?: string | null;
    userDataDir?: string | null;
    allowedScratchDir?: string | null;
  },
): string[] {
  const expandedList = expandHomeAndPresetPaths(rawPath);
  const homeDir = path.resolve(os.homedir());
  const rootDir = path.parse(homeDir).root;

  for (const candidate of expandedList) {
    if (options.accessMode === 'read-only') {
      const repoPaths = [options.repoRootPath, options.worktreePath].filter(
        (p): p is string => Boolean(p && p.trim()),
      );
      for (const repoPath of repoPaths) {
        if (isPathInsideOrEqual(candidate, repoPath) || isPathInsideOrEqual(repoPath, candidate)) {
          throw new BeeclawError(
            ERROR_CODES.ERR_VALIDATION_FAILED,
            `只读角色严禁申请代码仓库或其父目录的可写权限: ${candidate}`,
          );
        }
      }
    }

    if (options.userDataDir && options.userDataDir.trim()) {
      const allowedScratch = options.allowedScratchDir?.trim();
      const insideOwnScratch = Boolean(
        allowedScratch && isPathInsideOrEqual(candidate, allowedScratch),
      );
      if (
        !insideOwnScratch &&
        (isPathInsideOrEqual(candidate, options.userDataDir) ||
          isPathInsideOrEqual(options.userDataDir, candidate))
      ) {
        throw new BeeclawError(
          ERROR_CODES.ERR_VALIDATION_FAILED,
          `禁止申请或挂载 BeeClaw 应用内部数据目录: ${candidate}`,
        );
      }
    }

    if (candidate === rootDir || candidate === homeDir || FORBIDDEN_EXACT_DIRS.has(candidate)) {
      throw new BeeclawError(
        ERROR_CODES.ERR_VALIDATION_FAILED,
        `禁止将根目录或用户主目录设为可写根目录: ${candidate}`,
      );
    }

    if (isWindowsSystemPath(rawPath, candidate)) {
      throw new BeeclawError(
        ERROR_CODES.ERR_VALIDATION_FAILED,
        `禁止将系统关键目录设为可写根目录: ${candidate}`,
      );
    }

    for (const sysPrefix of FORBIDDEN_SYSTEM_ABS_PREFIXES) {
      if (isPathInsideOrEqual(candidate, sysPrefix)) {
        throw new BeeclawError(
          ERROR_CODES.ERR_VALIDATION_FAILED,
          `禁止将系统关键目录设为可写根目录: ${candidate}`,
        );
      }
    }

    for (const forbiddenRel of FORBIDDEN_SYSTEM_REL_DIRS) {
      const forbiddenAbs = path.resolve(homeDir, forbiddenRel);
      if (isPathInsideOrEqual(candidate, forbiddenAbs) || isPathInsideOrEqual(forbiddenAbs, candidate)) {
        throw new BeeclawError(
          ERROR_CODES.ERR_VALIDATION_FAILED,
          `禁止将敏感凭据/托管配置目录设为可写根目录: ${candidate}`,
        );
      }
    }
  }

  return expandedList;
}

export function resolveApprovedWritableRoots(input: {
  accessMode: AccessMode;
  projectRoots: string[];
  stageGrantedRoots: string[];
  scratchRootDir: string;
  worktreePath?: string | null;
  worktreeGitDirs?: string[];
  repoRootPath?: string | null;
  userDataDir?: string | null;
}): string[] {
  const result: string[] = [];
  const seen = new Set<string>();
  const pushUnique = (dirPath: string) => {
    const resolved = path.resolve(dirPath);
    if (!seen.has(resolved)) {
      seen.add(resolved);
      result.push(resolved);
    }
  };

  if (input.accessMode === 'write' && input.worktreePath) {
    pushUnique(input.worktreePath);
    for (const gitDir of input.worktreeGitDirs ?? []) {
      pushUnique(gitDir);
    }
  }
  pushUnique(input.scratchRootDir);

  for (const raw of [...input.projectRoots, ...input.stageGrantedRoots]) {
    try {
      const expanded = validateWritableRootPath(raw, {
        accessMode: input.accessMode,
        repoRootPath: input.repoRootPath,
        worktreePath: input.worktreePath,
        userDataDir: input.userDataDir,
        allowedScratchDir: input.scratchRootDir,
      });
      for (const item of expanded) {
        pushUnique(item);
      }
    } catch {
      // Skip paths disallowed for the current role accessMode (e.g. read-only never gets repo writes).
    }
  }

  return result;
}

export function prepareStageScratchDir(
  userDataDir: string,
  requirementId: number,
  stageId: string,
): { rootDir: string; tmpDir: string; inputsDir: string } {
  const rootDir = path.join(userDataDir, 'stage-scratch', `req-${requirementId}`, stageId);
  const tmpDir = path.join(rootDir, 'tmp');
  const inputsDir = path.join(rootDir, 'inputs');
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.mkdirSync(inputsDir, { recursive: true });
  return { rootDir, tmpDir, inputsDir };
}

export function cleanupRequirementScratchDir(userDataDir: string, requirementId: number): void {
  const reqScratchDir = path.join(userDataDir, 'stage-scratch', `req-${requirementId}`);
  try {
    if (fs.existsSync(reqScratchDir)) {
      fs.rmSync(reqScratchDir, { recursive: true, force: true });
    }
  } catch {
    // Non-fatal cleanup
  }
}

export function cleanupExpiredScratchDirs(
  userDataDir: string,
  maxAgeDays = 7,
  nowMs = Date.now(),
): number {
  const baseDir = path.join(userDataDir, 'stage-scratch');
  if (!fs.existsSync(baseDir)) return 0;
  const cutoffMs = nowMs - Math.max(1, maxAgeDays) * 86_400_000;
  let removed = 0;
  try {
    for (const entry of fs.readdirSync(baseDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const fullPath = path.join(baseDir, entry.name);
      try {
        const stat = fs.statSync(fullPath);
        if (stat.mtimeMs < cutoffMs) {
          fs.rmSync(fullPath, { recursive: true, force: true });
          removed += 1;
        }
      } catch {
        // Ignore racing removal
      }
    }
  } catch {
    // Ignore unreadable base dir
  }
  return removed;
}
