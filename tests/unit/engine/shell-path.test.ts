import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildSanitizedCodexEnv } from '../../../src/main/engine/codex-process-runner';
import {
  SHELL_PATH_MARKER,
  collectPlatformFallbackDirs,
  detectNvmNodeBinDir,
  extractMarkedShellPath,
  mergePathEntries,
  parseExtraPathEntries,
  probeLoginShellPath,
  resetShellPathCacheForTest,
  resolveEffectivePath,
  setCachedShellPathForTest,
  writeEnvPathValue,
  type ExecFileLike,
} from '../../../src/main/engine/shell-path';
import { StageOutboxService } from '../../../src/main/orchestrator/stage-outbox-service';
import type { ProjectDto, RequirementCardDto, RequirementStageDto } from '../../../src/shared/domain';

describe('shell-path cross-platform PATH resolution', () => {
  afterEach(() => {
    resetShellPathCacheForTest();
  });

  it('extracts PATH strictly from __BEECLAW_PATH__ markers ignoring shell startup noise', () => {
    const noisy = [
      'Welcome back to zsh!',
      '\x1b[32moh-my-zsh loaded\x1b[0m',
      `some banner ${SHELL_PATH_MARKER}/opt/homebrew/bin:/Users/dev/.nvm/versions/node/v22.14.1/bin:/usr/bin${SHELL_PATH_MARKER} trailing`,
      'bye',
    ].join('\n');

    expect(extractMarkedShellPath(noisy)).toBe(
      '/opt/homebrew/bin:/Users/dev/.nvm/versions/node/v22.14.1/bin:/usr/bin',
    );
    expect(extractMarkedShellPath('no markers here')).toBeNull();
    expect(extractMarkedShellPath(`${SHELL_PATH_MARKER}/usr/bin`)).toBeNull();
    expect(extractMarkedShellPath(`${SHELL_PATH_MARKER}   ${SHELL_PATH_MARKER}`)).toBeNull();
  });

  it('probes login shell on POSIX with sanitized env and falls back gracefully on timeout or error', async () => {
    let capturedArgs: string[] = [];
    let capturedTimeout = 0;
    let capturedEnv: NodeJS.ProcessEnv = {};

    const successExec: ExecFileLike = (_file, args, opts, cb) => {
      capturedArgs = args;
      capturedTimeout = opts.timeout;
      capturedEnv = opts.env;
      cb(
        null,
        `banner\n${SHELL_PATH_MARKER}/opt/homebrew/bin:/usr/local/bin:/usr/bin${SHELL_PATH_MARKER}\n`,
        '',
      );
    };

    const ok = await probeLoginShellPath({
      platform: 'darwin',
      baseEnv: {
        SHELL: '/bin/zsh',
        PATH: '/usr/bin',
        OPENAI_API_KEY: 'sk-should-strip',
        CODEX_API_KEY: 'sk-should-strip-2',
      },
      execFileImpl: successExec,
    });

    expect(ok).toEqual({
      shellUsed: '/bin/zsh',
      shellPath: '/opt/homebrew/bin:/usr/local/bin:/usr/bin',
    });
    expect(capturedArgs[0]).toBe('-ilc');
    expect(capturedArgs[1]).toContain(SHELL_PATH_MARKER);
    expect(capturedTimeout).toBe(3000);
    expect(capturedEnv.OPENAI_API_KEY).toBeUndefined();
    expect(capturedEnv.CODEX_API_KEY).toBeUndefined();

    // Timeout / failure degrades without throwing
    const failExec: ExecFileLike = (_file, _args, _opts, cb) => {
      cb(new Error('ETIMEDOUT'), '', '');
    };
    const failed = await probeLoginShellPath({
      platform: 'darwin',
      baseEnv: { SHELL: '/bin/zsh' },
      execFileImpl: failExec,
    });
    expect(failed).toEqual({ shellUsed: '/bin/zsh', shellPath: null });

    // Windows never invokes POSIX shell
    const winExec = vi.fn<ExecFileLike>();
    const winResult = await probeLoginShellPath({
      platform: 'win32',
      baseEnv: { Path: 'C:\\Windows\\System32' },
      execFileImpl: winExec,
    });
    expect(winResult).toEqual({ shellUsed: null, shellPath: null });
    expect(winExec).not.toHaveBeenCalled();
  });

  it('detects NVM node bin preferring alias/default and falling back to highest installed semver', () => {
    const dirs = new Set([
      '/Users/dev/.nvm/versions/node',
      '/Users/dev/.nvm/versions/node/v20.11.0/bin',
      '/Users/dev/.nvm/versions/node/v22.14.1/bin',
      '/Users/dev/.nvm/versions/node/v24.1.0/bin',
    ]);
    const files: Record<string, string> = {
      '/Users/dev/.nvm/alias/default': 'lts/jod',
      '/Users/dev/.nvm/alias/lts/jod': '22',
    };

    const fromDefault = detectNvmNodeBinDir('/Users/dev', {
      isDirectory: (d) => dirs.has(d),
      readdirNames: () => ['v20.11.0', 'v22.14.1', 'v24.1.0'],
      readFileUtf8: (f) => {
        if (f in files) return files[f];
        throw new Error('ENOENT');
      },
    });
    expect(fromDefault).toBe('/Users/dev/.nvm/versions/node/v22.14.1/bin');

    const fromHighest = detectNvmNodeBinDir('/Users/dev', {
      isDirectory: (d) => dirs.has(d),
      readdirNames: () => ['v20.11.0', 'v22.14.1', 'v24.1.0'],
      readFileUtf8: () => {
        throw new Error('ENOENT');
      },
    });
    expect(fromHighest).toBe('/Users/dev/.nvm/versions/node/v24.1.0/bin');
  });

  it('collects only existing POSIX fallbacks and skips NVM when already in PATH', () => {
    const existing = new Set([
      '/opt/homebrew/bin',
      '/Users/dev/.local/bin',
      '/Users/dev/.nvm/versions/node',
      '/Users/dev/.nvm/versions/node/v24.1.0/bin',
    ]);
    const deps = {
      isDirectory: (d: string) => existing.has(d),
      readdirNames: () => ['v24.1.0'],
      readFileUtf8: () => {
        throw new Error('ENOENT');
      },
    };

    const withNvm = collectPlatformFallbackDirs({
      platform: 'darwin',
      homeDir: '/Users/dev',
      existingEntries: ['/usr/bin'],
      deps,
    });
    expect(withNvm).toEqual([
      '/opt/homebrew/bin',
      '/Users/dev/.local/bin',
      '/Users/dev/.nvm/versions/node/v24.1.0/bin',
    ]);

    const skippedNvm = collectPlatformFallbackDirs({
      platform: 'darwin',
      homeDir: '/Users/dev',
      existingEntries: ['/Users/dev/.nvm/versions/node/v22.14.1/bin'],
      deps,
    });
    expect(skippedNvm).toEqual(['/opt/homebrew/bin', '/Users/dev/.local/bin']);
  });

  it('handles Windows Path/PATH casing, semicolon delimiter, case-insensitive dedupe, and fallback dirs', () => {
    const winExisting = new Set([
      'C:\\Users\\Dev\\AppData\\Roaming\\npm',
      'C:\\nvm4w\\nodejs',
      'C:\\Users\\Dev\\AppData\\Local\\Volta\\bin',
      'C:\\Users\\Dev\\scoop\\shims',
      'C:\\Users\\Dev\\.cargo\\bin',
      'C:\\Users\\Dev\\AppData\\Local\\Programs\\Git\\cmd',
      'C:\\Custom\\CodeGraph\\bin',
    ]);

    const merged = mergePathEntries(
      [
        ['C:\\Windows\\System32\\', 'c:\\windows\\system32', 'C:\\Tools\\Bin'],
        ['C:\\tools\\bin\\', 'C:\\Users\\Dev\\AppData\\Roaming\\npm'],
      ],
      { platform: 'win32' },
    );
    expect(merged).toEqual([
      'C:\\Windows\\System32\\',
      'C:\\Tools\\Bin',
      'C:\\Users\\Dev\\AppData\\Roaming\\npm',
    ]);

    const envWithBoth: NodeJS.ProcessEnv = {
      Path: 'C:\\Windows\\System32',
      PATH: 'C:\\Old\\Duplicate',
    };
    const writtenKey = writeEnvPathValue(envWithBoth, 'C:\\New\\Path', 'win32');
    expect(writtenKey).toBe('Path');
    expect(envWithBoth.Path).toBe('C:\\New\\Path');
    expect('PATH' in envWithBoth).toBe(false);

    const parsedExtra = parseExtraPathEntries(
      'C:\\Custom\\CodeGraph\\bin;C:\\Missing\\Dir\n~\\scoop\\shims',
      {
        platform: 'win32',
        homeDir: 'C:\\Users\\Dev',
        deps: { isDirectory: (d) => winExisting.has(d) },
      },
    );
    expect(parsedExtra.valid).toEqual([
      'C:\\Custom\\CodeGraph\\bin',
      'C:\\Users\\Dev\\scoop\\shims',
    ]);
    expect(parsedExtra.missing).toEqual(['C:\\Missing\\Dir']);

    const winResolved = resolveEffectivePath({
      platform: 'win32',
      homeDir: 'C:\\Users\\Dev',
      baseEnv: {
        Path: 'C:\\Windows\\System32;c:\\nvm4w\\nodejs\\',
        APPDATA: 'C:\\Users\\Dev\\AppData\\Roaming',
        LOCALAPPDATA: 'C:\\Users\\Dev\\AppData\\Local',
        NVM_SYMLINK: 'C:\\nvm4w\\nodejs',
        USERPROFILE: 'C:\\Users\\Dev',
      },
      extraPath: 'C:\\Custom\\CodeGraph\\bin\r\nC:\\NotExists',
      deps: { isDirectory: (d) => winExisting.has(d) },
    });

    expect(winResolved.delimiter).toBe(';');
    expect(winResolved.extraEntriesApplied).toEqual(['C:\\Custom\\CodeGraph\\bin']);
    expect(winResolved.extraEntriesMissing).toEqual(['C:\\NotExists']);
    expect(winResolved.entries[0]).toBe('C:\\Custom\\CodeGraph\\bin');
    expect(winResolved.entries).toContain('C:\\Users\\Dev\\AppData\\Roaming\\npm');
    expect(winResolved.entries).toContain('C:\\Users\\Dev\\AppData\\Local\\Volta\\bin');
    expect(winResolved.entries).toContain('C:\\Users\\Dev\\scoop\\shims');
    expect(winResolved.entries).toContain('C:\\Users\\Dev\\.cargo\\bin');
    expect(winResolved.entries).toContain('C:\\Users\\Dev\\AppData\\Local\\Programs\\Git\\cmd');
    // Case-insensitive dedupe keeps c:\nvm4w\nodejs\ only once
    expect(
      winResolved.entries.filter((e) => e.toLowerCase().includes('nvm4w')),
    ).toHaveLength(1);
  });

  it('passes merged PATH, extraPath prepend, PATHEXT preservation, and strips API keys in buildSanitizedCodexEnv', () => {
    setCachedShellPathForTest({
      probed: true,
      shellUsed: '/bin/zsh',
      shellPath: '/opt/homebrew/bin:/Users/dev/.nvm/versions/node/v22.14.1/bin',
    });

    const realExtraDir = os.tmpdir();
    const posixEnv = buildSanitizedCodexEnv({
      platform: 'darwin',
      homeDir: '/Users/dev',
      baseEnv: {
        PATH: '/usr/bin:/bin',
        OPENAI_API_KEY: 'sk-secret-openai',
        CODEX_API_KEY: 'sk-secret-codex',
        npm_config_cache: '/tmp/npm',
        ELECTRON_RUN_AS_NODE: '1',
      },
      extraPath: `${realExtraDir}:/nonexistent/beeclaw-missing-dir`,
      managedCodexHome: '/tmp/codex-home',
      turnId: 'turn-posix',
      envTags: {
        OPENAI_API_KEY: 'sk-bypass',
        BEECLAW_REQ_ID: '42',
      },
    });
    expect(posixEnv.OPENAI_API_KEY).toBeUndefined();
    expect(posixEnv.CODEX_API_KEY).toBeUndefined();
    expect(posixEnv.npm_config_cache).toBeUndefined();
    expect(posixEnv.ELECTRON_RUN_AS_NODE).toBeUndefined();
    expect(posixEnv.PATH?.split(':')[0]).toBe(realExtraDir);
    expect(posixEnv.PATH).not.toContain('/nonexistent/beeclaw-missing-dir');
    expect(posixEnv.PATH).toContain('/opt/homebrew/bin');
    expect(posixEnv.PATH).toContain('/Users/dev/.nvm/versions/node/v22.14.1/bin');
    expect(posixEnv.PATH).toContain('/usr/bin');

    const winEnv = buildSanitizedCodexEnv({
      platform: 'win32',
      homeDir: 'C:\\Users\\Dev',
      baseEnv: {
        Path: 'C:\\Windows\\System32;C:\\Windows',
        PATH: 'C:\\ShouldCollapse',
        PATHEXT: '.COM;.EXE;.BAT;.CMD',
        OPENAI_API_KEY: 'sk-win-secret',
      },
      managedCodexHome: 'C:\\Temp\\codex-home',
      turnId: 'turn-win',
    });
    expect(winEnv.OPENAI_API_KEY).toBeUndefined();
    expect(winEnv.PATHEXT).toBe('.COM;.EXE;.BAT;.CMD');
    expect(winEnv.Path).toContain('C:\\Windows\\System32');
    expect('PATH' in winEnv).toBe(false);
  });

  it('injects absolute repo root and read-only CLI guidance only for read-only stages', () => {
    const outboxService = new StageOutboxService(
      {
        listPendingForStage: () => [],
        consumeForStage: () => [],
      } as never,
      {
        getMessageByIdUnsafe: () => null,
      } as never,
      {
        listRecentByProject: () => [],
      } as never,
      {
        getForWorker: () => '',
      } as never,
    );

    const project = {
      id: 'proj-1',
      name: 'demo',
      rootPath: '/tmp/demo-repo',
    } as ProjectDto;
    const req = {
      id: 7,
      title: '调研调用链',
      branchName: null,
      baseBranch: 'main',
      sourceMessageId: null,
      sourceUserText: '分析 auth 模块',
    } as RequirementCardDto;
    const baseStage = {
      id: 'stg-1',
      stageIndex: 0,
      roleId: 'role-analyst',
      promptSummary: '定位登录刷新流程',
      codexThreadId: null,
      inputSource: 'router_dispatch',
      diagnosis: null,
      roleSnapshot: {
        roleId: 'role-analyst',
        roleName: '需求分析师',
        assignee: '小析',
        engine: 'codex',
        model: 'gpt-5-codex',
        reasoningEffort: 'high',
        accessMode: 'read-only',
        guideMarkdown: '## 只读指引',
        flowMode: 'review',
        concurrencyLimit: 1,
        deliverableFormat: 'structured_markdown',
      },
    } as RequirementStageDto;

    const readOnlyPayload = outboxService.prepareTurnInput({
      project,
      req,
      stage: baseStage,
      allStages: [baseStage],
      reportsByStageId: new Map(),
      memories: [],
      guardrailRuleNames: [],
      turnId: 'turn-ro-1',
      inputsDir: '/tmp/scratch/inputs',
      repoReadOnlyTarget: './relative/repo-root',
      shiftHandoverFacts: null,
      freshThread: true,
    });

    const expectedAbs = path.resolve('./relative/repo-root');
    expect(readOnlyPayload.promptText).toContain(expectedAbs);
    expect(readOnlyPayload.promptText).toContain('仓库只读目标目录 / 项目源码根目录');
    expect(readOnlyPayload.promptText).toContain('隔离临时目录');
    expect(readOnlyPayload.promptText).toContain('codegraph');
    expect(readOnlyPayload.promptText).toContain('严禁向源码目录写入');

    const writeStage: RequirementStageDto = {
      ...baseStage,
      roleSnapshot: { ...baseStage.roleSnapshot, accessMode: 'write' },
    };
    const writePayload = outboxService.prepareTurnInput({
      project,
      req,
      stage: writeStage,
      allStages: [writeStage],
      reportsByStageId: new Map(),
      memories: [],
      guardrailRuleNames: [],
      turnId: 'turn-rw-1',
      inputsDir: '/tmp/worktree/.beeclaw-inputs',
      repoReadOnlyTarget: null,
      shiftHandoverFacts: null,
      freshThread: true,
    });
    expect(writePayload.promptText).not.toContain('只读工作目录提示');
  });
});
