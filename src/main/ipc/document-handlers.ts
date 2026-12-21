import fs from 'node:fs';
import path from 'node:path';
import { ERROR_CODES, formatRoleWithAssignee } from '@shared/constants';
import type { HandoffDocumentDto } from '@shared/domain';
import {
  DocExportRequestSchema,
  DocGetHandoffRequestSchema,
  DocOpenInBrowserRequestSchema,
  IPC_CHANNELS,
} from '@shared/ipc';
import { BeeclawError } from '@shared/result';
import {
  inferDefaultDocumentTitle,
  isRawHtmlDocument,
  renderMarkdownToStandaloneHtmlWithShiki,
  resolveReportBodyContent,
} from '@main/orchestrator/stage-document-store';
import { wrapIpcHandler, type AppServices, type IpcRegistrar } from './register-all';

function buildFallbackHandoffMarkdown(
  reqId: number,
  reqTitle: string,
  stageIndex: number,
  roleName: string,
  assignee: string,
  promptSummary: string,
): string {
  const roleLabel = formatRoleWithAssignee(roleName, assignee);
  const lines = [
    `# 阶段交接说明 · ${roleLabel}`,
    '',
    `- **需求**：#${reqId} ${reqTitle}`,
    `- **阶段序号**：阶段 ${stageIndex + 1}`,
    '',
    '## 阶段目标',
    '',
    promptSummary.trim() || '（无详细目标）',
  ];
  return lines.join('\n');
}

function sanitizeDownloadName(raw: string, ext: 'md' | 'html'): string {
  const cleaned = raw
    .trim()
    .replace(/[<>:"/\\|?*]/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 64);
  return `${cleaned || 'beeclaw-document'}.${ext}`;
}

export function registerDocumentHandlers(
  registrar: IpcRegistrar,
  services: AppServices,
): void {
  registrar.handle(
    IPC_CHANNELS.DOC_GET_HANDOFF,
    wrapIpcHandler(DocGetHandoffRequestSchema, (input): HandoffDocumentDto => {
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
      const stage = stages.find((s) => s.id === input.stageId);
      if (!stage) {
        throw new BeeclawError(
          ERROR_CODES.ERR_VALIDATION_FAILED,
          `Stage not found: ${input.stageId}`,
        );
      }
      const docStore = services.stageDocStore;
      if (!docStore) {
        throw new BeeclawError(
          ERROR_CODES.ERR_INTERNAL,
          'StageDocumentStore is not initialized',
        );
      }
      const stored = docStore.readHandoffDocument({
        requirementId: req.id,
        stageId: stage.id,
        stageIndex: stage.stageIndex,
      });
      const roleLabel = formatRoleWithAssignee(
        stage.roleSnapshot.roleName,
        stage.roleSnapshot.assignee,
      );
      const markdown =
        stored ??
        buildFallbackHandoffMarkdown(
          req.id,
          req.title,
          stage.stageIndex,
          stage.roleSnapshot.roleName,
          stage.roleSnapshot.assignee,
          stage.promptSummary,
        );
      return {
        title: `交接说明 · ${roleLabel}`,
        markdown,
        generatedAt: stage.startedAt ?? stage.createdAt,
        roleName: stage.roleSnapshot.roleName,
        assignee: stage.roleSnapshot.assignee,
      };
    }),
  );

  registrar.handle(
    IPC_CHANNELS.DOC_EXPORT,
    wrapIpcHandler(DocExportRequestSchema, async (input) => {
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
      const stage = stages.find((s) => s.id === input.stageId);
      if (!stage) {
        throw new BeeclawError(
          ERROR_CODES.ERR_VALIDATION_FAILED,
          `Stage not found: ${input.stageId}`,
        );
      }
      const docStore = services.stageDocStore;
      if (!docStore) {
        throw new BeeclawError(
          ERROR_CODES.ERR_INTERNAL,
          'StageDocumentStore is not initialized',
        );
      }

      let title = '';
      let rawText = '';

      if (input.source === 'handoff') {
        const roleLabel = formatRoleWithAssignee(
          stage.roleSnapshot.roleName,
          stage.roleSnapshot.assignee,
        );
        title = `交接说明-${roleLabel}`;
        rawText =
          docStore.readHandoffDocument({
            requirementId: req.id,
            stageId: stage.id,
            stageIndex: stage.stageIndex,
          }) ??
          buildFallbackHandoffMarkdown(
            req.id,
            req.title,
            stage.stageIndex,
            stage.roleSnapshot.roleName,
            stage.roleSnapshot.assignee,
            stage.promptSummary,
          );
      } else {
        const reports = services.stageRepo.listStageReportsByRequirement(req.id);
        const report = reports.get(stage.id);
        const isRevision = stages.some(
          (prev) => prev.stageIndex < stage.stageIndex && prev.roleId === stage.roleId,
        );
        title =
          report?.documentTitle?.trim() ||
          inferDefaultDocumentTitle({
            roleId: stage.roleId,
            roleName: stage.roleSnapshot.roleName,
            isRevision,
          });
        rawText = resolveReportBodyContent(report, stage.outputSummary);
        if (
          !rawText &&
          report?.documentPath &&
          docStore.isInsideArtifactsDir(report.documentPath) &&
          fs.existsSync(report.documentPath)
        ) {
          rawText = docStore.readDocumentFile(report.documentPath) ?? '';
        }
      }

      const defaultFileName = sanitizeDownloadName(
        `req-${req.id}-${title}`,
        input.exportFormat,
      );
      const savePath = services.dialogPort.pickDocumentSavePath
        ? await services.dialogPort.pickDocumentSavePath(defaultFileName, input.exportFormat)
        : null;
      if (!savePath) {
        return { savedPath: null };
      }

      let outputContent = rawText;
      if (input.exportFormat === 'html') {
        outputContent = isRawHtmlDocument(rawText)
          ? rawText
          : await renderMarkdownToStandaloneHtmlWithShiki(title, rawText || '（无内容）');
      }

      fs.mkdirSync(path.dirname(savePath), { recursive: true });
      fs.writeFileSync(savePath, outputContent, 'utf8');
      return { savedPath: savePath };
    }),
  );

  registrar.handle(
    IPC_CHANNELS.DOC_OPEN_IN_BROWSER,
    wrapIpcHandler(DocOpenInBrowserRequestSchema, async (input) => {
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
      const stage = stages.find((s) => s.id === input.stageId);
      if (!stage) {
        throw new BeeclawError(
          ERROR_CODES.ERR_VALIDATION_FAILED,
          `Stage not found: ${input.stageId}`,
        );
      }
      const docStore = services.stageDocStore;
      if (!docStore) {
        throw new BeeclawError(
          ERROR_CODES.ERR_INTERNAL,
          'StageDocumentStore is not initialized',
        );
      }

      const reports = services.stageRepo.listStageReportsByRequirement(req.id);
      const report = reports.get(stage.id);
      let targetPath = '';

      if (
        report?.documentPath &&
        report.documentPath.toLowerCase().endsWith('.html') &&
        docStore.isInsideArtifactsDir(report.documentPath) &&
        fs.existsSync(report.documentPath)
      ) {
        targetPath = path.resolve(report.documentPath);
      } else {
        const isRevision = stages.some(
          (prev) => prev.stageIndex < stage.stageIndex && prev.roleId === stage.roleId,
        );
        const title =
          report?.documentTitle?.trim() ||
          inferDefaultDocumentTitle({
            roleId: stage.roleId,
            roleName: stage.roleSnapshot.roleName,
            isRevision,
          });
        const body =
          (report?.documentPath && docStore.isInsideArtifactsDir(report.documentPath)
            ? docStore.readDocumentFile(report.documentPath)
            : null) ?? resolveReportBodyContent(report, stage.outputSummary);
        const previewPath = path.join(
          docStore.getArtifactsRootDir(),
          `req-${req.id}`,
          `preview-${String(stage.stageIndex + 1).padStart(2, '0')}-${stage.id}.html`,
        );
        if (!docStore.isInsideArtifactsDir(previewPath)) {
          throw new BeeclawError(
            ERROR_CODES.ERR_VALIDATION_FAILED,
            'Target HTML preview path is outside artifacts directory',
          );
        }
        fs.mkdirSync(path.dirname(previewPath), { recursive: true });
        const previewHtml = isRawHtmlDocument(body)
          ? body
          : await renderMarkdownToStandaloneHtmlWithShiki(title, body || '（无内容）');
        fs.writeFileSync(previewPath, previewHtml, 'utf8');
        targetPath = previewPath;
      }

      const openError = await services.dialogPort.openPath(targetPath);
      if (openError) {
        throw new BeeclawError(ERROR_CODES.ERR_INTERNAL, openError);
      }
      return { ok: true as const };
    }),
  );
}
