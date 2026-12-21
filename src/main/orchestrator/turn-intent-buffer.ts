import type {
  DecisionOption,
  EffectiveDeliveryMode,
  ReviewFinding,
  ReviewVerdict,
  StageDiagnosis,
  StageOutcome,
} from '@shared/domain';

export type BufferedWorkerIntent =
  | {
      kind: 'ask_decision';
      interactionId: string;
      question: string;
      context: string;
      options: DecisionOption[];
      recordedAt: number;
    }
  | {
      kind: 'request_write_access';
      interactionId: string;
      paths: string[];
      reason: string;
      scope: 'stage' | 'project';
      recordedAt: number;
    }
  | {
      kind: 'checkpoint_diagnosis';
      diagnosis: StageDiagnosis;
      recordedAt: number;
    }
  | {
      kind: 'report_stage';
      turnId: string;
      summary: string;
      outcome: StageOutcome;
      verdict: ReviewVerdict | null;
      findings: ReviewFinding[];
      filesTouched: string[];
      testsPassed: boolean | null;
      testCommand: string | null;
      testSuggestion: string | null;
      blocked: boolean;
      notes: string | null;
      documentTitle: string | null;
      documentPath: string | null;
      deliveryMode?: EffectiveDeliveryMode;
      hasDocument?: boolean;
      recordedAt: number;
    };

/**
 * 进程内 Worker 轮次终结意图缓冲区：
 * MCP 工具调用仅暂存状态与结果，严格推迟到子进程退出之后再由 Scheduler 原子落库与释放槽位，
 * 从根本上消除 thread-store conflict 与同轮越权后继调用。
 */
export class TurnIntentBuffer {
  private readonly activeTurns = new Set<string>();
  private readonly intents = new Map<string, BufferedWorkerIntent>();
  private readonly onIntentRecordedCallbacks = new Map<string, () => void>();

  beginTurn(executionId: string, onTerminalIntent?: () => void): void {
    this.activeTurns.add(executionId);
    this.intents.delete(executionId);
    if (onTerminalIntent) {
      this.onIntentRecordedCallbacks.set(executionId, onTerminalIntent);
    }
  }

  isTurnActive(executionId: string | null | undefined): executionId is string {
    return Boolean(executionId && this.activeTurns.has(executionId));
  }

  hasTerminalIntent(executionId: string | null | undefined): boolean {
    if (!executionId) return false;
    return this.intents.has(executionId);
  }

  getIntent(executionId: string): BufferedWorkerIntent | undefined {
    return this.intents.get(executionId);
  }

  recordIntent(executionId: string, intent: BufferedWorkerIntent): void {
    if (!this.activeTurns.has(executionId)) return;
    this.intents.set(executionId, intent);
    const cb = this.onIntentRecordedCallbacks.get(executionId);
    if (cb) {
      this.onIntentRecordedCallbacks.delete(executionId);
      cb();
    }
  }

  consumeIntent(executionId: string): BufferedWorkerIntent | undefined {
    const found = this.intents.get(executionId);
    this.intents.delete(executionId);
    this.activeTurns.delete(executionId);
    this.onIntentRecordedCallbacks.delete(executionId);
    return found;
  }

  clearTurn(executionId: string): void {
    this.intents.delete(executionId);
    this.activeTurns.delete(executionId);
    this.onIntentRecordedCallbacks.delete(executionId);
  }
}
