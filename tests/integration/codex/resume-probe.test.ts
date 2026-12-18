import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildCodexExecArgs,
  CodexProcessRunner,
} from '../../../src/main/engine/codex-process-runner';
import {
  ActiveProcessRegistry,
  collectDescendantPidsPosix,
  findPidsByEnvTagPosix,
  isPidAlive,
} from '../../../src/main/guardrail/process-tree-killer';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('integration/codex resume probe & recursive descendant process-tree kill', () => {
  it('constructs valid 0.172.0 resume argument sequence and passes threadId on continuation', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beeclaw-codex-resume-'));
    tempDirs.push(tmpDir);

    const args = buildCodexExecArgs(
      {
        mode: 'worker',
        workingDirectory: tmpDir,
        model: 'gpt-5-codex',
        reasoningEffort: 'high',
        accessMode: 'read-only',
        networkAccessEnabled: false,
        guardrailSocketUrl: 'http://127.0.0.1:49999',
      },
      { text: 'continue with option A', resumeThreadId: 'th-orig-999' },
    );

    const resumeIdx = args.indexOf('resume');
    const jsonIdx = args.indexOf('--json');
    const sandboxIdx = args.indexOf('--sandbox');
    expect(sandboxIdx).toBeGreaterThan(-1);
    expect(sandboxIdx).toBeLessThan(resumeIdx);
    expect(jsonIdx).toBeGreaterThan(resumeIdx);
    expect(args.slice(-2)).toEqual(['th-orig-999', '-']);

    const capturedPath = path.join(tmpDir, 'resume-capture.json');
    const fakeCli = path.join(tmpDir, 'fake-resume.cjs');
    fs.writeFileSync(
      fakeCli,
      `#!${process.execPath}
'use strict';
const fs = require('node:fs');
let stdin = '';
process.stdin.on('data', (d) => { stdin += String(d); });
process.stdin.on('end', () => {
  fs.writeFileSync(${JSON.stringify(capturedPath)}, JSON.stringify({ argv: process.argv.slice(2), stdin }));
  process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'th-orig-999' }) + '\\n');
  process.stdout.write(JSON.stringify({ type: 'item.completed', item: { id: 'a1', type: 'agent_message', text: 'Resumed ok' } }) + '\\n');
});
`,
      { mode: 0o755 },
    );

    const registry = new ActiveProcessRegistry();
    const runner = new CodexProcessRunner(registry);
    const handle = runner.runTurn({
      executablePath: fakeCli,
      config: {
        mode: 'worker',
        workingDirectory: tmpDir,
        accessMode: 'read-only',
        networkAccessEnabled: false,
      },
      input: { text: 'selected: comma', resumeThreadId: 'th-orig-999' },
      managedCodexHome: tmpDir,
      onEvent: () => undefined,
    });

    const result = await handle.completion;
    expect(result.threadId).toBe('th-orig-999');
    expect(result.finalResponse).toBe('Resumed ok');
    expect(registry.listActive()).toHaveLength(0);

    const captured = JSON.parse(fs.readFileSync(capturedPath, 'utf8')) as {
      argv: string[];
      stdin: string;
    };
    expect(captured.stdin).toBe('selected: comma');
    expect(captured.argv).toContain('resume');
    expect(captured.argv).toContain('th-orig-999');
  });

  it('kills nested grandchild process trees on abort() leaving zero orphan PIDs', async () => {
    if (process.platform === 'win32') {
      return;
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beeclaw-proc-tree-'));
    tempDirs.push(tmpDir);

    const sleeperCli = path.join(tmpDir, 'sleeper.cjs');
    const orphanLauncherCli = path.join(tmpDir, 'orphan-launcher.cjs');
    const childWorkerCli = path.join(tmpDir, 'child-worker.cjs');
    const spawnerCli = path.join(tmpDir, 'spawn-tree.cjs');

    const childMetaFile = path.join(tmpDir, 'child.json');
    const grandMetaFile = path.join(tmpDir, 'grand.json');
    const orphanMetaFile = path.join(tmpDir, 'orphan.json');

    fs.writeFileSync(
      sleeperCli,
      `#!${process.execPath}
'use strict';
const fs = require('node:fs');
const outFile = process.argv[2];
const launcherPid = process.argv[3] ? Number(process.argv[3]) : null;
if (outFile) {
  fs.writeFileSync(outFile, JSON.stringify({ pid: process.pid, ppid: process.ppid, launcherPid }));
}
setInterval(() => {}, 1000);
`,
      { mode: 0o755 },
    );

    fs.writeFileSync(
      orphanLauncherCli,
      `#!${process.execPath}
'use strict';
const { spawn } = require('node:child_process');
const child = spawn(${JSON.stringify(process.execPath)}, [${JSON.stringify(sleeperCli)}, ${JSON.stringify(orphanMetaFile)}, String(process.pid)], {
  detached: true,
  stdio: 'ignore',
});
child.unref();
setTimeout(() => process.exit(0), 25);
`,
      { mode: 0o755 },
    );

    fs.writeFileSync(
      childWorkerCli,
      `#!${process.execPath}
'use strict';
const { spawn } = require('node:child_process');
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(childMetaFile)}, JSON.stringify({ rootPid: process.ppid, childPid: process.pid }));
spawn(${JSON.stringify(process.execPath)}, [${JSON.stringify(sleeperCli)}, ${JSON.stringify(grandMetaFile)}], {
  stdio: 'ignore',
});
spawn(${JSON.stringify(process.execPath)}, [${JSON.stringify(orphanLauncherCli)}], {
  stdio: 'ignore',
});
setInterval(() => {}, 1000);
`,
      { mode: 0o755 },
    );

    fs.writeFileSync(
      spawnerCli,
      `#!${process.execPath}
'use strict';
const { spawn } = require('node:child_process');
spawn(${JSON.stringify(process.execPath)}, [${JSON.stringify(childWorkerCli)}], { stdio: 'ignore' });
process.stdout.write(JSON.stringify({ type: 'thread.started', thread_id: 'th-tree-1' }) + '\\n');
setInterval(() => {}, 1000);
`,
      { mode: 0o755 },
    );

    const registry = new ActiveProcessRegistry();
    const runner = new CodexProcessRunner(registry);
    const turnId = 'turn-tree-abort-1';
    const handle = runner.runTurn({
      executablePath: spawnerCli,
      config: {
        mode: 'worker',
        workingDirectory: tmpDir,
        accessMode: 'write',
        networkAccessEnabled: false,
      },
      input: { text: 'long task' },
      managedCodexHome: tmpDir,
      turnId,
      onEvent: () => undefined,
    });

    const spawnedPids: number[] = [];
    try {
      // Wait until child, attached grandchild, and detached PPID=1 orphan are ready
      let orphanReady = false;
      for (let i = 0; i < 80; i++) {
        if (
          fs.existsSync(childMetaFile) &&
          fs.existsSync(grandMetaFile) &&
          fs.existsSync(orphanMetaFile)
        ) {
          const orphanInfo = JSON.parse(fs.readFileSync(orphanMetaFile, 'utf8')) as {
            launcherPid: number;
          };
          if (!isPidAlive(orphanInfo.launcherPid)) {
            orphanReady = true;
            break;
          }
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(orphanReady).toBe(true);

      const childInfo = JSON.parse(fs.readFileSync(childMetaFile, 'utf8')) as {
        rootPid: number;
        childPid: number;
      };
      const grandInfo = JSON.parse(fs.readFileSync(grandMetaFile, 'utf8')) as { pid: number };
      const orphanInfo = JSON.parse(fs.readFileSync(orphanMetaFile, 'utf8')) as { pid: number };

      spawnedPids.push(
        childInfo.rootPid,
        childInfo.childPid,
        grandInfo.pid,
        orphanInfo.pid,
      );

      // Confirm rootPid/childPid came strictly from spawned child processes, not Vitest
      expect(childInfo.rootPid).not.toBe(process.pid);
      expect(childInfo.rootPid).not.toBe(process.ppid);
      expect(childInfo.childPid).not.toBe(process.pid);

      const descendantsBefore = await collectDescendantPidsPosix(childInfo.rootPid);
      expect(descendantsBefore).toContain(grandInfo.pid);
      expect(descendantsBefore).toContain(childInfo.childPid);
      expect(descendantsBefore[descendantsBefore.length - 1]).toBe(childInfo.rootPid);
      // Reparented orphan escaped the PPID chain (reparented to launchd/init PID 1)
      expect(descendantsBefore).not.toContain(orphanInfo.pid);

      // Secondary fallback via BEECLAW_TURN_ID captures BOTH normal descendants & reparented orphan
      const envPidsBefore = await findPidsByEnvTagPosix(turnId);
      expect(envPidsBefore).toContain(grandInfo.pid);
      expect(envPidsBefore).toContain(orphanInfo.pid);

      await handle.abort('stop');
      const completion = await handle.completion;
      expect(completion.aborted).toBe(true);
      expect(registry.listActive()).toHaveLength(0);

      // Confirm root, child, attached grandchild, AND reparented PPID=1 orphan are all dead
      expect(isPidAlive(childInfo.rootPid)).toBe(false);
      expect(isPidAlive(childInfo.childPid)).toBe(false);
      expect(isPidAlive(grandInfo.pid)).toBe(false);
      expect(isPidAlive(orphanInfo.pid)).toBe(false);
    } finally {
      for (const pid of spawnedPids) {
        if (isPidAlive(pid)) {
          try {
            process.kill(pid, 'SIGKILL');
          } catch {
            // Already exited
          }
        }
      }
    }
  });

  it('kills all registered processes on ActiveProcessRegistry.killAll(app_quit)', async () => {
    if (process.platform === 'win32') {
      return;
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beeclaw-killall-'));
    tempDirs.push(tmpDir);

    const sleeperCli = path.join(tmpDir, 'sleeper.cjs');
    fs.writeFileSync(
      sleeperCli,
      `#!${process.execPath}\nsetInterval(() => {}, 1000);\n`,
      { mode: 0o755 },
    );

    const registry = new ActiveProcessRegistry();
    const runner = new CodexProcessRunner(registry);
    const handle = runner.runTurn({
      executablePath: sleeperCli,
      config: {
        mode: 'router',
        workingDirectory: tmpDir,
        accessMode: 'read-only',
        networkAccessEnabled: false,
      },
      input: { text: 'wait' },
      managedCodexHome: tmpDir,
      onEvent: () => undefined,
    });

    for (let i = 0; i < 40; i++) {
      if (registry.listActive().length > 0) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    const [active] = registry.listActive();
    expect(active).toBeTruthy();
    expect(isPidAlive(active.pid)).toBe(true);

    await registry.killAll('app_quit');
    await handle.completion;
    expect(registry.listActive()).toHaveLength(0);
    expect(isPidAlive(active.pid)).toBe(false);
  });

  it('completes cleanly and reaps lingering processes/inherited stdio after turn.completed grace window', async () => {
    if (process.platform === 'win32') {
      return;
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'beeclaw-post-turn-grace-'));
    tempDirs.push(tmpDir);
    const pidFile = path.join(tmpDir, 'child-pid.txt');

    const lingeringCli = path.join(tmpDir, 'lingering-codex.cjs');
    fs.writeFileSync(
      lingeringCli,
      `#!${process.execPath}
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
  stdio: ['ignore', process.stdout, process.stderr],
});
fs.writeFileSync(${JSON.stringify(pidFile)}, String(sleeper.pid), 'utf8');
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'th-grace-1' }));
console.log(JSON.stringify({ type: 'item.completed', item: { id: 'msg-1', type: 'agent_message', text: 'Report submitted cleanly' } }));
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } }));
setInterval(() => {}, 1000);
`,
      { mode: 0o755 },
    );

    const registry = new ActiveProcessRegistry();
    const runner = new CodexProcessRunner(registry);
    const handle = runner.runTurn({
      executablePath: lingeringCli,
      config: {
        mode: 'worker',
        workingDirectory: tmpDir,
        accessMode: 'write',
        networkAccessEnabled: false,
      },
      input: { text: 'run task' },
      managedCodexHome: tmpDir,
      postTurnExitGraceMs: 120,
      postExitCloseGraceMs: 80,
      onEvent: () => undefined,
    });

    const result = await handle.completion;
    expect(result.threadId).toBe('th-grace-1');
    expect(result.finalResponse).toBe('Report submitted cleanly');
    expect(result.errorMessage).toBeUndefined();
    expect(result.aborted).toBeUndefined();
    expect(registry.listActive()).toHaveLength(0);

    const sleeperPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    expect(sleeperPid).toBeGreaterThan(0);
    expect(isPidAlive(sleeperPid)).toBe(false);
  });
});
