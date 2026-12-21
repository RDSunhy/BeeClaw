import { createHash } from 'node:crypto';
import { ENGINE_LABELS, ERROR_CODES } from '@shared/constants';
import type {
  ConfirmCardPayload,
  MemoryCardPayload,
  MessageDto,
  NextOwner,
  PipelineNodeSpec,
  PipelineTemplateId,
  PlannedRequirementSpec,
  RequirementCardDto,
  RoleSnapshot,
  WorkspaceMode,
} from '@shared/domain';
import {
  AskUserConfirmInputSchema,
  CreateRequirementInputSchema,
  MCP_TOOL_NAMES,
  QuerySessionTasksInputSchema,
  SendToRequirementInputSchema,
  SuggestMemoryInputSchema,
  canonicalizeJson,
} from '@shared/mcp';
import { BeeclawError } from '@shared/result';
import { withTransaction, type SqliteDatabase } from '@main/db/database';
import type { AppSettingsRepository } from '@main/db/repositories/app-settings-repository';
import type { McpIdempotencyRepository } from '@main/db/repositories/mcp-idempotency-repository';
import type { ProjectRepository } from '@main/db/repositories/project-repository';
import type { RequirementRepository } from '@main/db/repositories/requirement-repository';
import type { RoleRepository } from '@main/db/repositories/role-repository';
import type { SessionRepository } from '@main/db/repositories/session-repository';
import type { StageOutboxRepository } from '@main/db/repositories/stage-outbox-repository';
import type { StageRepository } from '@main/db/repositories/stage-repository';
import { pickRoleAssignee } from '@main/orchestrator/nickname-picker';
import { buildPipelineSpec } from '@main/orchestrator/pipeline-engine';
import { assertTransitionAllowed } from '@main/orchestrator/state-machine';

function sha256(value: unknown): string {
  return createHash('sha256').update(canonicalizeJson(value)).digest('hex');
}

export interface RouterToolsHooks {
  onRequirementUpdated?: (req: RequirementCardDto) => void;
  onMessageCreated?: (sessionId: string, msg: MessageDto) => void;
  onMessageUpdated?: (sessionId: string, msg: MessageDto) => void;
  onScheduleRequested?: (projectId: string) => void;
  onCancelActiveExecution?: (reqId: number, reason: string) => Promise<void>;
}

export class RouterToolsService {
  private hooks: RouterToolsHooks = {};
  private outboxRepo: StageOutboxRepository | null = null;

  constructor(
    private readonly db: SqliteDatabase,
    private readonly settingsRepo: AppSettingsRepository,
    private readonly projectRepo: ProjectRepository,
    private readonly roleRepo: RoleRepository,
    private readonly sessionRepo: SessionRepository,
    private readonly reqRepo: RequirementRepository,
    private readonly stageRepo: StageRepository,
    private readonly idemRepo: McpIdempotencyRepository,
  ) {}

  setHooks(hooks: RouterToolsHooks): void {
    this.hooks = hooks;
  }

  setOutboxRepository(outboxRepo: StageOutboxRepository): void {
    this.outboxRepo = outboxRepo;
  }

  querySessionTasks(
    sessionId: string,
    rawArgs: unknown,
    explicitSessionCheck?: string,
  ): Array<{
    requirementId: number;
    title: string;
    status: string;
    roleName: string;
    assignee: string;
    lastReportSummary: string;
    reusable: boolean;
    nextOwner: NextOwner;
    pipelineTemplateId: PipelineTemplateId | null;
    currentNodeId: string | null;
  }> {
    QuerySessionTasksInputSchema.parse(rawArgs ?? {});
    if (explicitSessionCheck && explicitSessionCheck !== sessionId) {
      throw new BeeclawError(
        ERROR_CODES.ERR_CROSS_SESSION_FORBIDDEN,
        'Router cannot query tasks from another session',
      );
    }
    const session = this.sessionRepo.getByIdUnsafe(sessionId);
    if (!session) {
      throw new BeeclawError(ERROR_CODES.ERR_SESSION_NOT_FOUND, `Session not found: ${sessionId}`);
    }
    const items = this.reqRepo.listBySession(session.projectId, session.id);
    return items.map((req) => ({
      requirementId: req.id,
      title: req.title,
      status: req.status,
      roleName: req.roleName,
      assignee: req.assignee,
      lastReportSummary: req.lastReportSummary,
      reusable: req.status !== 'completed' && req.status !== 'stopped',
      nextOwner: req.nextOwner,
      pipelineTemplateId: req.pipelineTemplateId,
      currentNodeId: req.currentNodeId,
    }));
  }

  private resolvePlannedWorkspaceModes(
    projectId: string,
    defaultWorkspaceMode: WorkspaceMode,
    items: Array<{
      draftKey: string;
      steps: PipelineNodeSpec[];
      targetRequirementId?: number;
    }>,
  ): Map<string, { workspaceMode: WorkspaceMode; workspaceConflictHint?: string }> {
    const existingHolder = this.reqRepo.findActiveDirectWriteOccupant(projectId, {
      includeQueued: true,
    });
    let activeDirectHolderLabel: string | null = existingHolder
      ? `#${existingHolder.id}`
      : null;

    const map = new Map<string, { workspaceMode: WorkspaceMode; workspaceConflictHint?: string }>();
    for (const item of items) {
      if (item.targetRequirementId) {
        map.set(item.draftKey, { workspaceMode: defaultWorkspaceMode });
        continue;
      }
      const isWritable = item.steps.some((s) => s.enabled && s.accessMode === 'write');
      if (!isWritable) {
        map.set(item.draftKey, { workspaceMode: defaultWorkspaceMode });
        continue;
      }
      if (defaultWorkspaceMode === 'direct') {
        if (activeDirectHolderLabel) {
          map.set(item.draftKey, {
            workspaceMode: 'worktree',
            workspaceConflictHint: existingHolder
              ? `主工作区正由 ${activeDirectHolderLabel} 占用，本需求将使用独立 Worktree 并行推进`
              : '同批前序直改需求将占用主工作区，本需求将使用独立 Worktree 并行推进',
          });
        } else {
          map.set(item.draftKey, { workspaceMode: 'direct' });
          activeDirectHolderLabel = item.draftKey;
        }
      } else {
        map.set(item.draftKey, { workspaceMode: 'worktree' });
      }
    }
    return map;
  }

  createRequirement(
    sessionId: string,
    rawArgs: unknown,
  ): {
    requirementId: number;
    branchName: string;
    roleName: string;
    assignee: string;
    engineLabel: string;
    duplicate: boolean;
    pendingConfirm?: boolean;
    cardMessageId?: string;
    nextStep?: string;
  } {
    const parsed = CreateRequirementInputSchema.parse(rawArgs);
    const payloadHash = sha256({
      title: parsed.title,
      targetRoleId: parsed.targetRoleId,
      prompt: parsed.prompt,
      summary: parsed.summary,
      attachments: parsed.attachments ?? [],
      templateId: parsed.templateId ?? null,
      roleIds: parsed.roleIds ?? [],
      acceptanceCriteria: parsed.acceptanceCriteria ?? [],
      deliveryLevel: parsed.deliveryLevel ?? 'auto',
    });

    let createdReq: RequirementCardDto | null = null;
    let projectIdToSchedule: string | null = null;
    let insertedConfirmMsg: MessageDto | null = null;
    let staledConfirmMsgs: MessageDto[] = [];

    const result = withTransaction(this.db, () => {
      const existing = this.idemRepo.find(
        'session',
        sessionId,
        MCP_TOOL_NAMES.CREATE_REQUIREMENT,
        parsed.requestId,
      );
      if (existing) {
        if (existing.payloadSha256 !== payloadHash) {
          throw new BeeclawError(
            ERROR_CODES.ERR_DUPLICATE_REQUEST,
            'Duplicate requestId with mismatched payload for create_requirement',
          );
        }
        const cached = JSON.parse(existing.responseJson) as {
          requirementId: number;
          branchName: string;
          roleName: string;
          assignee: string;
          engineLabel: string;
          pendingConfirm?: boolean;
          cardMessageId?: string;
        };
        return { ...cached, duplicate: true };
      }

      const session = this.sessionRepo.getByIdUnsafe(sessionId);
      if (!session) {
        throw new BeeclawError(ERROR_CODES.ERR_SESSION_NOT_FOUND, `Session not found: ${sessionId}`);
      }

      const project = this.projectRepo.getById(session.projectId);
      if (!project) {
        throw new BeeclawError(ERROR_CODES.ERR_PROJECT_NOT_FOUND, 'Project not found');
      }

      const enabledRoles = this.roleRepo
        .listByIds(project.enabledRoleIds)
        .filter((r) => r.enabled);
      if (enabledRoles.length === 0) {
        throw new BeeclawError(
          ERROR_CODES.ERR_NO_ENABLED_ROLES,
          '当前项目没有可用角色，请先在「设置 · 角色库」启用角色并在项目中勾选。',
        );
      }

      const role = enabledRoles.find(
        (r) => r.id === parsed.targetRoleId || r.name === parsed.targetRoleId,
      );
      if (!role) {
        throw new BeeclawError(
          ERROR_CODES.ERR_NO_ENABLED_ROLES,
          `目标角色不可用或未在当前项目启用: ${parsed.targetRoleId}`,
        );
      }

      let pipeline;
      if (parsed.templateId || (parsed.roleIds && parsed.roleIds.length > 0)) {
        pipeline = buildPipelineSpec({
          templateId: parsed.templateId,
          enabledRoles,
          explicitRoleIds: parsed.roleIds,
          primaryRoleId: role.id,
          deliveryLevel: parsed.deliveryLevel,
        });
      } else if (role.id === 'role-dev') {
        const relayRole =
          enabledRoles.find((r) => r.id === 'role-test' || r.name === '测试') ??
          enabledRoles.find(
            (r) => r.id === 'role-review' || r.name.includes('审核') || r.name.includes('审查'),
          );
        pipeline = buildPipelineSpec({
          templateId: relayRole ? 'quick_dev' : 'custom',
          enabledRoles,
          explicitRoleIds: relayRole ? [role.id, relayRole.id] : [role.id],
          primaryRoleId: role.id,
          deliveryLevel: parsed.deliveryLevel,
        });
      } else {
        pipeline = buildPipelineSpec({
          templateId: role.accessMode === 'read-only' ? 'analysis_only' : 'custom',
          enabledRoles,
          explicitRoleIds: [role.id],
          primaryRoleId: role.id,
          deliveryLevel: parsed.deliveryLevel,
        });
      }

      const latestUserMsg = this.sessionRepo.getLatestUserMessage(session.id);
      const settings = this.settingsRepo.getAll();

      // D73 / V11-01: Hard intercept in always-confirm mode; convert direct dispatch into pending CARD-02.
      if (settings.dispatchConfirmMode === 'always') {
        const wsModes = this.resolvePlannedWorkspaceModes(
          project.id,
          project.defaultWorkspaceMode,
          [{ draftKey: 'plan-1', steps: pipeline.nodes }],
        );
        const wsInfo = wsModes.get('plan-1');
        const plannedSpec: PlannedRequirementSpec = {
          draftKey: 'plan-1',
          title: parsed.title,
          templateId: pipeline.templateId,
          steps: pipeline.nodes,
          initialBrief: parsed.prompt,
          acceptanceCriteria: parsed.acceptanceCriteria ?? [],
          workspaceMode: wsInfo?.workspaceMode ?? project.defaultWorkspaceMode,
          deliveryLevel: pipeline.deliveryLevel,
          ...(wsInfo?.workspaceConflictHint
            ? { workspaceConflictHint: wsInfo.workspaceConflictHint }
            : {}),
        };

        staledConfirmMsgs = this.sessionRepo.markStaleConfirmCards(sessionId);
        const summaryText = parsed.summary.trim() || `请确认执行需求：「${parsed.title}」`;
        const cardPayload: ConfirmCardPayload = {
          cardVersion: 1,
          confirmType: 'intent',
          sourceMessageId: latestUserMsg?.id ?? 'msg-unknown',
          summary: summaryText,
          rationale: '当前已开启「派单前流程确认」，请核对工作区模式与阶段后确认执行。',
          plannedRequirements: [plannedSpec],
          status: 'pending',
        };
        insertedConfirmMsg = this.sessionRepo.insertMessage({
          sessionId,
          kind: 'confirm',
          contentText: summaryText,
          cardPayload,
        });

        const interceptResponse = {
          requirementId: 0,
          branchName: '',
          roleName: role.name,
          assignee: '',
          engineLabel: ENGINE_LABELS[role.engine],
          pendingConfirm: true,
          cardMessageId: insertedConfirmMsg.id,
          nextStep:
            '当前开启了派单前流程确认（always），主进程已拦截直接建单并生成 CARD-02 确认卡片，请简短提示开发者在卡片确认并立刻结束本轮。',
        };
        this.idemRepo.record({
          scopeType: 'session',
          scopeId: sessionId,
          toolName: MCP_TOOL_NAMES.CREATE_REQUIREMENT,
          idempotencyKey: parsed.requestId,
          payloadSha256: payloadHash,
          status: 'completed',
          responseJson: JSON.stringify(interceptResponse),
        });
        return { ...interceptResponse, duplicate: false };
      }

      const firstNode = pipeline.nodes.find((n) => n.enabled) ?? pipeline.nodes[0];
      const firstRole =
        (firstNode && enabledRoles.find((r) => r.id === firstNode.roleId)) ?? role;

      const assignee = pickRoleAssignee(this.reqRepo, project.id, firstRole);
      const roleSnapshot: RoleSnapshot = {
        roleId: firstRole.id,
        roleName: firstRole.name,
        assignee,
        engine: firstRole.engine,
        model: firstRole.model,
        reasoningEffort: firstRole.reasoningEffort,
        accessMode: firstRole.accessMode,
        guideMarkdown: firstRole.guideMarkdown,
        flowMode: firstRole.flowMode,
        concurrencyLimit: firstRole.concurrencyLimit,
        deliverableFormat: firstRole.deliverableFormat,
      };

      const mergedPasteText = latestUserMsg?.attachments?.pastes?.length
        ? latestUserMsg.attachments.pastes.map((p) => p.content).join('\n\n')
        : '';
      const sourceUserText = [latestUserMsg?.contentText ?? '', mergedPasteText]
        .filter(Boolean)
        .join('\n\n');

      const promptSummary =
        parsed.acceptanceCriteria && parsed.acceptanceCriteria.length > 0
          ? `${parsed.prompt}\n\n[验收标准]\n${parsed.acceptanceCriteria
              .map((c, idx) => `${idx + 1}. ${c}`)
              .join('\n')}`
          : parsed.prompt;

      const wsModes = this.resolvePlannedWorkspaceModes(
        project.id,
        project.defaultWorkspaceMode,
        [{ draftKey: 'direct-1', steps: pipeline.nodes }],
      );
      const resolvedWorkspaceMode =
        wsModes.get('direct-1')?.workspaceMode ?? project.defaultWorkspaceMode;

      const req = this.reqRepo.createWithFirstStage({
        projectId: project.id,
        sessionId: session.id,
        title: parsed.title,
        roleSnapshot,
        promptSummary,
        inputSource: 'router_dispatch',
        baseBranch: project.baseBranch,
        sourceMessageId: latestUserMsg?.id ?? null,
        sourceUserText,
        pipelineTemplateId: pipeline.templateId,
        pipeline,
        currentNodeId: firstNode?.nodeId ?? null,
        workspaceMode: resolvedWorkspaceMode,
      });

      const slug = parsed.title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 24) || 'task';
      const branchName =
        resolvedWorkspaceMode === 'worktree'
          ? project.branchTemplate.replace('{id}', String(req.id)).replace('{slug}', slug)
          : null;

      createdReq = this.reqRepo.updateFields(req.id, {
        branchName,
        lastReportSummary: parsed.summary || `已分派给 ${firstRole.name}`,
      });

      this.stageRepo.insertWorkerEvent({
        requirementId: req.id,
        stageId: req.currentStageId!,
        eventType: 'direct_input',
        payload: {
          source: 'router_dispatch',
          message: parsed.prompt,
          attachments: parsed.attachments ?? [],
        },
      });

      const response = {
        requirementId: req.id,
        branchName: branchName ?? '',
        roleName: firstRole.name,
        assignee,
        engineLabel: ENGINE_LABELS[firstRole.engine],
        nextStep:
          '需求已异步加入后台调度队列，请立刻向开发者简明说明已创建的 #id 与承接角色并结束本轮，等待系统异步回报（严禁轮询 query_session_tasks）。',
      };

      this.idemRepo.record({
        scopeType: 'session',
        scopeId: sessionId,
        toolName: MCP_TOOL_NAMES.CREATE_REQUIREMENT,
        idempotencyKey: parsed.requestId,
        payloadSha256: payloadHash,
        status: 'completed',
        responseJson: JSON.stringify(response),
      });

      projectIdToSchedule = project.id;
      return { ...response, duplicate: false };
    });

    for (const stale of staledConfirmMsgs) {
      this.hooks.onMessageUpdated?.(sessionId, stale);
    }
    if (insertedConfirmMsg) {
      this.hooks.onMessageCreated?.(sessionId, insertedConfirmMsg);
    }
    if (createdReq) {
      this.hooks.onRequirementUpdated?.(createdReq);
    }
    if (projectIdToSchedule) {
      this.hooks.onScheduleRequested?.(projectIdToSchedule);
    }

    return result;
  }

  sendToRequirement(
    sessionId: string,
    rawArgs: unknown,
  ): {
    requirementId: number;
    action: 'followup' | 'handoff' | 'deliver_final' | 'block';
    status: string;
    duplicate: boolean;
    nextStep?: string;
  } {
    const parsed = SendToRequirementInputSchema.parse(rawArgs);
    const idempotencyKey = `${parsed.requirementId}:${parsed.requestId}`;
    const payloadHash = sha256({
      requirementId: parsed.requirementId,
      action: parsed.action,
      targetRoleId: parsed.targetRoleId ?? null,
      message: parsed.message,
    });

    let updatedReq: RequirementCardDto | null = null;
    let scheduleProjectId: string | null = null;
    let relayLimitError: BeeclawError | null = null;
    let cancelExecutionReqId: number | null = null;

    const result = withTransaction(this.db, () => {
      const existing = this.idemRepo.find(
        'session',
        sessionId,
        MCP_TOOL_NAMES.SEND_TO_REQUIREMENT,
        idempotencyKey,
      );
      if (existing) {
        if (existing.payloadSha256 !== payloadHash) {
          throw new BeeclawError(
            ERROR_CODES.ERR_DUPLICATE_REQUEST,
            'Duplicate requestId with mismatched payload for send_to_requirement',
          );
        }
        const cached = JSON.parse(existing.responseJson) as {
          requirementId: number;
          action: 'followup' | 'handoff' | 'deliver_final' | 'block';
          status: string;
        };
        if (existing.status === 'failed') {
          throw new BeeclawError(
            ERROR_CODES.ERR_AUTO_RELAY_LIMIT,
            '已连续自动接力达上限，请人工确认后续流转或直接验收',
          );
        }
        return { ...cached, duplicate: true };
      }

      const req = this.reqRepo.getByIdUnsafe(parsed.requirementId);
      if (!req) {
        throw new BeeclawError(
          ERROR_CODES.ERR_REQUIREMENT_NOT_FOUND,
          `Requirement #${parsed.requirementId} not found`,
        );
      }
      if (req.sessionId !== sessionId) {
        throw new BeeclawError(
          ERROR_CODES.ERR_CROSS_SESSION_FORBIDDEN,
          `Requirement #${parsed.requirementId} does not belong to current session`,
        );
      }

      const settings = this.settingsRepo.getAll();
      const project = this.projectRepo.getById(req.projectId);
      if (!project) {
        throw new BeeclawError(ERROR_CODES.ERR_PROJECT_NOT_FOUND, 'Project not found');
      }

      if (parsed.action === 'followup') {
        if (req.status === 'completed' || req.status === 'stopped') {
          throw new BeeclawError(
            ERROR_CODES.ERR_INVALID_STATE_TRANSITION,
            '已完成或已停止的需求无法追问投递，请新建需求',
          );
        }

        if (req.status === 'queued' && req.currentStageId) {
          if (this.outboxRepo) {
            this.outboxRepo.enqueue({
              projectId: req.projectId,
              sessionId: req.sessionId,
              requirementId: req.id,
              stageId: req.currentStageId,
              kind: 'user_followup',
              contentText: parsed.message,
            });
          } else {
            const currentStage = this.stageRepo.getById(req.currentStageId);
            if (currentStage) {
              this.stageRepo.updateStage(currentStage.id, {
                promptSummary: `${currentStage.promptSummary}\n\n[Router 补充] ${parsed.message}`,
              });
            }
          }
          this.stageRepo.insertWorkerEvent({
            requirementId: req.id,
            stageId: req.currentStageId,
            eventType: 'direct_input',
            payload: {
              source: 'router_followup',
              message: parsed.message,
              delivered: true,
            },
          });
          updatedReq = this.reqRepo.updateFields(req.id, {
            lastReportSummary: `来自 Router 转交：${parsed.message}`,
          });
        } else if (
          (req.status === 'running' ||
            (req.status === 'decision' &&
              req.pendingInteractionType === 'guardrail' &&
              req.activeExecutionId !== null)) &&
          req.currentStageId
        ) {
          this.outboxRepo?.enqueue({
            projectId: req.projectId,
            sessionId: req.sessionId,
            requirementId: req.id,
            stageId: req.currentStageId,
            kind: 'user_followup',
            contentText: parsed.message,
          });
          this.stageRepo.insertWorkerEvent({
            requirementId: req.id,
            stageId: req.currentStageId,
            eventType: 'direct_input',
            payload: {
              source: 'router_followup',
              message: parsed.message,
              delivered: false,
            },
          });
          updatedReq = this.reqRepo.updateFields(req.id, {
            statusSubInfo: '收到新补充指令，将在下一轮注入增量信箱',
          });
        } else if (req.currentStageId) {
          // review / blocked / failed / interrupted / ask_decision -> enqueue to outbox & requeue
          assertTransitionAllowed(req.status, 'queued', {
            fromInteractionType: req.pendingInteractionType,
          });
          const minOrder = this.reqRepo.getMinQueueOrder(req.projectId);
          if (this.outboxRepo) {
            this.outboxRepo.enqueue({
              projectId: req.projectId,
              sessionId: req.sessionId,
              requirementId: req.id,
              stageId: req.currentStageId,
              kind: 'user_followup',
              contentText: parsed.message,
            });
            this.stageRepo.updateStage(req.currentStageId, {
              status: 'queued',
              inputSource: req.status === 'decision' ? 'decision_reply' : 'router_handoff',
            });
          } else {
            const currentStage = this.stageRepo.getById(req.currentStageId);
            this.stageRepo.updateStage(req.currentStageId, {
              status: 'queued',
              inputSource: req.status === 'decision' ? 'decision_reply' : 'router_handoff',
              ...(currentStage
                ? { promptSummary: `${currentStage.promptSummary}\n\n[来自 Router 转交] ${parsed.message}` }
                : {}),
            });
          }
          this.stageRepo.insertWorkerEvent({
            requirementId: req.id,
            stageId: req.currentStageId,
            eventType: 'direct_input',
            payload: {
              source: 'router_followup',
              message: parsed.message,
              delivered: true,
            },
          });
          updatedReq = this.reqRepo.updateFields(req.id, {
            status: 'queued',
            reviewKind: null,
            pendingInteractionId: null,
            pendingInteractionType: null,
            priorityTier: 0,
            queueOrder: minOrder - 1,
            lastReportSummary: `来自 Router 转交：${parsed.message}`,
            statusSubInfo: '来自 Router 转交，等待高优调度',
          });
          scheduleProjectId = req.projectId;
        }
      } else if (parsed.action === 'handoff') {
        if (
          Boolean(req.activeExecutionId) ||
          (req.status === 'decision' &&
            req.pendingInteractionType === 'guardrail' &&
            req.activeExecutionId !== null)
        ) {
          throw new BeeclawError(
            ERROR_CODES.ERR_EXECUTION_LOCKED,
            `需求 #${req.id} 当前阶段（${req.roleName}）仍在执行中，禁止强行 handoff。请立即结束本轮等待该阶段自动汇报，或改用 action="followup" 追加指令。`,
          );
        }
        if (req.autoRelayHops >= settings.maxAutoRelayHops) {
          assertTransitionAllowed(req.status, 'blocked', {
            fromInteractionType: req.pendingInteractionType,
          });
          const limitMsg = `已连续自动接力达上限 (${settings.maxAutoRelayHops} 次)，请人工确认后续流转或直接验收`;
          updatedReq = this.reqRepo.updateFields(req.id, {
            status: 'blocked',
            reviewKind: null,
            activeExecutionId: null,
            pendingInteractionId: null,
            pendingInteractionType: null,
            statusSubInfo: limitMsg,
            lastReportSummary: limitMsg,
          });
          this.idemRepo.record({
            scopeType: 'session',
            scopeId: sessionId,
            toolName: MCP_TOOL_NAMES.SEND_TO_REQUIREMENT,
            idempotencyKey,
            payloadSha256: payloadHash,
            status: 'failed',
            responseJson: JSON.stringify({
              requirementId: req.id,
              action: parsed.action,
              status: 'blocked',
            }),
          });
          relayLimitError = new BeeclawError(ERROR_CODES.ERR_AUTO_RELAY_LIMIT, limitMsg, {
            requirementId: req.id,
            maxAutoRelayHops: settings.maxAutoRelayHops,
          });
          return {
            requirementId: req.id,
            action: parsed.action,
            status: 'blocked',
            duplicate: false,
          };
        }

        const targetRoleId = parsed.targetRoleId!;
        const role = this.roleRepo.getById(targetRoleId);
        if (!role || !role.enabled || !project.enabledRoleIds.includes(role.id)) {
          throw new BeeclawError(
            ERROR_CODES.ERR_NO_ENABLED_ROLES,
            `目标交接角色不可用或未启用: ${targetRoleId}`,
          );
        }

        assertTransitionAllowed(req.status, 'queued', {
          fromInteractionType: req.pendingInteractionType,
        });

        const stages = this.stageRepo.listByRequirement(req.id);
        const currentStage = req.currentStageId
          ? stages.find((s) => s.id === req.currentStageId)
          : undefined;
        if (currentStage && currentStage.status === 'running') {
          this.stageRepo.updateStage(currentStage.id, {
            status: 'done',
            endedAt: new Date().toISOString(),
          });
        }

        if (
          currentStage &&
          currentStage.roleId === targetRoleId &&
          req.autoRelayHops >= 1 &&
          currentStage.inputSource === 'router_handoff'
        ) {
          assertTransitionAllowed(req.status, 'blocked', {
            fromInteractionType: req.pendingInteractionType,
          });
          const loopMsg = `检测到同角色（${role.name}）连续自动交接且未产生推进，已自动受阻暂停请人工介入（原转交意见：${parsed.message}）`;
          updatedReq = this.reqRepo.updateFields(req.id, {
            status: 'blocked',
            reviewKind: null,
            activeExecutionId: null,
            pendingInteractionId: null,
            pendingInteractionType: null,
            lastReportSummary: loopMsg,
            statusSubInfo: '同角色连续交接疑似空转，已暂停待人工处理',
          });
        } else {
          const assignee = pickRoleAssignee(this.reqRepo, req.projectId, role);
          const snapshot: RoleSnapshot = {
            roleId: role.id,
            roleName: role.name,
            assignee,
            engine: role.engine,
            model: role.model,
            reasoningEffort: role.reasoningEffort,
            accessMode: role.accessMode,
            guideMarkdown: role.guideMarkdown,
            flowMode: role.flowMode,
            concurrencyLimit: role.concurrencyLimit,
            deliverableFormat: role.deliverableFormat,
          };

          const nextStage = this.stageRepo.createStage({
            requirementId: req.id,
            stageIndex: stages.length,
            roleId: role.id,
            roleSnapshot: snapshot,
            status: 'queued',
            inputSource: 'router_handoff',
            promptSummary: parsed.message,
          });

          this.stageRepo.insertWorkerEvent({
            requirementId: req.id,
            stageId: nextStage.id,
            eventType: 'direct_input',
            payload: {
              source: 'router_handoff',
              message: parsed.message,
            },
          });

          const maxOrder = this.reqRepo.getMaxQueueOrder(req.projectId);

          updatedReq = this.reqRepo.updateFields(req.id, {
            status: 'queued',
            reviewKind: null,
            currentStageId: nextStage.id,
            currentRoleId: role.id,
            priorityTier: 1,
            queueOrder: maxOrder + 1,
            autoRelayHops: req.autoRelayHops + 1,
            activeExecutionId: null,
            pendingInteractionId: null,
            pendingInteractionType: null,
            lastReportSummary: parsed.message,
            statusSubInfo: `已交接给 ${role.name}，排队等待运行`,
          });
          scheduleProjectId = req.projectId;
        }
      } else if (parsed.action === 'block') {
        assertTransitionAllowed(req.status, 'blocked', {
          fromInteractionType: req.pendingInteractionType,
        });
        if (
          Boolean(req.activeExecutionId) ||
          req.status === 'running' ||
          (req.status === 'decision' &&
            req.pendingInteractionType === 'guardrail' &&
            req.activeExecutionId !== null)
        ) {
          cancelExecutionReqId = req.id;
        }
        if (req.currentStageId) {
          const currentStage = this.stageRepo.getById(req.currentStageId);
          if (currentStage && currentStage.status !== 'done') {
            this.stageRepo.updateStage(currentStage.id, {
              status: 'done',
              endedAt: new Date().toISOString(),
            });
          }
        }
        updatedReq = this.reqRepo.updateFields(req.id, {
          status: 'blocked',
          reviewKind: null,
          activeExecutionId: null,
          pendingInteractionId: null,
          pendingInteractionType: null,
          lastReportSummary: parsed.message,
          statusSubInfo: `关键条件受阻：${parsed.message.slice(0, 80)}`,
        });
      } else {
        // deliver_final
        if (
          Boolean(req.activeExecutionId) ||
          (req.status === 'decision' &&
            req.pendingInteractionType === 'guardrail' &&
            req.activeExecutionId !== null)
        ) {
          throw new BeeclawError(
            ERROR_CODES.ERR_EXECUTION_LOCKED,
            `需求 #${req.id} 当前阶段（${req.roleName}）仍在执行中，禁止强行 deliver_final。请立即结束本轮等待该阶段自动汇报。`,
          );
        }
        assertTransitionAllowed(req.status, 'review', {
          fromInteractionType: req.pendingInteractionType,
        });
        if (req.currentStageId) {
          const currentStage = this.stageRepo.getById(req.currentStageId);
          if (currentStage && currentStage.status !== 'done') {
            this.stageRepo.updateStage(currentStage.id, {
              status: 'done',
              endedAt: new Date().toISOString(),
            });
          }
        }
        updatedReq = this.reqRepo.updateFields(req.id, {
          status: 'review',
          reviewKind: 'final',
          activeExecutionId: null,
          pendingInteractionId: null,
          pendingInteractionType: null,
          lastReportSummary: parsed.message,
          statusSubInfo: '最终待验收',
        });
      }

      const response = {
        requirementId: req.id,
        action: parsed.action,
        status: updatedReq?.status ?? req.status,
        nextStep: '已完成需求流转处理，请立刻向开发者简明说明并结束本轮，严禁轮询 query_session_tasks。',
      };
      this.idemRepo.record({
        scopeType: 'session',
        scopeId: sessionId,
        toolName: MCP_TOOL_NAMES.SEND_TO_REQUIREMENT,
        idempotencyKey,
        payloadSha256: payloadHash,
        status: 'completed',
        responseJson: JSON.stringify(response),
      });
      return { ...response, duplicate: false };
    });

    if (cancelExecutionReqId !== null) {
      void this.hooks.onCancelActiveExecution?.(cancelExecutionReqId, 'router_block');
    }
    if (updatedReq) {
      this.hooks.onRequirementUpdated?.(updatedReq);
    }
    if (relayLimitError) {
      throw relayLimitError;
    }
    if (scheduleProjectId) {
      this.hooks.onScheduleRequested?.(scheduleProjectId);
    }
    return result;
  }

  askUserConfirm(
    sessionId: string,
    rawArgs: unknown,
  ): { cardMessageId: string; duplicate: boolean; nextStep?: string } {
    const parsed = AskUserConfirmInputSchema.parse(rawArgs);
    const payloadHash = sha256({
      confirmType: parsed.confirmType,
      summary: parsed.summary,
      rationale: parsed.rationale ?? null,
      plannedRequirements: parsed.plannedRequirements,
    });

    let insertedMessage: MessageDto | null = null;
    let staledMessages: MessageDto[] = [];

    const result = withTransaction(this.db, () => {
      const existing = this.idemRepo.find(
        'session',
        sessionId,
        MCP_TOOL_NAMES.ASK_USER_CONFIRM,
        parsed.requestId,
      );
      if (existing) {
        if (existing.payloadSha256 !== payloadHash) {
          throw new BeeclawError(
            ERROR_CODES.ERR_DUPLICATE_REQUEST,
            'Duplicate requestId with mismatched payload for ask_user_confirm',
          );
        }
        const cached = JSON.parse(existing.responseJson) as { cardMessageId: string };
        return { ...cached, duplicate: true };
      }

      const session = this.sessionRepo.getByIdUnsafe(sessionId);
      if (!session) {
        throw new BeeclawError(ERROR_CODES.ERR_SESSION_NOT_FOUND, `Session not found: ${sessionId}`);
      }
      const project = this.projectRepo.getById(session.projectId);
      if (!project) {
        throw new BeeclawError(ERROR_CODES.ERR_PROJECT_NOT_FOUND, 'Project not found');
      }
      const enabledRoles = this.roleRepo
        .listByIds(project.enabledRoleIds)
        .filter((r) => r.enabled);
      if (enabledRoles.length === 0) {
        throw new BeeclawError(
          ERROR_CODES.ERR_NO_ENABLED_ROLES,
          '当前项目没有可用角色，请先在「设置 · 角色库」启用角色并在项目中勾选。',
        );
      }

      const latestUserMsg = this.sessionRepo.getLatestUserMessage(sessionId);
      const rawPlanned = parsed.plannedRequirements.map((item, idx) => {
        const specPipeline = buildPipelineSpec({
          templateId: item.templateId,
          enabledRoles,
          explicitRoleIds: item.roleIds,
          deliveryLevel: item.deliveryLevel,
        });
        return {
          draftKey: `plan-${idx + 1}`,
          title: item.title,
          templateId: specPipeline.templateId,
          steps: specPipeline.nodes,
          initialBrief: item.initialBrief,
          acceptanceCriteria: item.acceptanceCriteria,
          deliveryLevel: specPipeline.deliveryLevel,
          ...(item.targetRequirementId ? { targetRequirementId: item.targetRequirementId } : {}),
        };
      });
      const wsModes = this.resolvePlannedWorkspaceModes(
        project.id,
        project.defaultWorkspaceMode,
        rawPlanned,
      );
      const plannedRequirements: PlannedRequirementSpec[] = rawPlanned.map((item) => {
        const wsInfo = wsModes.get(item.draftKey);
        return {
          ...item,
          workspaceMode: wsInfo?.workspaceMode ?? project.defaultWorkspaceMode,
          ...(wsInfo?.workspaceConflictHint
            ? { workspaceConflictHint: wsInfo.workspaceConflictHint }
            : {}),
        };
      });

      staledMessages = this.sessionRepo.markStaleConfirmCards(sessionId);
      const cardPayload: ConfirmCardPayload = {
        cardVersion: 1,
        confirmType: parsed.confirmType,
        sourceMessageId: latestUserMsg?.id ?? 'msg-unknown',
        summary: parsed.summary,
        ...(parsed.rationale ? { rationale: parsed.rationale } : {}),
        plannedRequirements,
        status: 'pending',
      };

      insertedMessage = this.sessionRepo.insertMessage({
        sessionId,
        kind: 'confirm',
        contentText: parsed.summary,
        cardPayload,
      });

      const response = {
        cardMessageId: insertedMessage.id,
        nextStep:
          '结构化执行计划确认卡片已发送给开发者，请简短提示开发者在卡片确认并立刻结束本轮（严禁直接建单或轮询）。',
      };
      this.idemRepo.record({
        scopeType: 'session',
        scopeId: sessionId,
        toolName: MCP_TOOL_NAMES.ASK_USER_CONFIRM,
        idempotencyKey: parsed.requestId,
        payloadSha256: payloadHash,
        status: 'completed',
        responseJson: JSON.stringify(response),
      });

      return { ...response, duplicate: false };
    });

    for (const stale of staledMessages) {
      this.hooks.onMessageUpdated?.(sessionId, stale);
    }
    if (insertedMessage) {
      this.hooks.onMessageCreated?.(sessionId, insertedMessage);
    }
    return result;
  }

  suggestMemory(
    sessionId: string,
    rawArgs: unknown,
  ): { cardMessageId: string; duplicate: boolean } {
    const parsed = SuggestMemoryInputSchema.parse(rawArgs);
    const payloadHash = sha256({
      memoryType: parsed.memoryType,
      ruleText: parsed.ruleText,
    });

    let insertedMessage: MessageDto | null = null;

    const result = withTransaction(this.db, () => {
      const existing = this.idemRepo.find(
        'session',
        sessionId,
        MCP_TOOL_NAMES.SUGGEST_MEMORY,
        parsed.requestId,
      );
      if (existing) {
        if (existing.payloadSha256 !== payloadHash) {
          throw new BeeclawError(
            ERROR_CODES.ERR_DUPLICATE_REQUEST,
            'Duplicate requestId with mismatched payload for suggest_memory',
          );
        }
        const cached = JSON.parse(existing.responseJson) as { cardMessageId: string };
        return { ...cached, duplicate: true };
      }

      const session = this.sessionRepo.getByIdUnsafe(sessionId);
      if (!session) {
        throw new BeeclawError(ERROR_CODES.ERR_SESSION_NOT_FOUND, `Session not found: ${sessionId}`);
      }

      const cardPayload: MemoryCardPayload = {
        cardVersion: 1,
        memoryType: parsed.memoryType,
        ruleText: parsed.ruleText,
        status: 'pending',
      };

      insertedMessage = this.sessionRepo.insertMessage({
        sessionId,
        kind: 'memory',
        contentText: parsed.ruleText,
        cardPayload,
      });

      const response = { cardMessageId: insertedMessage.id };
      this.idemRepo.record({
        scopeType: 'session',
        scopeId: sessionId,
        toolName: MCP_TOOL_NAMES.SUGGEST_MEMORY,
        idempotencyKey: parsed.requestId,
        payloadSha256: payloadHash,
        status: 'completed',
        responseJson: JSON.stringify(response),
      });

      return { ...response, duplicate: false };
    });

    if (insertedMessage) {
      this.hooks.onMessageCreated?.(sessionId, insertedMessage);
    }
    return result;
  }
}
