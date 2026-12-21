import { formatRoleWithAssignee } from '@shared/constants';
import type {
  BlockedAlertCardPayload,
  DecisionOption,
  GuardrailBlockCardMessagePayload,
  MemoryDto,
  MessageDto,
  PipelineGateMode,
  RequirementCardDto,
  RequirementStageDto,
  ReviewKind,
  StageDeliveryCardPayload,
  StageHandoffCardPayload,
  UpstreamDocumentChip,
  WorkerDecisionCardMessagePayload,
} from '@shared/domain';
import type { MessageUpsertedEvent } from '@shared/ipc';
import type { SessionRepository } from '@main/db/repositories/session-repository';
import type { StageReportSnapshot } from './handoff-context';
import {
  inferDefaultDocumentTitle,
  type StageDocumentStore,
} from './stage-document-store';

export function extractSummaryPoints(summary: string, notes?: string | null): string[] {
  const source = summary.trim() || notes?.trim() || '';
  if (!source) return [];

  const rawLines = source
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#') && !line.startsWith('```'))
    .map((line) => line.replace(/^[-*•]\s+/, '').replace(/^\d+[.)、]\s+/, '').trim())
    .filter(Boolean);

  if (rawLines.length >= 2) {
    return rawLines.slice(0, 5).map((l) => (l.length > 220 ? `${l.slice(0, 217)}…` : l));
  }

  const single = rawLines[0] ?? source;
  const sentences = single
    .split(/[。；;\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (sentences.length >= 2) {
    return sentences.slice(0, 5).map((s) => (s.length > 220 ? `${s.slice(0, 217)}…` : s));
  }
  return [single.length > 240 ? `${single.slice(0, 237)}…` : single];
}

export function extractStageGoals(promptSummary: string): string[] {
  const raw = promptSummary.trim();
  if (!raw) return ['按角色职责推进当前阶段任务'];
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('[验收标准]'))
    .map((l) => l.replace(/^[-*•]\s+/, '').replace(/^\d+[.)、]\s+/, '').trim())
    .filter(Boolean);
  if (lines.length === 0) return [raw.slice(0, 200)];
  return lines.slice(0, 4).map((l) => (l.length > 200 ? `${l.slice(0, 197)}…` : l));
}

export function buildHandoffBriefMarkdown(params: {
  req: RequirementCardDto;
  stage: RequirementStageDto;
  priorStages: RequirementStageDto[];
  reportsByStageId: Map<string, StageReportSnapshot>;
  memories: MemoryDto[];
  guardrailRuleNames: string[];
}): string {
  const { req, stage, priorStages, reportsByStageId, memories, guardrailRuleNames } = params;
  const roleLabel = formatRoleWithAssignee(stage.roleSnapshot.roleName, stage.roleSnapshot.assignee);
  const wsLabel =
    stage.roleSnapshot.accessMode === 'read-only'
      ? '只读沙箱'
      : req.workspaceMode === 'worktree'
        ? `独立 Worktree${req.branchName ? ` (${req.branchName})` : ''}`
        : '主工作区直改';

  const lines: string[] = [
    `# 阶段交接文档：#${req.id} ${req.title}`,
    '',
    `- **承接角色**：${roleLabel}`,
    `- **阶段编号**：阶段 ${stage.stageIndex + 1} (${stage.id})`,
    `- **执行环境**：${wsLabel}`,
    `- **来源类型**：${stage.inputSource}`,
    '',
    '## 一、本阶段任务目标',
    '',
    stage.promptSummary.trim() || '（无详细目标）',
    '',
  ];

  if (req.sourceUserText?.trim()) {
    lines.push('## 二、原始需求背景', '', req.sourceUserText.trim(), '');
  }

  lines.push('## 三、上游交付物索引与摘要', '');
  if (priorStages.length === 0) {
    lines.push('（首棒启动，暂无上游阶段交付物）', '');
  } else {
    for (const prev of priorStages) {
      const report = reportsByStageId.get(prev.id);
      const isRevision = priorStages.some(
        (s) => s.stageIndex < prev.stageIndex && s.roleId === prev.roleId,
      );
      const docTitle =
        report?.documentTitle?.trim() ||
        inferDefaultDocumentTitle({
          roleId: prev.roleId,
          roleName: prev.roleSnapshot.roleName,
          isRevision,
        });
      const prevRole = formatRoleWithAssignee(prev.roleSnapshot.roleName, prev.roleSnapshot.assignee);
      const summary = (report?.summary || prev.outputSummary || '（无摘要）').trim();
      lines.push(`### 阶段 ${prev.stageIndex + 1} · ${prevRole} · 《${docTitle}》`, '', summary, '');
      if (report?.filesTouched && report.filesTouched.length > 0) {
        lines.push(`- 涉及文件：${report.filesTouched.map((f) => `\`${f}\``).join(', ')}`, '');
      }
    }
  }

  if (memories.length > 0) {
    lines.push('## 四、命中项目决策记忆', '');
    for (const m of memories) {
      lines.push(`- **${m.memoryType === 'must_do' ? '定了的事' : '不做的事'}**：${m.content}`);
    }
    lines.push('');
  }

  if (guardrailRuleNames.length > 0) {
    lines.push('## 五、护栏与约束条件', '');
    for (const name of guardrailRuleNames) {
      lines.push(`- ${name}`);
    }
    lines.push('');
  }

  return lines.join('\n');
}

export class SessionCardPublisher {
  private onMessageUpserted?: (ev: MessageUpsertedEvent) => void;

  constructor(
    private readonly sessionRepo: SessionRepository,
    private readonly stageDocStore?: StageDocumentStore,
    onMessageUpserted?: (ev: MessageUpsertedEvent) => void,
  ) {
    this.onMessageUpserted = onMessageUpserted;
  }

  setOnMessageUpserted(cb: (ev: MessageUpsertedEvent) => void): void {
    this.onMessageUpserted = cb;
  }

  private emit(sessionId: string, message: MessageDto, mode: 'insert' | 'update'): void {
    this.onMessageUpserted?.({ sessionId, message, mode });
  }

  publishStageHandoff(params: {
    req: RequirementCardDto;
    stage: RequirementStageDto;
    allStages: RequirementStageDto[];
    reportsByStageId: Map<string, StageReportSnapshot>;
    memories: MemoryDto[];
    guardrailRuleNames: string[];
    handoffKind: StageHandoffCardPayload['handoffKind'];
    fromRoleName?: string | null;
    fromAssignee?: string | null;
    status: 'running' | 'queued';
  }): MessageDto {
    const { req, stage, allStages, reportsByStageId } = params;

    const priorStages = allStages
      .filter(
        (s) =>
          s.id !== stage.id &&
          s.stageIndex < stage.stageIndex &&
          (s.status === 'done' || s.status === 'returned'),
      )
      .sort((a, b) => a.stageIndex - b.stageIndex);

    const handoffMarkdown = buildHandoffBriefMarkdown({
      req,
      stage,
      priorStages,
      reportsByStageId,
      memories: params.memories,
      guardrailRuleNames: params.guardrailRuleNames,
    });
    this.stageDocStore?.writeHandoffDocument({
      requirementId: req.id,
      stageId: stage.id,
      stageIndex: stage.stageIndex,
      markdown: handoffMarkdown,
    });

    const existingForStage = this.sessionRepo.findLatestRequirementMessage(
      req.sessionId,
      req.id,
      'stage_handoff',
      { stageId: stage.id },
    );
    if (existingForStage && existingForStage.cardPayload) {
      const prevPayload = existingForStage.cardPayload as unknown as StageHandoffCardPayload;
      if (prevPayload.status === params.status) {
        return existingForStage;
      }
      const nextPayload: StageHandoffCardPayload = {
        ...prevPayload,
        cardVersion: (prevPayload.cardVersion ?? 1) + 1,
        status: params.status,
      };
      const updated = this.sessionRepo.updateMessage(existingForStage.id, {
        cardPayload: nextPayload as unknown as Record<string, unknown>,
      });
      if (updated) {
        this.emit(req.sessionId, updated, 'update');
        return updated;
      }
    }

    // Close any previous open stage_handoff cards for this requirement
    const existingHandoffs = this.sessionRepo.listRequirementMessagesByKind(
      req.sessionId,
      req.id,
      'stage_handoff',
    );
    for (const oldMsg of existingHandoffs) {
      if (!oldMsg.cardPayload) continue;
      const oldPayload = oldMsg.cardPayload as unknown as StageHandoffCardPayload;
      if (oldPayload.status === 'running' || oldPayload.status === 'queued') {
        const nextStatus: StageHandoffCardPayload['status'] =
          params.handoffKind === 'rework' || params.handoffKind === 'review_rework'
            ? 'returned'
            : 'completed';
        const updatedOld = this.sessionRepo.updateMessage(oldMsg.id, {
          cardPayload: {
            ...oldPayload,
            cardVersion: (oldPayload.cardVersion ?? 1) + 1,
            status: nextStatus,
          },
        });
        if (updatedOld) {
          this.emit(req.sessionId, updatedOld, 'update');
        }
      }
    }

    const upstreamDocuments: UpstreamDocumentChip[] = priorStages
      .map((prev) => {
        const report = reportsByStageId.get(prev.id);
        if (!report && !prev.outputSummary) return null;
        const isRevision = priorStages.some(
          (s) => s.stageIndex < prev.stageIndex && s.roleId === prev.roleId,
        );
        const title =
          report?.documentTitle?.trim() ||
          inferDefaultDocumentTitle({
            roleId: prev.roleId,
            roleName: prev.roleSnapshot.roleName,
            isRevision,
          });
        const format: 'md' | 'html' = report?.documentPath?.toLowerCase().endsWith('.html')
          ? 'html'
          : 'md';
        return {
          stageId: prev.id,
          title,
          roleName: prev.roleSnapshot.roleName,
          format,
        };
      })
      .filter((item): item is UpstreamDocumentChip => item !== null);

    const workspaceLabel =
      stage.roleSnapshot.accessMode === 'read-only'
        ? '只读沙箱'
        : req.workspaceMode === 'worktree'
          ? `Worktree: ${req.branchName ?? '待创建'}`
          : '主工作区直改';

    const payload: StageHandoffCardPayload = {
      cardVersion: 1,
      requirementId: req.id,
      requirementTitle: req.title,
      stageId: stage.id,
      stageIndex: stage.stageIndex,
      handoffKind: params.handoffKind,
      fromRoleName: params.fromRoleName ?? null,
      fromAssignee: params.fromAssignee ?? null,
      toRoleId: stage.roleId,
      toRoleName: stage.roleSnapshot.roleName,
      toAssignee: stage.roleSnapshot.assignee,
      workspaceMode: req.workspaceMode,
      workspaceLabel,
      branchName: req.branchName,
      upstreamDocuments,
      stageGoals: extractStageGoals(stage.promptSummary),
      status: params.status,
    };

    const inserted = this.sessionRepo.insertMessage({
      sessionId: req.sessionId,
      kind: 'stage_handoff',
      contentText: `#${req.id} ${req.title} · 交接启动 ${formatRoleWithAssignee(stage.roleSnapshot.roleName, stage.roleSnapshot.assignee)}`,
      cardPayload: payload as unknown as Record<string, unknown>,
      requirementId: req.id,
      stageId: stage.id,
    });
    this.emit(req.sessionId, inserted, 'insert');
    return inserted;
  }

  markStageHandoffStatus(
    sessionId: string,
    requirementId: number,
    stageId: string | null,
    status: StageHandoffCardPayload['status'],
  ): void {
    const msgs = this.sessionRepo.listRequirementMessagesByKind(
      sessionId,
      requirementId,
      'stage_handoff',
    );
    for (const msg of msgs) {
      if (stageId && msg.stageId !== stageId) continue;
      if (!msg.cardPayload) continue;
      const payload = msg.cardPayload as unknown as StageHandoffCardPayload;
      if (payload.status === 'running' || payload.status === 'queued') {
        const updated = this.sessionRepo.updateMessage(msg.id, {
          cardPayload: {
            ...payload,
            cardVersion: (payload.cardVersion ?? 1) + 1,
            status,
          },
        });
        if (updated) this.emit(sessionId, updated, 'update');
      }
    }
  }

  publishStageDelivery(params: {
    req: RequirementCardDto;
    stage: RequirementStageDto;
    stageReport: StageReportSnapshot | undefined;
    fallbackDocTitle: string;
    gateMode: PipelineGateMode;
    reviewKind: ReviewKind | null;
    nextRole?: { roleId: string; roleName: string; assignee: string } | null;
    diffStats?: { additions: number; deletions: number; filesCount: number } | null;
    status: StageDeliveryCardPayload['status'];
  }): MessageDto {
    const { req, stage, stageReport } = params;
    this.markStageHandoffStatus(req.sessionId, req.id, stage.id, 'completed');

    const startedMs = stage.startedAt ? Date.parse(stage.startedAt) : NaN;
    const endedMs = stage.endedAt ? Date.parse(stage.endedAt) : Date.now();
    const durationMs =
      Number.isFinite(startedMs) && Number.isFinite(endedMs) && endedMs >= startedMs
        ? endedMs - startedMs
        : null;

    const hasDocument =
      stageReport?.hasDocument !== undefined
        ? stageReport.hasDocument
        : stageReport?.deliveryMode !== 'none';
    const documentTitle = hasDocument
      ? stageReport?.documentTitle?.trim() || params.fallbackDocTitle
      : '';
    const documentPath = hasDocument ? (stageReport?.documentPath ?? null) : null;
    const documentFormat: 'md' | 'html' =
      documentPath?.toLowerCase().endsWith('.html') ||
      stage.roleSnapshot.deliverableFormat === 'html'
        ? 'html'
        : 'md';
    const summaryText = (stageReport?.summary || stage.outputSummary || req.lastReportSummary || '').trim();
    const summaryPoints = extractSummaryPoints(summaryText, stageReport?.notes);

    const payload: StageDeliveryCardPayload = {
      cardVersion: 1,
      requirementId: req.id,
      requirementTitle: req.title,
      stageId: stage.id,
      stageIndex: stage.stageIndex,
      roleId: stage.roleId,
      roleName: stage.roleSnapshot.roleName,
      assignee: stage.roleSnapshot.assignee,
      durationMs,
      gateMode: params.gateMode,
      reviewKind: params.reviewKind,
      nextRoleId: params.nextRole?.roleId ?? null,
      nextRoleName: params.nextRole?.roleName ?? null,
      nextAssignee: params.nextRole?.assignee ?? null,
      verdict: stageReport?.verdict ?? null,
      findingsCount: stageReport?.findings?.length ?? 0,
      summaryPoints,
      documentTitle,
      documentFormat,
      documentPath,
      hasDocument,
      ...(stageReport?.deliveryMode ? { deliveryMode: stageReport.deliveryMode } : {}),
      workspaceMode: req.workspaceMode,
      diffStats: params.diffStats ?? req.diffStats ?? null,
      requiresCommit: req.pipeline?.requiresCommit !== false,
      status: params.status,
    };

    const inserted = this.sessionRepo.insertMessage({
      sessionId: req.sessionId,
      kind: 'stage_delivery',
      contentText: hasDocument
        ? `#${req.id} ${req.title} · ${formatRoleWithAssignee(stage.roleSnapshot.roleName, stage.roleSnapshot.assignee)} 阶段交付：《${documentTitle}》`
        : `#${req.id} ${req.title} · ${formatRoleWithAssignee(stage.roleSnapshot.roleName, stage.roleSnapshot.assignee)} 已回复结论`,
      cardPayload: payload as unknown as Record<string, unknown>,
      requirementId: req.id,
      stageId: stage.id,
    });
    this.emit(req.sessionId, inserted, 'insert');
    return inserted;
  }

  resolveStageDelivery(params: {
    sessionId: string;
    requirementId: number;
    stageId?: string | null;
    status: StageDeliveryCardPayload['status'];
    resolvedSummary?: string;
  }): void {
    const msgs = this.sessionRepo.listRequirementMessagesByKind(
      params.sessionId,
      params.requirementId,
      'stage_delivery',
    );
    for (const msg of msgs) {
      if (params.stageId && msg.stageId !== params.stageId) continue;
      if (!msg.cardPayload) continue;
      const payload = msg.cardPayload as unknown as StageDeliveryCardPayload;
      if (
        payload.status === 'pending_stage_review' ||
        payload.status === 'pending_final_review'
      ) {
        const updated = this.sessionRepo.updateMessage(msg.id, {
          cardPayload: {
            ...payload,
            cardVersion: (payload.cardVersion ?? 1) + 1,
            status: params.status,
            ...(params.resolvedSummary ? { resolvedSummary: params.resolvedSummary } : {}),
          },
        });
        if (updated) this.emit(params.sessionId, updated, 'update');
      }
    }
  }

  publishWorkerDecision(params: {
    req: RequirementCardDto;
    stage: RequirementStageDto;
    interactionId: string;
    question: string;
    context: string;
    options: DecisionOption[];
  }): MessageDto {
    const { req, stage } = params;
    const payload: WorkerDecisionCardMessagePayload = {
      cardVersion: 1,
      requirementId: req.id,
      requirementTitle: req.title,
      stageId: stage.id,
      roleId: stage.roleId,
      roleName: stage.roleSnapshot.roleName,
      assignee: stage.roleSnapshot.assignee,
      interactionId: params.interactionId,
      question: params.question,
      context: params.context,
      options: params.options,
      status: 'pending',
    };

    const inserted = this.sessionRepo.insertMessage({
      sessionId: req.sessionId,
      kind: 'worker_decision',
      contentText: `#${req.id} ${req.title} · ${formatRoleWithAssignee(stage.roleSnapshot.roleName, stage.roleSnapshot.assignee)} 请求决策：${params.question}`,
      cardPayload: payload as unknown as Record<string, unknown>,
      requirementId: req.id,
      stageId: stage.id,
      interactionId: params.interactionId,
    });
    this.emit(req.sessionId, inserted, 'insert');
    return inserted;
  }

  resolveWorkerDecision(params: {
    sessionId: string;
    requirementId: number;
    interactionId?: string | null;
    status: 'resolved' | 'stopped' | 'expired';
    resolvedAnswer?: string;
    remembered?: boolean;
  }): void {
    const msgs = this.sessionRepo.listRequirementMessagesByKind(
      params.sessionId,
      params.requirementId,
      'worker_decision',
    );
    for (const msg of msgs) {
      if (params.interactionId && msg.interactionId !== params.interactionId) continue;
      if (!msg.cardPayload) continue;
      const payload = msg.cardPayload as unknown as WorkerDecisionCardMessagePayload;
      if (payload.status === 'pending') {
        const updated = this.sessionRepo.updateMessage(msg.id, {
          cardPayload: {
            ...payload,
            cardVersion: (payload.cardVersion ?? 1) + 1,
            status: params.status,
            ...(params.resolvedAnswer !== undefined ? { resolvedAnswer: params.resolvedAnswer } : {}),
            ...(params.remembered !== undefined ? { remembered: params.remembered } : {}),
          },
        });
        if (updated) this.emit(params.sessionId, updated, 'update');
      }
    }
  }

  publishGuardrailBlock(params: {
    req: RequirementCardDto;
    stage: RequirementStageDto;
    executionId: string;
    interactionId: string;
    ruleId: string;
    ruleName: string;
    toolName: string;
    commandOrPath: string;
    accessRequest?: GuardrailBlockCardMessagePayload['accessRequest'];
  }): MessageDto {
    const { req, stage } = params;
    const payload: GuardrailBlockCardMessagePayload = {
      cardVersion: 1,
      requirementId: req.id,
      requirementTitle: req.title,
      stageId: stage.id,
      executionId: params.executionId,
      roleId: stage.roleId,
      roleName: stage.roleSnapshot.roleName,
      assignee: stage.roleSnapshot.assignee,
      interactionId: params.interactionId,
      ruleId: params.ruleId,
      ruleName: params.ruleName,
      toolName: params.toolName,
      commandOrPath: params.commandOrPath,
      ...(params.accessRequest ? { accessRequest: params.accessRequest } : {}),
      status: 'pending',
    };

    const inserted = this.sessionRepo.insertMessage({
      sessionId: req.sessionId,
      kind: 'guardrail_block',
      contentText: `#${req.id} ${req.title} · 高危操作拦截：${params.ruleName}`,
      cardPayload: payload as unknown as Record<string, unknown>,
      requirementId: req.id,
      stageId: stage.id,
      interactionId: params.interactionId,
    });
    this.emit(req.sessionId, inserted, 'insert');
    return inserted;
  }

  resolveGuardrailBlock(params: {
    sessionId: string;
    requirementId: number;
    interactionId?: string | null;
    status: 'allowed' | 'denied' | 'stopped' | 'expired';
    resolvedReason?: string;
  }): void {
    const msgs = this.sessionRepo.listRequirementMessagesByKind(
      params.sessionId,
      params.requirementId,
      'guardrail_block',
    );
    for (const msg of msgs) {
      if (params.interactionId && msg.interactionId !== params.interactionId) continue;
      if (!msg.cardPayload) continue;
      const payload = msg.cardPayload as unknown as GuardrailBlockCardMessagePayload;
      if (payload.status === 'pending') {
        const updated = this.sessionRepo.updateMessage(msg.id, {
          cardPayload: {
            ...payload,
            cardVersion: (payload.cardVersion ?? 1) + 1,
            status: params.status,
            ...(params.resolvedReason ? { resolvedReason: params.resolvedReason } : {}),
          },
        });
        if (updated) this.emit(params.sessionId, updated, 'update');
      }
    }
  }

  publishBlockedAlert(params: {
    req: RequirementCardDto;
    stage: RequirementStageDto | null;
    severity: 'blocked' | 'failed';
    reasonSummary: string;
    documentTitle?: string | null;
    documentFormat?: 'md' | 'html';
  }): MessageDto {
    const { req, stage } = params;
    this.markStageHandoffStatus(req.sessionId, req.id, stage?.id ?? null, params.severity);

    const roleName = stage?.roleSnapshot.roleName ?? req.roleName;
    const assignee = stage?.roleSnapshot.assignee ?? req.assignee;
    const roleId = stage?.roleId ?? req.currentRoleId;
    const trimmedDocTitle = params.documentTitle?.trim();

    const payload: BlockedAlertCardPayload = {
      cardVersion: 1,
      requirementId: req.id,
      requirementTitle: req.title,
      stageId: stage?.id ?? req.currentStageId ?? null,
      roleId,
      roleName,
      assignee,
      severity: params.severity,
      reasonSummary: params.reasonSummary.trim() || '任务执行受阻',
      ...(trimmedDocTitle
        ? {
            documentTitle: trimmedDocTitle,
            documentFormat: params.documentFormat ?? 'md',
          }
        : {}),
      status: 'pending',
    };

    const inserted = this.sessionRepo.insertMessage({
      sessionId: req.sessionId,
      kind: 'blocked_alert',
      contentText: `#${req.id} ${req.title} · ${params.severity === 'failed' ? '执行失败' : '受阻提醒'}：${payload.reasonSummary}`,
      cardPayload: payload as unknown as Record<string, unknown>,
      requirementId: req.id,
      stageId: payload.stageId,
    });
    this.emit(req.sessionId, inserted, 'insert');
    return inserted;
  }

  resolveBlockedAlert(params: {
    sessionId: string;
    requirementId: number;
    status: 'retried' | 'stopped';
    retryHint?: string;
  }): void {
    const msgs = this.sessionRepo.listRequirementMessagesByKind(
      params.sessionId,
      params.requirementId,
      'blocked_alert',
    );
    for (const msg of msgs) {
      if (!msg.cardPayload) continue;
      const payload = msg.cardPayload as unknown as BlockedAlertCardPayload;
      if (payload.status === 'pending') {
        const updated = this.sessionRepo.updateMessage(msg.id, {
          cardPayload: {
            ...payload,
            cardVersion: (payload.cardVersion ?? 1) + 1,
            status: params.status,
            ...(params.retryHint ? { retryHint: params.retryHint } : {}),
          },
        });
        if (updated) this.emit(params.sessionId, updated, 'update');
      }
    }
  }

  resolveAllPendingForStop(sessionId: string, requirementId: number): void {
    this.markStageHandoffStatus(sessionId, requirementId, null, 'stopped');
    this.resolveWorkerDecision({ sessionId, requirementId, status: 'stopped' });
    this.resolveGuardrailBlock({ sessionId, requirementId, status: 'stopped' });
    this.resolveStageDelivery({
      sessionId,
      requirementId,
      status: 'stopped',
      resolvedSummary: '任务已停止',
    });
    this.resolveBlockedAlert({ sessionId, requirementId, status: 'stopped' });
  }
}
