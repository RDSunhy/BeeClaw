import type { WorkerEventDto } from '@shared/domain';
import {
  IPC_EVENTS,
  type GuardrailPendingEvent,
  type MessageUpsertedEvent,
  type NavigateToRequirementEvent,
  type ProjectBranchChangedEvent,
  type RequirementUpdatedEvent,
  type RouterStreamEvent,
  type SystemBannerChangedEvent,
  type UpdaterStateEvent,
  type WorkerEventsBatchEvent,
} from '@shared/ipc';

export interface EventTargetLike {
  isDestroyed(): boolean;
  send(channel: string, payload: unknown): void;
}

export class IpcEventBus {
  private readonly targets = new Set<EventTargetLike>();
  private readonly workerBatchQueues = new Map<string, WorkerEventsBatchEvent>();
  private workerBatchTimer: ReturnType<typeof setTimeout> | null = null;

  registerTarget(target: EventTargetLike): () => void {
    this.targets.add(target);
    return () => {
      this.targets.delete(target);
    };
  }

  private emit(channel: string, payload: unknown): void {
    for (const target of this.targets) {
      if (!target.isDestroyed()) {
        target.send(channel, payload);
      }
    }
  }

  emitRouterStream(ev: RouterStreamEvent): void {
    this.emit(IPC_EVENTS.ROUTER_STREAM, ev);
  }

  emitRequirementUpdated(ev: RequirementUpdatedEvent): void {
    this.emit(IPC_EVENTS.REQUIREMENT_UPDATED, ev);
  }

  enqueueWorkerEvent(
    projectId: string,
    sessionId: string,
    requirementId: number,
    stageId: string,
    event: WorkerEventDto,
  ): void {
    const key = `${projectId}:${sessionId}:${requirementId}:${stageId}`;
    const existing = this.workerBatchQueues.get(key);
    if (existing) {
      existing.events.push(event);
      if (existing.events.length >= 20) {
        this.flushWorkerBatches();
        return;
      }
    } else {
      this.workerBatchQueues.set(key, {
        projectId,
        sessionId,
        requirementId,
        stageId,
        events: [event],
      });
    }

    if (!this.workerBatchTimer) {
      this.workerBatchTimer = setTimeout(() => {
        this.flushWorkerBatches();
      }, 50);
      this.workerBatchTimer.unref?.();
    }
  }

  flushWorkerBatches(): void {
    if (this.workerBatchTimer) {
      clearTimeout(this.workerBatchTimer);
      this.workerBatchTimer = null;
    }
    if (this.workerBatchQueues.size === 0) return;
    const batches = Array.from(this.workerBatchQueues.values());
    this.workerBatchQueues.clear();
    for (const batch of batches) {
      this.emit(IPC_EVENTS.WORKER_EVENTS_BATCH, batch);
    }
  }

  emitGuardrailPending(ev: GuardrailPendingEvent): void {
    this.emit(IPC_EVENTS.GUARDRAIL_PENDING, ev);
  }

  emitProjectBranchChanged(ev: ProjectBranchChangedEvent): void {
    this.emit(IPC_EVENTS.PROJECT_BRANCH_CHANGED, ev);
  }

  emitUpdaterState(ev: UpdaterStateEvent): void {
    this.emit(IPC_EVENTS.UPDATER_STATE, ev);
  }

  emitNavigateToRequirement(ev: NavigateToRequirementEvent): void {
    this.emit(IPC_EVENTS.NAVIGATE_TO_REQUIREMENT, ev);
  }

  emitSystemBannerChanged(ev: SystemBannerChangedEvent): void {
    this.emit(IPC_EVENTS.SYSTEM_BANNER_CHANGED, ev);
  }

  emitMessageUpserted(ev: MessageUpsertedEvent): void {
    this.emit(IPC_EVENTS.MESSAGE_UPSERTED, ev);
  }
}
