import { ERROR_CODES, formatRoleWithAssignee } from '@shared/constants';
import type {
  DraftImage,
  MessageDto,
  RequirementCardDto,
  RoleSnapshot,
  StageInputSource,
} from '@shared/domain';
import { BeeclawError } from '@shared/result';
import { withTransaction, type SqliteDatabase } from '@main/db/database';
import type { RequirementRepository } from '@main/db/repositories/requirement-repository';
import type { RoleRepository } from '@main/db/repositories/role-repository';
import type { StageRepository } from '@main/db/repositories/stage-repository';
import type { SessionRepository } from '@main/db/repositories/session-repository';
import type { StageOutboxRepository } from '@main/db/repositories/stage-outbox-repository';
import { pickRoleAssignee } from './nickname-picker';
import type { SessionCardPublisher } from './session-card-publisher';
import { assertTransitionAllowed } from './state-machine';

export interface DirectActionInput {
  projectId: string;
  sessionId: string;
  requirementId: number;
  actionType: 'rework' | 'retry_hint';
  message: string;
  targetRoleId?: string;
  forceReadonly?: boolean;
  images?: DraftImage[];
}

export interface DirectServiceHooks {
  onRequirementUpdated?: (req: RequirementCardDto) => void;
  onMessageCreated?: (sessionId: string, msg: MessageDto) => void;
  onStageQueued?: (req: RequirementCardDto) => void;
  onScheduleRequested?: (projectId: string) => void;
}

export class DirectService {
  private hooks: DirectServiceHooks = {};

  constructor(
    private readonly db: SqliteDatabase,
    private readonly reqRepo: RequirementRepository,
    private readonly stageRepo: StageRepository,
    private readonly roleRepo: RoleRepository,
    private readonly sessionRepo: SessionRepository,
    private readonly outboxRepo?: StageOutboxRepository,
    private readonly cardPublisher?: SessionCardPublisher,
  ) {}

  setHooks(hooks: DirectServiceHooks): void {
    this.hooks = hooks;
  }

  sendDirectToRequirement(input: DirectActionInput): RequirementCardDto {
    const { updatedReq, noticeMsg } = withTransaction<{
      updatedReq: RequirementCardDto | null;
      noticeMsg: MessageDto | null;
    }>(this.db, () => {
      const req = this.reqRepo.getByIdUnsafe(input.requirementId);
      if (!req) {
        throw new BeeclawError(
          ERROR_CODES.ERR_REQUIREMENT_NOT_FOUND,
          `Requirement #${input.requirementId} not found`,
        );
      }
      if (req.projectId !== input.projectId || req.sessionId !== input.sessionId) {
        throw new BeeclawError(
          ERROR_CODES.ERR_CROSS_SESSION_FORBIDDEN,
          'Cannot send direct instruction to a requirement in another project or session',
        );
      }

      if (req.activeExecutionId !== null) {
        throw new BeeclawError(
          ERROR_CODES.ERR_EXECUTION_LOCKED,
          'Requirement currently has a locked active execution',
        );
      }

      if (input.actionType === 'rework' && req.status !== 'review') {
        throw new BeeclawError(
          ERROR_CODES.ERR_INVALID_STATE_TRANSITION,
          `Rework is only allowed in review state (current: ${req.status})`,
        );
      }
      if (
        input.actionType === 'retry_hint' &&
        req.status !== 'blocked' &&
        req.status !== 'failed'
      ) {
        throw new BeeclawError(
          ERROR_CODES.ERR_INVALID_STATE_TRANSITION,
          `Retry hint is only allowed in blocked or failed state (current: ${req.status})`,
        );
      }

      assertTransitionAllowed(req.status, 'queued', {
        fromInteractionType: req.pendingInteractionType,
      });

      const stages = this.stageRepo.listByRequirement(req.id);
      const currentStage = req.currentStageId
        ? stages.find((s) => s.id === req.currentStageId)
        : stages[stages.length - 1];
      if (!currentStage) {
        throw new BeeclawError(
          ERROR_CODES.ERR_STAGE_NOT_RUNNING,
          `No current stage found for requirement #${req.id}`,
        );
      }

      const targetRoleId = input.targetRoleId ?? req.currentRoleId;
      const resolvedRole = this.roleRepo.getById(targetRoleId);
      const targetAccessMode =
        resolvedRole?.accessMode ??
        (targetRoleId === currentStage.roleId ? currentStage.roleSnapshot.accessMode : 'write');

      if (
        input.actionType === 'rework' &&
        targetAccessMode === 'read-only' &&
        !input.forceReadonly
      ) {
        throw new BeeclawError(
          ERROR_CODES.ERR_READONLY_ROLE_REWORK,
          '目标角色为只读权限，默认不可直接接收返工改代码指令，请选择可写角色或显式确认。',
          { targetRoleId },
        );
      }

      const inputSource: StageInputSource =
        input.actionType === 'rework' ? 'direct_rework' : 'direct_retry_hint';
      const minOrder = this.reqRepo.getMinQueueOrder(req.projectId);
      const now = new Date().toISOString();

      let targetStageId = currentStage.id;
      let targetRoleName = currentStage.roleSnapshot.roleName;
      let targetAssignee = currentStage.roleSnapshot.assignee;
      const label =
        input.actionType === 'rework'
          ? '来自你直达（返工）'
          : '来自你直达（纠偏重试）';

      if (targetRoleId === currentStage.roleId) {
        // Keep stage.promptSummary immutable; deliver incremental instruction via stage_outbox.
        this.stageRepo.updateStage(currentStage.id, {
          status: 'queued',
          inputSource,
        });
        this.outboxRepo?.enqueue({
          projectId: req.projectId,
          sessionId: req.sessionId,
          requirementId: req.id,
          stageId: currentStage.id,
          kind: input.actionType === 'rework' ? 'direct_rework' : 'direct_retry_hint',
          contentText: input.message,
          attachments:
            input.images && input.images.length > 0
              ? { images: input.images, files: [], pastes: [] }
              : null,
        });
      } else {
        this.stageRepo.updateStage(currentStage.id, {
          status: 'returned',
          endedAt: now,
        });

        const baseSnapshot: RoleSnapshot = resolvedRole
          ? {
              roleId: resolvedRole.id,
              roleName: resolvedRole.name,
              assignee: pickRoleAssignee(this.reqRepo, req.projectId, resolvedRole),
              engine: resolvedRole.engine,
              model: resolvedRole.model,
              reasoningEffort: resolvedRole.reasoningEffort,
              accessMode: resolvedRole.accessMode,
              guideMarkdown: resolvedRole.guideMarkdown,
              flowMode: resolvedRole.flowMode,
              concurrencyLimit: resolvedRole.concurrencyLimit,
              deliverableFormat: resolvedRole.deliverableFormat,
            }
          : {
              ...currentStage.roleSnapshot,
              roleId: targetRoleId,
              assignee: '',
            };

        const newStage = this.stageRepo.createStage({
          requirementId: req.id,
          stageIndex: stages.length,
          roleId: baseSnapshot.roleId,
          roleSnapshot: baseSnapshot,
          status: 'queued',
          inputSource,
          promptSummary: `[${label}] ${input.message}`,
        });

        targetStageId = newStage.id;
        targetRoleName = baseSnapshot.roleName;
        targetAssignee = baseSnapshot.assignee;
        if (input.images && input.images.length > 0) {
          this.outboxRepo?.enqueue({
            projectId: req.projectId,
            sessionId: req.sessionId,
            requirementId: req.id,
            stageId: newStage.id,
            kind: 'direct_rework',
            contentText: '随附返工截图',
            attachments: { images: input.images, files: [], pastes: [] },
          });
        }
      }

      const targetPipelineNodeId =
        req.pipeline?.nodes.find((n) => n.roleId === targetRoleId && n.enabled)?.nodeId ??
        req.currentNodeId;

      this.stageRepo.insertWorkerEvent({
        requirementId: req.id,
        stageId: targetStageId,
        eventType: 'direct_input',
        payload: {
          source: inputSource,
          label,
          message: input.message,
          images: input.images ?? [],
        },
      });

      const roleTag = formatRoleWithAssignee(targetRoleName, targetAssignee);
      const summaryText = `${label}：${input.message}`;

      const nextUpdatedReq = this.reqRepo.updateFields(req.id, {
        status: 'queued',
        reviewKind: null,
        currentStageId: targetStageId,
        currentRoleId: targetRoleId,
        currentNodeId: targetPipelineNodeId,
        priorityTier: 0,
        queueOrder: minOrder - 1,
        autoRelayHops: 0,
        activeExecutionId: null,
        pendingInteractionId: null,
        pendingInteractionType: null,
        lastReportSummary: summaryText,
        statusSubInfo: `${label}，已插队首等待调度`,
      });

      const actionWord = input.actionType === 'rework' ? '返工' : '纠偏重试';
      const nextNoticeMsg = this.sessionRepo.insertMessage({
        sessionId: req.sessionId,
        kind: 'system_notice',
        contentText: `⚡ 已直达 #${req.id} [${roleTag}] ${actionWord}：${input.message}`,
      });
      return { updatedReq: nextUpdatedReq, noticeMsg: nextNoticeMsg };
    });

    if (updatedReq) {
      if (input.actionType === 'rework') {
        this.cardPublisher?.resolveStageDelivery({
          sessionId: updatedReq.sessionId,
          requirementId: updatedReq.id,
          status: 'rework_requested',
          resolvedSummary: input.message,
        });
      } else {
        this.cardPublisher?.resolveBlockedAlert({
          sessionId: updatedReq.sessionId,
          requirementId: updatedReq.id,
          status: 'retried',
          retryHint: input.message,
        });
      }
      this.hooks.onStageQueued?.(updatedReq);
      this.hooks.onRequirementUpdated?.(updatedReq);
    }
    if (noticeMsg) {
      this.hooks.onMessageCreated?.(input.sessionId, noticeMsg);
    }
    this.hooks.onScheduleRequested?.(input.projectId);

    return updatedReq!;
  }
}
