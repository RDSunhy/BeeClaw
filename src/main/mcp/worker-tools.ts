import { createHash, randomUUID } from 'node:crypto';
import { ERROR_CODES } from '@shared/constants';
import { computeStageRound, resolveEffectiveDeliveryMode } from '@shared/delivery-policy';
import type { RequirementCardDto } from '@shared/domain';
import {
  AskDecisionInputSchema,
  CheckpointDiagnosisInputSchema,
  MCP_TOOL_NAMES,
  ReadStageDocumentInputSchema,
  ReportStageInputSchema,
  RequestWriteAccessInputSchema,
  type ReportStageInput,
  canonicalizeJson,
} from '@shared/mcp';
import { BeeclawError } from '@shared/result';
import { withTransaction, type SqliteDatabase } from '@main/db/database';
import type { McpIdempotencyRepository } from '@main/db/repositories/mcp-idempotency-repository';
import type { ProjectRepository } from '@main/db/repositories/project-repository';
import type { RequirementRepository } from '@main/db/repositories/requirement-repository';
import type { StageRepository } from '@main/db/repositories/stage-repository';
import { validateWritableRootPath } from '@main/guardrail/sandbox-roots';
import {
  inferDefaultDocumentTitle,
  resolveReportBodyContent,
  type StageDocumentStore,
} from '@main/orchestrator/stage-document-store';
import { assertTransitionAllowed } from '@main/orchestrator/state-machine';
import type { TurnIntentBuffer } from '@main/orchestrator/turn-intent-buffer';

function sha256(value: unknown): string {
  return createHash('sha256').update(canonicalizeJson(value)).digest('hex');
}

export interface WorkerToolsHooks {
  onRequirementUpdated?: (req: RequirementCardDto) => void;
  onStageReported?: (requirementId: number, stageId: string, report: ReportStageInput) => void;
  onDecisionSuspended?: (req: RequirementCardDto) => void;
}

export class WorkerToolsService {
  private hooks: WorkerToolsHooks = {};
  private turnIntentBuffer: TurnIntentBuffer | null = null;
  private projectRepo: ProjectRepository | null = null;
  private userDataDir: string | null = null;

  constructor(
    private readonly db: SqliteDatabase,
    private readonly reqRepo: RequirementRepository,
    private readonly stageRepo: StageRepository,
    private readonly idemRepo: McpIdempotencyRepository,
    private readonly stageDocStore?: StageDocumentStore,
  ) {}

  setHooks(hooks: WorkerToolsHooks): void {
    this.hooks = hooks;
  }

  setTurnIntentBuffer(buffer: TurnIntentBuffer): void {
    this.turnIntentBuffer = buffer;
  }

  setProjectRepository(projectRepo: ProjectRepository): void {
    this.projectRepo = projectRepo;
  }

  setUserDataDir(userDataDir: string): void {
    this.userDataDir = userDataDir;
  }

  askDecision(
    stageId: string,
    rawArgs: unknown,
  ): { status: 'suspended_for_user_input'; interactionId: string; duplicate: boolean } {
    const parsed = AskDecisionInputSchema.parse(rawArgs);
    const idempotencyKey = `${parsed.turnId}:${parsed.requestId}`;
    const payloadHash = sha256({
      turnId: parsed.turnId,
      question: parsed.question,
      context: parsed.context,
      options: parsed.options,
    });

    let updatedReq: RequirementCardDto | null = null;

    const result = withTransaction(this.db, () => {
      const existing = this.idemRepo.find(
        'stage',
        stageId,
        MCP_TOOL_NAMES.ASK_DECISION,
        idempotencyKey,
      );
      if (existing) {
        if (existing.payloadSha256 !== payloadHash) {
          throw new BeeclawError(
            ERROR_CODES.ERR_DUPLICATE_REQUEST,
            'Duplicate requestId with mismatched payload for ask_decision',
          );
        }
        const cached = JSON.parse(existing.responseJson) as {
          status: 'suspended_for_user_input';
          interactionId: string;
        };
        const stage = this.stageRepo.getById(stageId);
        const req = stage ? this.reqRepo.getByIdUnsafe(stage.requirementId) : null;
        const isBuffered = Boolean(
          req?.activeExecutionId &&
            this.turnIntentBuffer?.isTurnActive(req.activeExecutionId) &&
            this.turnIntentBuffer.getIntent(req.activeExecutionId)?.kind === 'ask_decision',
        );
        if (
          !req ||
          (!isBuffered &&
            (req.status !== 'decision' ||
              req.pendingInteractionType !== 'decision' ||
              req.pendingInteractionId !== cached.interactionId))
        ) {
          throw new BeeclawError(
            ERROR_CODES.ERR_INTERACTION_ALREADY_RESOLVED,
            'Decision interaction has already been resolved',
          );
        }
        return { ...cached, duplicate: true };
      }

      const stage = this.stageRepo.getById(stageId);
      if (!stage) {
        throw new BeeclawError(ERROR_CODES.ERR_STAGE_NOT_RUNNING, `Stage not found: ${stageId}`);
      }
      const req = this.reqRepo.getByIdUnsafe(stage.requirementId);
      if (!req || req.currentStageId !== stage.id) {
        throw new BeeclawError(ERROR_CODES.ERR_STAGE_NOT_RUNNING, 'Stage is not current active stage');
      }
      if (req.pendingInteractionId) {
        throw new BeeclawError(
          ERROR_CODES.ERR_INTERACTION_ALREADY_PENDING,
          'Another interaction is already pending for this stage',
        );
      }
      if (stage.status !== 'running' || req.status !== 'running') {
        throw new BeeclawError(
          ERROR_CODES.ERR_STAGE_NOT_RUNNING,
          `Stage is not running (req=${req.status}, stage=${stage.status})`,
        );
      }

      assertTransitionAllowed(req.status, 'decision', { toInteractionType: 'decision' });

      const interactionId = `dec-${randomUUID().slice(0, 8)}`;
      const isManagedActiveTurn = Boolean(
        req.activeExecutionId && this.turnIntentBuffer?.isTurnActive(req.activeExecutionId),
      );

      if (isManagedActiveTurn && req.activeExecutionId) {
        // 进程未退出前只暂存意图，等进程退出后由 Scheduler 原子切换状态与释槽，避免 thread-store conflict。
        this.turnIntentBuffer!.recordIntent(req.activeExecutionId, {
          kind: 'ask_decision',
          interactionId,
          question: parsed.question,
          context: parsed.context,
          options: parsed.options,
          recordedAt: Date.now(),
        });
      } else {
        this.stageRepo.insertWorkerEvent({
          requirementId: req.id,
          stageId: stage.id,
          eventType: 'decision',
          payload: {
            interactionId,
            question: parsed.question,
            context: parsed.context,
            options: parsed.options,
          },
        });

        this.stageRepo.updateStage(stage.id, {
          status: 'queued',
        });

        updatedReq = this.reqRepo.updateFields(req.id, {
          status: 'decision',
          pendingInteractionId: interactionId,
          pendingInteractionType: 'decision',
          activeExecutionId: null,
          statusSubInfo: parsed.question,
        });
      }

      const response = {
        status: 'suspended_for_user_input' as const,
        interactionId,
        instruction:
          '已记录决策请求。请立即结束本轮输出等待开发者选择，不要再执行任何命令或工具调用。',
      };
      this.idemRepo.record({
        scopeType: 'stage',
        scopeId: stageId,
        toolName: MCP_TOOL_NAMES.ASK_DECISION,
        idempotencyKey,
        payloadSha256: payloadHash,
        status: 'completed',
        responseJson: JSON.stringify(response),
      });

      return { ...response, duplicate: false };
    });

    if (updatedReq) {
      this.hooks.onRequirementUpdated?.(updatedReq);
      this.hooks.onDecisionSuspended?.(updatedReq);
    }

    return result;
  }

  reportStage(
    stageId: string,
    rawArgs: unknown,
  ): {
    stageId: string;
    requirementId: number;
    summary: string;
    blocked?: boolean;
    documentTitle?: string | null;
    documentPath?: string | null;
    hasDocument?: boolean;
    duplicate: boolean;
  } {
    const parsed = ReportStageInputSchema.parse(rawArgs);
    const blockedFlag = Boolean(parsed.blocked) || parsed.outcome === 'blocked';
    const effectiveOutcome = blockedFlag ? 'blocked' : parsed.outcome;
    const idempotencyKey = parsed.turnId;
    const payloadHash = sha256({
      turnId: parsed.turnId,
      summary: parsed.summary,
      outcome: effectiveOutcome,
      verdict: parsed.verdict ?? null,
      findings: parsed.findings ?? [],
      filesTouched: parsed.filesTouched ?? [],
      testsPassed: parsed.testsPassed ?? null,
      testCommand: parsed.testCommand ?? null,
      testSuggestion: parsed.testSuggestion ?? null,
      blocked: blockedFlag,
      notes: parsed.notes ?? null,
      documentTitle: parsed.documentTitle ?? null,
    });

    let updatedReq: RequirementCardDto | null = null;
    let reportedInfo: { requirementId: number; stageId: string } | null = null;

    const result = withTransaction(this.db, () => {
      const existing = this.idemRepo.find(
        'stage',
        stageId,
        MCP_TOOL_NAMES.REPORT_STAGE,
        idempotencyKey,
      );
      if (existing) {
        if (existing.payloadSha256 !== payloadHash) {
          throw new BeeclawError(
            ERROR_CODES.ERR_DUPLICATE_REQUEST,
            'Duplicate turnId with mismatched payload for report_stage',
          );
        }
        const cached = JSON.parse(existing.responseJson) as {
          stageId: string;
          requirementId: number;
          summary: string;
          blocked?: boolean;
          documentTitle?: string;
          documentPath?: string | null;
        };
        return { ...cached, duplicate: true };
      }

      const stage = this.stageRepo.getById(stageId);
      if (!stage) {
        throw new BeeclawError(ERROR_CODES.ERR_STAGE_NOT_RUNNING, `Stage not found: ${stageId}`);
      }
      if (stage.status === 'done') {
        throw new BeeclawError(
          ERROR_CODES.ERR_STAGE_ALREADY_REPORTED,
          `Stage ${stageId} has already been reported`,
        );
      }
      const req = this.reqRepo.getByIdUnsafe(stage.requirementId);
      if (!req || req.currentStageId !== stage.id || req.status !== 'running' || stage.status !== 'running') {
        throw new BeeclawError(
          ERROR_CODES.ERR_STAGE_NOT_RUNNING,
          `Stage ${stageId} is not currently running`,
        );
      }

      const activePipelineNode = req.pipeline?.nodes.find((n) => n.nodeId === req.currentNodeId);
      const isVerdictNode =
        activePipelineNode?.gateMode === 'verdict_gate' || stage.roleId === 'role-review';
      let effectiveVerdict = parsed.verdict ?? null;
      if (isVerdictNode && !blockedFlag && !effectiveVerdict) {
        if (parsed.testsPassed === false || parsed.findings.length > 0) {
          effectiveVerdict = 'changes_requested';
        } else {
          throw new BeeclawError(
            ERROR_CODES.ERR_VALIDATION_FAILED,
            '代码审查节点调用 report_stage 时必须提供 verdict（pass / changes_requested / design_revision_needed）',
          );
        }
      }

      const allStages = this.stageRepo.listByRequirement(req.id);
      const priorStages = allStages.filter((s) => s.stageIndex < stage.stageIndex);
      const isRevision = priorStages.some((s) => s.roleId === stage.roleId);
      const stageRound = computeStageRound(allStages, stage);
      const deliveryMode = resolveEffectiveDeliveryMode({
        deliveryLevel: req.pipeline?.deliveryLevel ?? 'auto',
        templateId: req.pipeline?.templateId ?? req.pipelineTemplateId ?? null,
        requiresCommit: req.pipeline?.requiresCommit ?? true,
        roleRound: stageRound,
        reworkRound: req.reworkRound,
      });
      const trimmedNotes = parsed.notes?.trim() ?? '';
      const hasExplicitDeliverable = Boolean(
        parsed.documentTitle?.trim() &&
          trimmedNotes &&
          trimmedNotes !== parsed.summary.trim(),
      );
      const hasDocument = deliveryMode !== 'none' || hasExplicitDeliverable;
      const documentTitle = hasDocument
        ? parsed.documentTitle?.trim() ||
          inferDefaultDocumentTitle({
            roleId: stage.roleId,
            roleName: stage.roleSnapshot.roleName,
            isRevision,
          })
        : null;
      const filesTouched = parsed.filesTouched ?? [];
      const testsPassed = parsed.testsPassed ?? null;
      const bodyContent = parsed.notes?.trim() || parsed.summary;
      const documentPath =
        hasDocument && this.stageDocStore
          ? this.stageDocStore.writeStageDocument({
              requirementId: req.id,
              requirementTitle: req.title,
              stageId: stage.id,
              stageIndex: stage.stageIndex,
              roleName: stage.roleSnapshot.roleName,
              assignee: stage.roleSnapshot.assignee,
              documentTitle: documentTitle!,
              summary: parsed.summary,
              content: bodyContent,
              filesTouched,
              testsPassed,
              format: stage.roleSnapshot.deliverableFormat ?? 'structured_markdown',
            })
          : null;

      const isManagedActiveTurn = Boolean(
        req.activeExecutionId && this.turnIntentBuffer?.isTurnActive(req.activeExecutionId),
      );

      if (isManagedActiveTurn && req.activeExecutionId) {
        this.turnIntentBuffer!.recordIntent(req.activeExecutionId, {
          kind: 'report_stage',
          turnId: parsed.turnId,
          summary: parsed.summary,
          outcome: effectiveOutcome,
          verdict: effectiveVerdict,
          findings: parsed.findings ?? [],
          filesTouched,
          testsPassed,
          testCommand: parsed.testCommand ?? null,
          testSuggestion: parsed.testSuggestion ?? null,
          blocked: blockedFlag,
          notes: parsed.notes ?? null,
          documentTitle,
          documentPath,
          deliveryMode,
          hasDocument,
          recordedAt: Date.now(),
        });
      } else {
        const now = new Date().toISOString();
        this.stageRepo.updateStage(stage.id, {
          status: 'done',
          outputSummary: parsed.summary,
          endedAt: now,
        });

        this.stageRepo.insertWorkerEvent({
          requirementId: req.id,
          stageId: stage.id,
          eventType: 'mcp_call',
          payload: {
            server: 'beeclaw',
            tool: MCP_TOOL_NAMES.REPORT_STAGE,
            status: blockedFlag ? 'failed' : 'completed',
            summary: parsed.summary,
            outcome: effectiveOutcome,
            verdict: effectiveVerdict,
            findings: parsed.findings ?? [],
            filesTouched,
            testsPassed,
            testCommand: parsed.testCommand ?? null,
            testSuggestion: parsed.testSuggestion ?? null,
            blocked: blockedFlag,
            notes: parsed.notes ?? null,
            documentTitle,
            documentPath,
            deliveryMode,
            hasDocument,
          },
        });

        updatedReq = this.reqRepo.updateFields(req.id, {
          lastReportSummary: parsed.summary,
        });
        reportedInfo = { requirementId: req.id, stageId: stage.id };
      }

      const response = {
        stageId: stage.id,
        requirementId: req.id,
        summary: parsed.summary,
        blocked: blockedFlag,
        verdict: effectiveVerdict,
        documentTitle,
        documentPath,
        hasDocument,
        deliveryMode,
        instruction:
          '阶段汇报已接收。请立即结束本轮输出，不要再调用工具或执行命令。',
      };

      this.idemRepo.record({
        scopeType: 'stage',
        scopeId: stageId,
        toolName: MCP_TOOL_NAMES.REPORT_STAGE,
        idempotencyKey,
        payloadSha256: payloadHash,
        status: 'completed',
        responseJson: JSON.stringify(response),
      });

      return { ...response, duplicate: false };
    });

    if (updatedReq) {
      this.hooks.onRequirementUpdated?.(updatedReq);
    }
    if (reportedInfo) {
      const info = reportedInfo as { requirementId: number; stageId: string };
      this.hooks.onStageReported?.(info.requirementId, info.stageId, parsed);
    }

    return result;
  }

  requestWriteAccess(
    stageId: string,
    rawArgs: unknown,
  ): {
    status: 'suspended_for_user_approval';
    interactionId: string;
    paths: string[];
    duplicate: boolean;
  } {
    const parsed = RequestWriteAccessInputSchema.parse(rawArgs);
    const idempotencyKey = `${parsed.turnId}:${parsed.requestId}`;
    const payloadHash = sha256({
      turnId: parsed.turnId,
      paths: parsed.paths,
      reason: parsed.reason,
      scope: parsed.scope,
    });

    const stage = this.stageRepo.getById(stageId);
    if (!stage) {
      throw new BeeclawError(ERROR_CODES.ERR_STAGE_NOT_RUNNING, `Stage not found: ${stageId}`);
    }
    const req = this.reqRepo.getByIdUnsafe(stage.requirementId);
    if (!req || req.currentStageId !== stage.id || req.status !== 'running') {
      throw new BeeclawError(ERROR_CODES.ERR_STAGE_NOT_RUNNING, 'Stage is not running');
    }
    const project = this.projectRepo?.getById(req.projectId) ?? null;

    const validatedPaths: string[] = [];
    for (const p of parsed.paths) {
      validatedPaths.push(
        ...validateWritableRootPath(p, {
          accessMode: stage.roleSnapshot.accessMode,
          repoRootPath: project?.rootPath,
          worktreePath: req.worktreePath,
          userDataDir: this.userDataDir,
        }),
      );
    }

    return withTransaction(this.db, () => {
      const existing = this.idemRepo.find(
        'stage',
        stageId,
        MCP_TOOL_NAMES.REQUEST_WRITE_ACCESS,
        idempotencyKey,
      );
      if (existing) {
        if (existing.payloadSha256 !== payloadHash) {
          throw new BeeclawError(
            ERROR_CODES.ERR_DUPLICATE_REQUEST,
            'Duplicate requestId with mismatched payload for request_write_access',
          );
        }
        const cached = JSON.parse(existing.responseJson) as {
          status: 'suspended_for_user_approval';
          interactionId: string;
          paths: string[];
        };
        return { ...cached, duplicate: true };
      }

      const interactionId = `wac-${randomUUID().slice(0, 8)}`;
      if (req.activeExecutionId && this.turnIntentBuffer?.isTurnActive(req.activeExecutionId)) {
        this.turnIntentBuffer.recordIntent(req.activeExecutionId, {
          kind: 'request_write_access',
          interactionId,
          paths: validatedPaths,
          reason: parsed.reason,
          scope: parsed.scope,
          recordedAt: Date.now(),
        });
      }

      const response = {
        status: 'suspended_for_user_approval' as const,
        interactionId,
        paths: validatedPaths,
        instruction:
          '已发起目录写权限审批请求，请立即结束本轮等待开发者确认，不要继续执行后续命令。',
      };
      this.idemRepo.record({
        scopeType: 'stage',
        scopeId: stageId,
        toolName: MCP_TOOL_NAMES.REQUEST_WRITE_ACCESS,
        idempotencyKey,
        payloadSha256: payloadHash,
        status: 'completed',
        responseJson: JSON.stringify(response),
      });
      return { ...response, duplicate: false };
    });
  }

  checkpointDiagnosis(
    stageId: string,
    rawArgs: unknown,
  ): { status: 'diagnosis_saved'; duplicate: boolean } {
    const parsed = CheckpointDiagnosisInputSchema.parse(rawArgs);
    const idempotencyKey = `${parsed.turnId}:${parsed.requestId}`;
    const payloadHash = sha256({
      turnId: parsed.turnId,
      rootCause: parsed.rootCause,
      targetFiles: parsed.targetFiles,
      fixPlan: parsed.fixPlan,
    });

    const stage = this.stageRepo.getById(stageId);
    if (!stage) {
      throw new BeeclawError(ERROR_CODES.ERR_STAGE_NOT_RUNNING, `Stage not found: ${stageId}`);
    }
    const req = this.reqRepo.getByIdUnsafe(stage.requirementId);
    if (!req || req.currentStageId !== stage.id || req.status !== 'running') {
      throw new BeeclawError(ERROR_CODES.ERR_STAGE_NOT_RUNNING, 'Stage is not running');
    }

    return withTransaction(this.db, () => {
      const existing = this.idemRepo.find(
        'stage',
        stageId,
        MCP_TOOL_NAMES.CHECKPOINT_DIAGNOSIS,
        idempotencyKey,
      );
      if (existing) {
        if (existing.payloadSha256 !== payloadHash) {
          throw new BeeclawError(
            ERROR_CODES.ERR_DUPLICATE_REQUEST,
            'Duplicate requestId with mismatched payload for checkpoint_diagnosis',
          );
        }
        return { status: 'diagnosis_saved' as const, duplicate: true };
      }

      if (req.activeExecutionId && this.turnIntentBuffer?.isTurnActive(req.activeExecutionId)) {
        this.turnIntentBuffer.recordIntent(req.activeExecutionId, {
          kind: 'checkpoint_diagnosis',
          diagnosis: {
            rootCause: parsed.rootCause,
            targetFiles: parsed.targetFiles,
            fixPlan: parsed.fixPlan,
          },
          recordedAt: Date.now(),
        });
      }

      const response = {
        status: 'diagnosis_saved' as const,
        instruction: '诊断结论已存档，请立即结束本轮输出；系统将自动换开干净会话执行修复。',
      };
      this.idemRepo.record({
        scopeType: 'stage',
        scopeId: stageId,
        toolName: MCP_TOOL_NAMES.CHECKPOINT_DIAGNOSIS,
        idempotencyKey,
        payloadSha256: payloadHash,
        status: 'completed',
        responseJson: JSON.stringify(response),
      });
      return { status: 'diagnosis_saved' as const, duplicate: false };
    });
  }

  /** Read-only MCP tool allowing a worker to fetch upstream deliverable documents for its own requirement. */
  readStageDocument(callerStageId: string, rawArgs: unknown): Record<string, unknown> {
    const parsed = ReadStageDocumentInputSchema.parse(rawArgs ?? {});
    const callerStage = this.stageRepo.getById(callerStageId);
    if (!callerStage) {
      throw new BeeclawError(
        ERROR_CODES.ERR_STAGE_NOT_RUNNING,
        `Stage not found: ${callerStageId}`,
      );
    }

    const stages = this.stageRepo.listByRequirement(callerStage.requirementId);
    const reportsByStageId = this.stageRepo.listStageReportsByRequirement(
      callerStage.requirementId,
    );
    const priorStages = stages
      .filter(
        (s) =>
          s.id !== callerStage.id &&
          s.stageIndex < callerStage.stageIndex &&
          (s.status === 'done' || s.status === 'returned'),
      )
      .sort((a, b) => a.stageIndex - b.stageIndex);

    const resolveDocTitleForStage = (target: (typeof priorStages)[number]) => {
      const report = reportsByStageId.get(target.id);
      if (report?.documentTitle?.trim()) {
        return report.documentTitle.trim();
      }
      const hasEarlierSameRole = priorStages.some(
        (prev) => prev.stageIndex < target.stageIndex && prev.roleId === target.roleId,
      );
      return inferDefaultDocumentTitle({
        roleId: target.roleId,
        roleName: target.roleSnapshot.roleName,
        isRevision: hasEarlierSameRole,
      });
    };

    if (!parsed.stageId) {
      return {
        requirementId: callerStage.requirementId,
        documents: priorStages.map((s) => {
          const report = reportsByStageId.get(s.id);
          const content = resolveReportBodyContent(report, s.outputSummary);
          return {
            stageId: s.id,
            stageIndex: s.stageIndex,
            roleName: s.roleSnapshot.roleName,
            assignee: s.roleSnapshot.assignee,
            documentTitle: resolveDocTitleForStage(s),
            summary: (report?.summary || s.outputSummary || '').trim(),
            filesTouched: report?.filesTouched ?? [],
            totalChars: content.length,
          };
        }),
      };
    }

    const targetStage = this.stageRepo.getById(parsed.stageId);
    if (
      !targetStage ||
      targetStage.requirementId !== callerStage.requirementId ||
      targetStage.stageIndex >= callerStage.stageIndex ||
      (targetStage.status !== 'done' && targetStage.status !== 'returned')
    ) {
      throw new BeeclawError(
        ERROR_CODES.ERR_CROSS_SESSION_FORBIDDEN,
        `Stage document ${parsed.stageId} is not accessible from stage ${callerStageId}`,
      );
    }

    const report = reportsByStageId.get(targetStage.id);
    const fullContent = resolveReportBodyContent(report, targetStage.outputSummary);
    const offset = parsed.offset ?? 0;
    const limit = parsed.limit ?? 12_000;
    const sliced = fullContent.slice(offset, offset + limit);
    const nextOffset = offset + sliced.length;
    const truncated = nextOffset < fullContent.length;

    return {
      stageId: targetStage.id,
      stageIndex: targetStage.stageIndex,
      roleName: targetStage.roleSnapshot.roleName,
      assignee: targetStage.roleSnapshot.assignee,
      documentTitle: resolveDocTitleForStage(targetStage),
      summary: (report?.summary || targetStage.outputSummary || '').trim(),
      filesTouched: report?.filesTouched ?? [],
      testsPassed: report?.testsPassed ?? null,
      content: sliced,
      offset,
      totalChars: fullContent.length,
      truncated,
      nextOffset: truncated ? nextOffset : null,
    };
  }
}
