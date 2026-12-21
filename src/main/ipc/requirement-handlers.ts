import { z } from 'zod';
import { ERROR_CODES } from '@shared/constants';
import type { StageDocumentDto } from '@shared/domain';
import {
  IPC_CHANNELS,
  ProjectOnlyRequestSchema,
  RequirementCommitFinalRequestSchema,
  RequirementArchiveFinalRequestSchema,
  RequirementScopedRequestSchema,
  RequirementSendDirectRequestSchema,
  SessionScopedRequestSchema,
} from '@shared/ipc';
import { BeeclawError } from '@shared/result';
import {
  inferDefaultDocumentTitle,
  resolveReportBodyContent,
} from '@main/orchestrator/stage-document-store';
import { wrapIpcHandler, type AppServices, type IpcRegistrar } from './register-all';

export function registerRequirementHandlers(
  registrar: IpcRegistrar,
  services: AppServices,
): void {
  registrar.handle(
    IPC_CHANNELS.REQ_LIST,
    wrapIpcHandler(SessionScopedRequestSchema, (input) => {
      const session = services.sessionRepo.getByIdScoped(input.projectId, input.sessionId);
      if (!session) {
        throw new BeeclawError(
          ERROR_CODES.ERR_CROSS_SESSION_FORBIDDEN,
          'Session does not belong to current project',
        );
      }
      return services.reqRepo.listBySession(input.projectId, input.sessionId);
    }),
  );

  registrar.handle(
    IPC_CHANNELS.REQ_LIST_PROJECT,
    wrapIpcHandler(ProjectOnlyRequestSchema, (input) =>
      services.reqRepo.listByProject(input.projectId),
    ),
  );

  registrar.handle(
    IPC_CHANNELS.REQ_GET_DETAIL,
    wrapIpcHandler(RequirementScopedRequestSchema, (input) => {
      const req = services.reqRepo.getByIdScoped(
        input.projectId,
        input.sessionId,
        input.reqId,
      );
      if (!req) {
        throw new BeeclawError(
          ERROR_CODES.ERR_CROSS_SESSION_FORBIDDEN,
          'Requirement not found in current project/session',
        );
      }
      const stages = services.stageRepo.listByRequirement(req.id);
      const events = services.stageRepo.listWorkerEventsByRequirement(req.id);
      const pendingFollowups = services.stageRepo.listPendingFollowups(req.id);
      const reportsByStageId = services.stageRepo.listStageReportsByRequirement(req.id);
      const documents: StageDocumentDto[] = stages
        .filter((s) => {
          const report = reportsByStageId.get(s.id);
          if (report?.hasDocument === false || report?.deliveryMode === 'none') {
            return false;
          }
          return s.status === 'done' || s.status === 'returned' || Boolean(report);
        })
        .map((s) => {
          const report = reportsByStageId.get(s.id);
          const isRevision = stages.some(
            (prev) => prev.stageIndex < s.stageIndex && prev.roleId === s.roleId,
          );
          const documentTitle =
            report?.documentTitle?.trim() ||
            inferDefaultDocumentTitle({
              roleId: s.roleId,
              roleName: s.roleSnapshot.roleName,
              isRevision,
            });
          const summary = (report?.summary || s.outputSummary || '').trim();
          let content = resolveReportBodyContent(report, s.outputSummary);
          if (
            !report?.notes &&
            report?.documentPath &&
            services.stageDocStore?.isInsideArtifactsDir(report.documentPath)
          ) {
            content = services.stageDocStore.readDocumentFile(report.documentPath) ?? content;
          }
          const format: 'md' | 'html' =
            report?.documentPath?.toLowerCase().endsWith('.html') ||
            s.roleSnapshot.deliverableFormat === 'html'
              ? 'html'
              : 'md';
          return {
            stageId: s.id,
            stageIndex: s.stageIndex,
            roleName: s.roleSnapshot.roleName,
            assignee: s.roleSnapshot.assignee,
            documentTitle,
            documentPath: report?.documentPath ?? null,
            format,
            summary,
            content,
            filesTouched: report?.filesTouched ?? [],
            testsPassed: report?.testsPassed ?? null,
            outcome: report?.outcome,
            verdict: report?.verdict ?? null,
            findings: report?.findings,
            updatedAt: s.endedAt ?? s.createdAt,
          };
        })
        .filter((doc) => doc.content.length > 0 || doc.summary.length > 0);
      return {
        requirement: req,
        stages,
        events,
        pendingFollowups,
        documents,
      };
    }),
  );

  registrar.handle(
    IPC_CHANNELS.REQ_PIN,
    wrapIpcHandler(RequirementScopedRequestSchema, (input) =>
      services.scheduler.pinRequirement(input.projectId, input.sessionId, input.reqId),
    ),
  );

  registrar.handle(
    IPC_CHANNELS.REQ_STOP,
    wrapIpcHandler(RequirementScopedRequestSchema, (input) =>
      services.scheduler.stopRequirement(input.projectId, input.sessionId, input.reqId),
    ),
  );

  registrar.handle(
    IPC_CHANNELS.REQ_RETRY,
    wrapIpcHandler(RequirementScopedRequestSchema, (input) =>
      services.scheduler.retryRequirement(input.projectId, input.sessionId, input.reqId),
    ),
  );

  registrar.handle(
    IPC_CHANNELS.REQ_APPROVE_STAGE,
    wrapIpcHandler(RequirementScopedRequestSchema, (input) =>
      services.scheduler.approveStage(input.projectId, input.sessionId, input.reqId),
    ),
  );

  registrar.handle(
    IPC_CHANNELS.REQ_SEND_DIRECT,
    wrapIpcHandler(RequirementSendDirectRequestSchema, (input) =>
      services.directService.sendDirectToRequirement({
        projectId: input.projectId,
        sessionId: input.sessionId,
        requirementId: input.reqId,
        actionType: input.actionType,
        message: input.message,
        targetRoleId: input.targetRoleId,
        forceReadonly: input.forceReadonly,
        images: input.images,
      }),
    ),
  );

  registrar.handle(
    IPC_CHANNELS.REQ_INTERRUPT_AND_DELIVER,
    wrapIpcHandler(RequirementScopedRequestSchema, (input) =>
      services.scheduler.interruptAndDeliver(
        input.projectId,
        input.sessionId,
        input.reqId,
      ),
    ),
  );

  registrar.handle(
    IPC_CHANNELS.REQ_COMMIT_FINAL,
    wrapIpcHandler(RequirementCommitFinalRequestSchema, async (input) =>
      services.scheduler.commitFinal({
        projectId: input.projectId,
        sessionId: input.sessionId,
        reqId: input.reqId,
        commitMessage: input.commitMessage,
        noVerify: input.noVerify,
        amend: input.amend,
      }),
    ),
  );

  registrar.handle(
    IPC_CHANNELS.REQ_ARCHIVE_FINAL,
    wrapIpcHandler(RequirementArchiveFinalRequestSchema, (input) =>
      services.scheduler.archiveFinal(input),
    ),
  );

  registrar.handle(
    IPC_CHANNELS.REQ_GET_COMMIT_CONTEXT,
    wrapIpcHandler(RequirementScopedRequestSchema, (input) =>
      services.scheduler.getCommitContext(input.projectId, input.sessionId, input.reqId),
    ),
  );

  registrar.handle(
    IPC_CHANNELS.REQ_PAUSE_ALL,
    wrapIpcHandler(ProjectOnlyRequestSchema, async (input) => ({
      pausedCount: await services.scheduler.pauseAll(input.projectId, 'manual_global'),
    })),
  );

  registrar.handle(
    IPC_CHANNELS.REQ_PAUSE_ALL_PROJECTS,
    wrapIpcHandler(z.object({}).optional(), async () => ({
      pausedCount: await services.scheduler.pauseAllProjects(),
    })),
  );

  registrar.handle(
    IPC_CHANNELS.REQ_RESUME_ALL,
    wrapIpcHandler(ProjectOnlyRequestSchema, (input) => ({
      resumedCount: services.scheduler.resumeAll(input.projectId),
    })),
  );

  registrar.handle(
    IPC_CHANNELS.REQ_RECOVER_INTERRUPTED,
    wrapIpcHandler(ProjectOnlyRequestSchema, (input) => ({
      recoveredCount: services.scheduler.recoverInterrupted(input.projectId),
    })),
  );
}
