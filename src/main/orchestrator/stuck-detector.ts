export interface StuckEvent {
  requirementId: number;
  executionId: string;
  reasonType: 'silence_timeout' | 'consecutive_command_failures' | 'state_loop';
  reasonMessage: string;
}

interface TrackedExecution {
  requirementId: number;
  executionId: string;
  stuckMinutes: number;
  lastActivityAtMs: number;
  suspendedInH1: boolean;
  recentCommands: Array<{ normalizedCmd: string; exitCode: number }>;
  recentErrorSignatures: string[];
  triggered: boolean;
}

function normalizeCommand(cmd: string): string {
  return cmd.trim().replace(/\s+/g, ' ');
}

export class StuckDetector {
  private readonly tracked = new Map<string, TrackedExecution>();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly onStuck: (event: StuckEvent) => void,
    private readonly checkIntervalMs = 15_000,
  ) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      this.checkNow();
    }, this.checkIntervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.tracked.clear();
  }

  register(
    executionId: string,
    requirementId: number,
    stuckMinutes: number,
    nowMs = Date.now(),
  ): void {
    this.tracked.set(executionId, {
      requirementId,
      executionId,
      stuckMinutes,
      lastActivityAtMs: nowMs,
      suspendedInH1: false,
      recentCommands: [],
      recentErrorSignatures: [],
      triggered: false,
    });
  }

  unregister(executionId: string): void {
    this.tracked.delete(executionId);
  }

  setSuspendedH1(executionId: string, suspended: boolean, nowMs = Date.now()): void {
    const entry = this.tracked.get(executionId);
    if (!entry) return;
    entry.suspendedInH1 = suspended;
    if (!suspended) {
      entry.lastActivityAtMs = nowMs;
    }
  }

  recordActivity(executionId: string, nowMs = Date.now()): void {
    const entry = this.tracked.get(executionId);
    if (!entry) return;
    entry.lastActivityAtMs = nowMs;
  }

  recordCommandCompleted(
    executionId: string,
    command: string,
    exitCode: number,
    nowMs = Date.now(),
  ): void {
    const entry = this.tracked.get(executionId);
    if (!entry || entry.triggered) return;
    entry.lastActivityAtMs = nowMs;

    const normalizedCmd = normalizeCommand(command);
    entry.recentCommands.push({ normalizedCmd, exitCode });
    if (entry.recentCommands.length > 3) {
      entry.recentCommands.shift();
    }

    if (
      entry.recentCommands.length === 3 &&
      entry.recentCommands.every(
        (c) => c.exitCode !== 0 && c.normalizedCmd === normalizedCmd,
      )
    ) {
      entry.triggered = true;
      this.onStuck({
        requirementId: entry.requirementId,
        executionId: entry.executionId,
        reasonType: 'consecutive_command_failures',
        reasonMessage: `同一命令连续失败 3 次: ${normalizedCmd}`,
      });
    }
  }

  recordErrorSignature(
    executionId: string,
    signature: string,
    nowMs = Date.now(),
  ): void {
    const entry = this.tracked.get(executionId);
    if (!entry || entry.triggered) return;
    entry.lastActivityAtMs = nowMs;

    const clean = signature.trim();
    if (!clean) return;
    entry.recentErrorSignatures.push(clean);
    if (entry.recentErrorSignatures.length > 3) {
      entry.recentErrorSignatures.shift();
    }

    if (
      entry.recentErrorSignatures.length === 3 &&
      entry.recentErrorSignatures.every((s) => s === clean)
    ) {
      entry.triggered = true;
      this.onStuck({
        requirementId: entry.requirementId,
        executionId: entry.executionId,
        reasonType: 'state_loop',
        reasonMessage: `检测到状态循环（连续 3 次相同错误）：${clean}`,
      });
    }
  }

  checkNow(nowMs = Date.now()): void {
    for (const entry of this.tracked.values()) {
      if (entry.triggered || entry.suspendedInH1) continue;
      const thresholdMs = entry.stuckMinutes * 60_000;
      if (nowMs - entry.lastActivityAtMs >= thresholdMs) {
        entry.triggered = true;
        this.onStuck({
          requirementId: entry.requirementId,
          executionId: entry.executionId,
          reasonType: 'silence_timeout',
          reasonMessage: `已超过 ${entry.stuckMinutes} 分钟无输出`,
        });
      }
    }
  }
}
