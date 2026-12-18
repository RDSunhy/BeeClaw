import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface ProcessTreeKillResult {
  signaledPids: number[];
  forceKilledPids: number[];
  /** On Windows `taskkill /T /F` terminates the entire descendant tree natively via the OS. */
  treeKilledByOs?: boolean;
}

export interface ActiveProcessEntry {
  turnId: string;
  pid: number;
  mode: 'router' | 'worker';
  label?: string;
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'EPERM';
  }
}

export function parsePsTreeOutput(output: string): Array<{ pid: number; ppid: number }> {
  const rows: Array<{ pid: number; ppid: number }> = [];
  for (const rawLine of output.split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const match = /^(\d+)\s+(\d+)$/.exec(trimmed);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    if (Number.isInteger(pid) && pid > 0 && Number.isInteger(ppid) && ppid >= 0) {
      rows.push({ pid, ppid });
    }
  }
  return rows;
}

/**
 * Returns `[deepestGrandchildren..., directChildren..., rootPid]` via BFS over `ps -A -o pid=,ppid=`.
 */
export async function collectDescendantPidsPosix(rootPid: number): Promise<number[]> {
  if (!Number.isInteger(rootPid) || rootPid <= 0) return [];
  let stdout = '';
  try {
    const res = await execFileAsync('ps', ['-A', '-o', 'pid=,ppid='], { maxBuffer: 4 * 1024 * 1024 });
    stdout = res.stdout;
  } catch {
    return isPidAlive(rootPid) ? [rootPid] : [];
  }

  const rows = parsePsTreeOutput(stdout);
  const childrenByParent = new Map<number, number[]>();
  for (const row of rows) {
    const list = childrenByParent.get(row.ppid) ?? [];
    list.push(row.pid);
    childrenByParent.set(row.ppid, list);
  }

  const levels: number[][] = [];
  const visited = new Set<number>([rootPid]);
  let frontier: number[] = [rootPid];

  while (frontier.length > 0) {
    levels.push(frontier);
    const nextFrontier: number[] = [];
    for (const parent of frontier) {
      for (const child of childrenByParent.get(parent) ?? []) {
        if (!visited.has(child)) {
          visited.add(child);
          nextFrontier.push(child);
        }
      }
    }
    frontier = nextFrontier;
  }

  const bottomUp: number[] = [];
  for (let i = levels.length - 1; i >= 0; i--) {
    bottomUp.push(...levels[i]);
  }
  return bottomUp;
}

/**
 * Secondary fallback scan for detached subprocesses carrying `BEECLAW_TURN_ID=<turnId>`.
 */
export async function findPidsByEnvTagPosix(turnId: string): Promise<number[]> {
  if (!turnId.trim()) return [];
  const needle = `BEECLAW_TURN_ID=${turnId}`;
  const found = new Set<number>();

  if (process.platform === 'linux') {
    try {
      const entries = fs.readdirSync('/proc', { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue;
        const pid = Number(entry.name);
        if (pid === process.pid) continue;
        try {
          const envRaw = fs.readFileSync(`/proc/${pid}/environ`, 'utf8');
          if (envRaw.includes(needle)) {
            found.add(pid);
          }
        } catch {
          // Process exited or owned by another user
        }
      }
    } catch {
      // Ignore if /proc is unavailable
    }
    return Array.from(found);
  }

  try {
    const psArgs =
      process.platform === 'darwin'
        ? ['-A', '-E', '-ww', '-o', 'pid=,command=']
        : ['eww', '-eo', 'pid=,command='];
    const { stdout } = await execFileAsync('ps', psArgs, {
      maxBuffer: 8 * 1024 * 1024,
    });
    for (const line of stdout.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.includes(needle)) continue;
      const match = /^(\d+)\s+/.exec(trimmed);
      if (!match) continue;
      const pid = Number(match[1]);
      if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
        found.add(pid);
      }
    }
  } catch {
    // Some restricted shells may limit `ps eww`; PPID tree already ran first.
  }

  return Array.from(found);
}

function trySendSignal(pid: number, signal: NodeJS.Signals): boolean {
  if (!isPidAlive(pid) || pid === process.pid) return false;
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
}

export async function killProcessTree(
  rootPid: number,
  options?: { turnId?: string; graceMs?: number; platform?: NodeJS.Platform },
): Promise<ProcessTreeKillResult> {
  if (!Number.isInteger(rootPid) || rootPid <= 0) {
    return { signaledPids: [], forceKilledPids: [] };
  }

  const platform = options?.platform ?? process.platform;
  const graceMs = options?.graceMs ?? 1500;

  if (platform === 'win32') {
    try {
      await execFileAsync('taskkill', ['/PID', String(rootPid), '/T', '/F']);
      return { signaledPids: [rootPid], forceKilledPids: [rootPid], treeKilledByOs: true };
    } catch {
      return { signaledPids: [rootPid], forceKilledPids: [], treeKilledByOs: true };
    }
  }

  const treePids = await collectDescendantPidsPosix(rootPid);
  const envPids = options?.turnId ? await findPidsByEnvTagPosix(options.turnId) : [];

  // Put env-tagged stragglers before rootPid, preserving bottom-up order
  const orderedSet = new Set<number>();
  for (const p of treePids) {
    if (p !== rootPid) orderedSet.add(p);
  }
  for (const p of envPids) {
    if (p !== rootPid) orderedSet.add(p);
  }
  orderedSet.add(rootPid);

  const targets = Array.from(orderedSet);
  const signaledPids: number[] = [];

  for (const pid of targets) {
    if (trySendSignal(pid, 'SIGTERM')) {
      signaledPids.push(pid);
    }
  }

  const deadline = Date.now() + Math.max(50, graceMs);
  while (Date.now() < deadline) {
    const anyAlive = targets.some((pid) => isPidAlive(pid));
    if (!anyAlive) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }

  // Re-scan once more to catch children spawned right before SIGTERM took effect
  const lateTreePids = await collectDescendantPidsPosix(rootPid);
  const lateEnvPids = options?.turnId ? await findPidsByEnvTagPosix(options.turnId) : [];
  const finalSet = new Set<number>([...targets, ...lateTreePids, ...lateEnvPids]);
  const forceKilledPids: number[] = [];

  for (const pid of finalSet) {
    if (isPidAlive(pid) && trySendSignal(pid, 'SIGKILL')) {
      forceKilledPids.push(pid);
      if (!signaledPids.includes(pid)) {
        signaledPids.push(pid);
      }
    }
  }

  return { signaledPids, forceKilledPids };
}

/**
 * Tracks all running Codex CLI subprocesses for deterministic cleanup during `before-quit`.
 */
export class ActiveProcessRegistry {
  private readonly entries = new Map<string, ActiveProcessEntry>();

  register(entry: ActiveProcessEntry): void {
    this.entries.set(entry.turnId, entry);
  }

  unregister(turnId: string): void {
    this.entries.delete(turnId);
  }

  listActive(): ActiveProcessEntry[] {
    return Array.from(this.entries.values());
  }

  async killAll(_reason: string): Promise<void> {
    const active = this.listActive();
    await Promise.all(
      active.map(async (entry) => {
        try {
          await killProcessTree(entry.pid, { turnId: entry.turnId, graceMs: 600 });
        } finally {
          this.entries.delete(entry.turnId);
        }
      }),
    );
  }
}
