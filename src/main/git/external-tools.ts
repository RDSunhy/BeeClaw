import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { AppSettings } from '@shared/backup';
import { ERROR_CODES } from '@shared/constants';
import { BeeclawError } from '@shared/result';
import type { DialogPort } from '@main/ipc/register-all';

export type ExternalOpenKind = 'finder' | 'editor' | 'terminal';

export interface ExternalLaunchSpec {
  command: string;
  args: string[];
  useShell?: boolean;
}

function splitCommandArgs(cmdLine: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < cmdLine.length; i += 1) {
    const ch = cmdLine[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
    } else {
      current += ch;
    }
  }
  if (current) tokens.push(current);
  return tokens;
}

function winExecutableExists(exeName: string): boolean {
  const localAppData = process.env.LOCALAPPDATA;
  if (localAppData) {
    const windowsAppsCandidate = path.join(localAppData, 'Microsoft', 'WindowsApps', exeName);
    if (fs.existsSync(windowsAppsCandidate)) {
      return true;
    }
  }
  const pathEnv = process.env.PATH ?? '';
  for (const dir of pathEnv.split(';')) {
    if (!dir.trim()) continue;
    if (fs.existsSync(path.join(dir.trim(), exeName))) {
      return true;
    }
  }
  return false;
}

function resolveWindowsEditorSpec(binName: string, targetPath: string): ExternalLaunchSpec {
  const pathEnv = process.env.PATH ?? '';
  for (const dir of pathEnv.split(';')) {
    const trimmedDir = dir.trim();
    if (!trimmedDir) continue;
    const exeCandidate = path.join(trimmedDir, `${binName}.exe`);
    if (fs.existsSync(exeCandidate)) {
      return { command: exeCandidate, args: [targetPath] };
    }
    const cmdCandidate = path.join(trimmedDir, `${binName}.cmd`);
    if (fs.existsSync(cmdCandidate)) {
      return {
        command: 'cmd.exe',
        args: ['/d', '/s', '/c', `"${cmdCandidate}" "${targetPath.replace(/"/g, '')}"`],
      };
    }
  }
  return {
    command: 'cmd.exe',
    args: ['/d', '/s', '/c', `${binName} "${targetPath.replace(/"/g, '')}"`],
  };
}

/** D70: Resolves platform-specific command & args to open a worktree in Finder/Terminal/Editor. */
export function buildExternalLaunchSpec(options: {
  kind: Exclude<ExternalOpenKind, 'finder'>;
  targetDir: string;
  defaultEditor: AppSettings['defaultEditor'];
  customEditorCommand?: string;
  platform?: NodeJS.Platform;
  hasWindowsTerminal?: boolean;
}): ExternalLaunchSpec {
  const platform = options.platform ?? process.platform;

  if (options.kind === 'terminal') {
    if (platform === 'darwin') {
      return {
        command: 'open',
        args: ['-a', 'Terminal', options.targetDir],
      };
    }
    if (platform === 'win32') {
      const hasWt = options.hasWindowsTerminal ?? winExecutableExists('wt.exe');
      if (hasWt) {
        return {
          command: 'wt.exe',
          args: ['-d', options.targetDir],
        };
      }
      const escapedDir = options.targetDir.replace(/'/g, "''");
      return {
        command: 'cmd.exe',
        args: [
          '/c',
          'start',
          '""',
          'powershell.exe',
          '-NoExit',
          '-Command',
          `Set-Location -LiteralPath '${escapedDir}'`,
        ],
      };
    }
    return {
      command: 'x-terminal-emulator',
      args: ['--working-directory', options.targetDir],
    };
  }

  // kind === 'editor'
  if (options.defaultEditor === 'custom') {
    const template = (options.customEditorCommand ?? '').trim();
    if (!template) {
      throw new BeeclawError(
        ERROR_CODES.ERR_VALIDATION_FAILED,
        '选择自定义编辑器时，请先在设置中填写编辑器启动命令',
      );
    }
    const parts = splitCommandArgs(template);
    const [cmd, ...rest] = parts;
    let replaced = false;
    const args = rest.map((arg) => {
      if (arg.includes('{dir}')) {
        replaced = true;
        return arg.replace(/\{dir\}/g, options.targetDir);
      }
      return arg;
    });
    if (!replaced) {
      args.push(options.targetDir);
    }
    return { command: cmd, args };
  }

  if (platform === 'darwin') {
    const appNames: Record<Exclude<AppSettings['defaultEditor'], 'custom'>, string> = {
      Cursor: 'Cursor',
      'VS Code': 'Visual Studio Code',
      'IntelliJ IDEA': 'IntelliJ IDEA',
      'Android Studio': 'Android Studio',
    };
    return {
      command: 'open',
      args: ['-a', appNames[options.defaultEditor], options.targetDir],
    };
  }

  const binNames: Record<Exclude<AppSettings['defaultEditor'], 'custom'>, string> = {
    Cursor: 'cursor',
    'VS Code': 'code',
    'IntelliJ IDEA': 'idea64',
    'Android Studio': 'studio64',
  };
  if (platform === 'win32') {
    return resolveWindowsEditorSpec(binNames[options.defaultEditor], options.targetDir);
  }
  return {
    command: binNames[options.defaultEditor],
    args: [options.targetDir],
  };
}

function spawnDetachedSafely(
  spec: ExternalLaunchSpec,
  cwd: string,
  friendlyTargetName: string,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(spec.command, spec.args, {
      cwd,
      detached: true,
      stdio: 'ignore',
      shell: Boolean(spec.useShell),
    });

    child.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        reject(
          new BeeclawError(
            ERROR_CODES.ERR_VALIDATION_FAILED,
            `未检测到外部工具「${friendlyTargetName}」（${spec.command}），请确认已安装或在设置中调整默认编辑器`,
          ),
        );
        return;
      }
      reject(
        new BeeclawError(
          ERROR_CODES.ERR_VALIDATION_FAILED,
          `启动外部工具「${friendlyTargetName}」失败：${error.message}`,
        ),
      );
    });

    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

export class ExternalToolsService {
  constructor(private readonly dialogPort: DialogPort) {}

  async openExternal(options: {
    kind: ExternalOpenKind;
    targetDir: string;
    defaultEditor: AppSettings['defaultEditor'];
    customEditorCommand?: string;
  }): Promise<void> {
    if (!options.targetDir || !fs.existsSync(options.targetDir)) {
      throw new BeeclawError(
        ERROR_CODES.ERR_NOT_GIT_REPO,
        `目标目录不存在或已被删除: ${options.targetDir}`,
      );
    }

    if (options.kind === 'finder') {
      await this.dialogPort.openPath(options.targetDir);
      return;
    }

    const spec = buildExternalLaunchSpec({
      kind: options.kind,
      targetDir: options.targetDir,
      defaultEditor: options.defaultEditor,
      customEditorCommand: options.customEditorCommand,
    });

    await spawnDetachedSafely(
      spec,
      options.targetDir,
      options.kind === 'terminal' ? '系统终端' : options.defaultEditor,
    );
  }

  /** Opens an individual managed stage deliverable file in the user's configured external editor or OS handler. */
  async openFile(options: {
    filePath: string;
    defaultEditor: AppSettings['defaultEditor'];
    customEditorCommand?: string;
  }): Promise<void> {
    if (!options.filePath || !fs.existsSync(options.filePath)) {
      throw new BeeclawError(
        ERROR_CODES.ERR_VALIDATION_FAILED,
        `交付文档文件不存在：${options.filePath}`,
      );
    }

    try {
      const spec = buildExternalLaunchSpec({
        kind: 'editor',
        targetDir: options.filePath,
        defaultEditor: options.defaultEditor,
        customEditorCommand: options.customEditorCommand,
      });
      await spawnDetachedSafely(spec, path.dirname(options.filePath), options.defaultEditor);
    } catch {
      await this.dialogPort.openPath(options.filePath);
    }
  }
}
