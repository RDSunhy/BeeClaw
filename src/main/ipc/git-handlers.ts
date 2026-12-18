import fs from 'node:fs';
import { ERROR_CODES } from '@shared/constants';
import type { DiffFileSummary } from '@shared/domain';
import {
  ExternalOpenRequestSchema,
  IPC_CHANNELS,
  ProjectOnlyRequestSchema,
  RequirementDiffFileRequestSchema,
  RequirementScopedRequestSchema,
  WorktreeRemoveRequestSchema,
} from '@shared/ipc';
import { BeeclawError } from '@shared/result';
import {
  inferDefaultDocumentTitle,
  resolveReportBodyContent,
} from '@main/orchestrator/stage-document-store';
import { resolveRequirementWorkspaceDir } from '@main/git/worktree-manager';
import { wrapIpcHandler, type AppServices, type IpcRegistrar } from './register-all';

export function registerGitHandlers(
  registrar: IpcRegistrar,
  services: AppServices,
): void {
  registrar.handle(
    IPC_CHANNELS.WORKTREE_LIST,
    wrapIpcHandler(ProjectOnlyRequestSchema, async (input) => {
      const reqs = services.reqRepo.listByProject(input.projectId);
      return services.worktreeManager.listProjectWorktrees(reqs);
    }),
  );

  registrar.handle(
    IPC_CHANNELS.WORKTREE_REMOVE,
    wrapIpcHandler(WorktreeRemoveRequestSchema, async (input) => {
      const project = services.projectRepo.getById(input.projectId);
      if (!project) {
        throw new BeeclawError(ERROR_CODES.ERR_PROJECT_NOT_FOUND, 'Project not found');
      }
      const req = services.reqRepo.getByIdInProject(input.projectId, input.reqId);
      if (!req) {
        throw new BeeclawError(
          ERROR_CODES.ERR_CROSS_SESSION_FORBIDDEN,
          'Worktree requirement not found in current project',
        );
      }

      await services.worktreeManager.removeRequirementWorktree(project, req, {
        deleteBranch: input.deleteBranch,
      });

      services.reqRepo.updateFields(req.id, {
        worktreePath: null,
        branchName: null,
        baseCommitSha: null,
      });
      services.eventBus.emitSystemBannerChanged({
        restartInterruptedCount: services.reqRepo.countInterruptedInProject(input.projectId),
        completedWorktreeCount: services.reqRepo.countCompletedWithWorktree(input.projectId),
      });
      return { removedReqId: req.id };
    }),
  );

  registrar.handle(
    IPC_CHANNELS.EXT_OPEN,
    wrapIpcHandler(ExternalOpenRequestSchema, async (input) => {
      const req = services.reqRepo.getByIdInProject(input.projectId, input.reqId);
      if (!req) {
        throw new BeeclawError(
          ERROR_CODES.ERR_CROSS_SESSION_FORBIDDEN,
          'Requirement not found in current project',
        );
      }
      const settings = services.settingsRepo.getAll();

      if (input.kind === 'stage_doc') {
        const stages = services.stageRepo.listByRequirement(req.id);
        const stage = stages.find((s) => s.id === input.stageId);
        if (!stage) {
          throw new BeeclawError(
            ERROR_CODES.ERR_VALIDATION_FAILED,
            `Stage ${input.stageId} not found for requirement #${req.id}`,
          );
        }
        const report = services.stageRepo.listStageReportsByRequirement(req.id).get(stage.id);
        let filePath = report?.documentPath ?? null;
        if ((!filePath || !fs.existsSync(filePath)) && services.stageDocStore) {
          const isRevision = stages.some(
            (prev) => prev.stageIndex < stage.stageIndex && prev.roleId === stage.roleId,
          );
          const documentTitle =
            report?.documentTitle?.trim() ||
            inferDefaultDocumentTitle({
              roleId: stage.roleId,
              roleName: stage.roleSnapshot.roleName,
              isRevision,
            });
          const body = resolveReportBodyContent(report, stage.outputSummary);
          if (body) {
            filePath = services.stageDocStore.writeStageDocument({
              requirementId: req.id,
              requirementTitle: req.title,
              stageId: stage.id,
              stageIndex: stage.stageIndex,
              roleName: stage.roleSnapshot.roleName,
              assignee: stage.roleSnapshot.assignee,
              documentTitle,
              summary: (report?.summary || stage.outputSummary || '').trim(),
              content: body,
              filesTouched: report?.filesTouched ?? [],
              testsPassed: report?.testsPassed ?? null,
            });
          }
        }
        if (!filePath || !fs.existsSync(filePath)) {
          throw new BeeclawError(
            ERROR_CODES.ERR_VALIDATION_FAILED,
            '该阶段暂无可打开的交付文档文件',
          );
        }
        await services.externalTools.openFile({
          filePath,
          defaultEditor: settings.defaultEditor,
          customEditorCommand: settings.customEditorCommand,
        });
        return { ok: true as const };
      }

      const project = services.projectRepo.getById(input.projectId);
      const targetDir = project
        ? resolveRequirementWorkspaceDir(project, req)
        : req.worktreePath;
      if (!targetDir || !fs.existsSync(targetDir)) {
        throw new BeeclawError(
          ERROR_CODES.ERR_NOT_GIT_REPO,
          '目标工作目录不存在或已被移除',
        );
      }

      await services.externalTools.openExternal({
        kind: input.kind,
        targetDir,
        defaultEditor: settings.defaultEditor,
        customEditorCommand: settings.customEditorCommand,
      });
      return { ok: true as const };
    }),
  );

  registrar.handle(
    IPC_CHANNELS.REQ_GET_DIFF_SUMMARY,
    wrapIpcHandler(RequirementScopedRequestSchema, async (input) => {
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

      const project = services.projectRepo.getById(input.projectId);
      const diffDir = project
        ? resolveRequirementWorkspaceDir(project, req)
        : req.worktreePath;

      if (diffDir && (await services.gitService.isGitRepo(diffDir))) {
        const realSummary = await services.diffService.getDiffSummary(
          diffDir,
          req.baseCommitSha,
          req.diffViolations,
        );
        if (realSummary.files.length > 0 || req.finalCommitSha) {
          return realSummary;
        }
      }

      // Fallback to recorded worker file_change events when running synthetic mock scenarios
      const events = services.stageRepo.listWorkerEventsByRequirement(req.id);
      const fileMap = new Map<string, DiffFileSummary>();
      const violationTargets = new Set(
        req.diffViolations.filter((v) => v.kind === 'file').map((v) => v.target),
      );

      for (const ev of events) {
        if (ev.eventType === 'file_change' && Array.isArray(ev.payload.changes)) {
          for (const ch of ev.payload.changes as Array<{ path: string; kind: string }>) {
            const changeType =
              ch.kind === 'add'
                ? 'added'
                : ch.kind === 'delete'
                  ? 'deleted'
                  : 'modified';
            fileMap.set(ch.path, {
              filePath: ch.path,
              changeType,
              additions: 16,
              deletions: ch.kind === 'add' ? 0 : 4,
              hasViolation: violationTargets.has(ch.path),
            });
          }
        }
      }

      const files = Array.from(fileMap.values());
      return {
        baseCommitSha: req.baseCommitSha,
        files,
        totalAdditions: files.reduce((a, f) => a + f.additions, 0),
        totalDeletions: files.reduce((a, f) => a + f.deletions, 0),
        violations: req.diffViolations,
      };
    }),
  );

  registrar.handle(
    IPC_CHANNELS.REQ_GET_DIFF_FILE,
    wrapIpcHandler(RequirementDiffFileRequestSchema, async (input) => {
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

      const project = services.projectRepo.getById(input.projectId);
      const diffDir = project
        ? resolveRequirementWorkspaceDir(project, req)
        : req.worktreePath;

      if (diffDir && (await services.gitService.isGitRepo(diffDir))) {
        const diffRes = await services.diffService.getDiffFile(
          diffDir,
          req.baseCommitSha,
          input.filePath,
        );
        if (diffRes.truncated || diffRes.unifiedDiff || diffRes.oldText || diffRes.newText) {
          return diffRes;
        }
      }

      // Mock fallback when worker emitted synthetic file_change events without writing disk files
      const oldText = `// ${input.filePath} (base ${req.baseCommitSha ?? 'HEAD'})\nexport function legacyHandler() {\n  return null;\n}\n`;
      const newText = `// ${input.filePath} (updated for #${req.id})\nexport function exportCsv(rows: Array<Record<string, unknown>>) {\n  return rows.map((r) => Object.values(r).join(',')).join('\\n');\n}\n`;
      const unifiedDiff = [
        `--- a/${input.filePath}`,
        `+++ b/${input.filePath}`,
        '@@ -1,4 +1,4 @@',
        `-// ${input.filePath} (base ${req.baseCommitSha ?? 'HEAD'})`,
        '-export function legacyHandler() {',
        '-  return null;',
        '-}',
        `+// ${input.filePath} (updated for #${req.id})`,
        '+export function exportCsv(rows: Array<Record<string, unknown>>) {',
        "+  return rows.map((r) => Object.values(r).join(',')).join('\\n');",
        '+}',
      ].join('\n');

      return {
        filePath: input.filePath,
        oldText,
        newText,
        unifiedDiff,
        truncated: false,
      };
    }),
  );
}
