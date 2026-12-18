import { randomUUID } from 'node:crypto';
import { ERROR_CODES, GUARDRAIL_H1_TIMEOUT_MS } from '@shared/constants';
import { BeeclawError } from '@shared/result';

export interface GuardrailDecisionResult {
  decision: 'allow' | 'deny';
  reason?: string;
  timedOut?: boolean;
  disconnected?: boolean;
  cancelled?: boolean;
}

export interface PendingGuardrailEntry {
  interactionId: string;
  requirementId: number;
  stageId: string;
  executionId: string;
  ruleId: string;
  ruleName: string;
  toolName: string;
  commandOrPath: string;
  createdAt: string;
  resolved: boolean;
  resolveFn: (result: GuardrailDecisionResult) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class PendingGuardrailRegistry {
  private static readonly MAX_RESOLVED_IDS = 1000;
  private readonly pending = new Map<string, PendingGuardrailEntry>();
  private readonly resolvedIds = new Set<string>();

  private recordResolvedId(interactionId: string): void {
    if (this.resolvedIds.has(interactionId)) {
      this.resolvedIds.delete(interactionId);
    } else if (this.resolvedIds.size >= PendingGuardrailRegistry.MAX_RESOLVED_IDS) {
      const oldest = this.resolvedIds.values().next().value;
      if (oldest !== undefined) {
        this.resolvedIds.delete(oldest);
      }
    }
    this.resolvedIds.add(interactionId);
  }

  register(input: {
    interactionId?: string;
    requirementId: number;
    stageId: string;
    executionId: string;
    ruleId: string;
    ruleName: string;
    toolName: string;
    commandOrPath: string;
    timeoutMs?: number;
    onTimeout?: (entry: PendingGuardrailEntry) => void;
  }): { interactionId: string; promise: Promise<GuardrailDecisionResult> } {
    const interactionId = input.interactionId ?? `grd-${randomUUID().slice(0, 8)}`;
    const timeoutMs = input.timeoutMs ?? GUARDRAIL_H1_TIMEOUT_MS;

    const promise = new Promise<GuardrailDecisionResult>((resolve) => {
      const timer = setTimeout(() => {
        const entry = this.pending.get(interactionId);
        if (!entry || entry.resolved) return;
        entry.resolved = true;
        this.pending.delete(interactionId);
        this.recordResolvedId(interactionId);
        resolve({
          decision: 'deny',
          reason: 'Guardrail Hook 审批超时（30 分钟无响应）',
          timedOut: true,
        });
        input.onTimeout?.(entry);
      }, timeoutMs);
      timer.unref?.();

      const entry: PendingGuardrailEntry = {
        interactionId,
        requirementId: input.requirementId,
        stageId: input.stageId,
        executionId: input.executionId,
        ruleId: input.ruleId,
        ruleName: input.ruleName,
        toolName: input.toolName,
        commandOrPath: input.commandOrPath,
        createdAt: new Date().toISOString(),
        resolved: false,
        resolveFn: resolve,
        timer,
      };
      this.pending.set(interactionId, entry);
    });

    return { interactionId, promise };
  }

  resolve(
    interactionId: string,
    executionId: string,
    decision: 'allow' | 'deny',
    reason?: string,
  ): void {
    const entry = this.pending.get(interactionId);
    if (!entry) {
      if (this.resolvedIds.has(interactionId)) {
        throw new BeeclawError(
          ERROR_CODES.ERR_INTERACTION_ALREADY_RESOLVED,
          'Guardrail interaction has already been resolved',
        );
      }
      throw new BeeclawError(
        ERROR_CODES.ERR_INTERACTION_ALREADY_RESOLVED,
        'Guardrail hook handle not found or expired',
      );
    }

    if (entry.executionId !== executionId) {
      throw new BeeclawError(
        ERROR_CODES.ERR_EXECUTION_LOCKED,
        'Execution ID mismatch for guardrail handle',
      );
    }

    if (entry.resolved) {
      throw new BeeclawError(
        ERROR_CODES.ERR_INTERACTION_ALREADY_RESOLVED,
        'Guardrail interaction has already been resolved',
      );
    }

    entry.resolved = true;
    clearTimeout(entry.timer);
    this.pending.delete(interactionId);
    this.recordResolvedId(interactionId);
    entry.resolveFn({
      decision,
      reason: reason?.trim() || undefined,
    });
  }

  cancelByExecution(executionId: string, reason: string): boolean {
    let cancelledAny = false;
    for (const [id, entry] of this.pending.entries()) {
      if (entry.executionId === executionId && !entry.resolved) {
        entry.resolved = true;
        clearTimeout(entry.timer);
        this.pending.delete(id);
        this.recordResolvedId(id);
        entry.resolveFn({ decision: 'deny', reason, cancelled: true });
        cancelledAny = true;
      }
    }
    return cancelledAny;
  }

  cancelByRequirement(requirementId: number, reason: string): boolean {
    let cancelledAny = false;
    for (const [id, entry] of this.pending.entries()) {
      if (entry.requirementId === requirementId && !entry.resolved) {
        entry.resolved = true;
        clearTimeout(entry.timer);
        this.pending.delete(id);
        this.recordResolvedId(id);
        entry.resolveFn({ decision: 'deny', reason, cancelled: true });
        cancelledAny = true;
      }
    }
    return cancelledAny;
  }

  cancelAll(reason: string): number {
    let count = 0;
    for (const [id, entry] of this.pending.entries()) {
      if (!entry.resolved) {
        entry.resolved = true;
        clearTimeout(entry.timer);
        this.pending.delete(id);
        this.recordResolvedId(id);
        entry.resolveFn({ decision: 'deny', reason, cancelled: true });
        count += 1;
      }
    }
    return count;
  }

  simulateDisconnect(interactionId: string): PendingGuardrailEntry | null {
    const entry = this.pending.get(interactionId);
    if (!entry || entry.resolved) return null;
    entry.resolved = true;
    clearTimeout(entry.timer);
    this.pending.delete(interactionId);
    this.recordResolvedId(interactionId);
    entry.resolveFn({
      decision: 'deny',
      reason: 'Guardrail Hook 连接意外断开，已自动拒绝执行（ERR_HOOK_DISCONNECTED）',
      disconnected: true,
    });
    return entry;
  }

  getPending(interactionId: string): PendingGuardrailEntry | null {
    return this.pending.get(interactionId) ?? null;
  }

  hasPendingForRequirement(requirementId: number): boolean {
    for (const entry of this.pending.values()) {
      if (entry.requirementId === requirementId && !entry.resolved) {
        return true;
      }
    }
    return false;
  }
}
