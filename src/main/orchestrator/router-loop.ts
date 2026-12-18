import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ERROR_CODES } from '@shared/constants';
import type {
  ConfirmCardPayload,
  DispatchConfirmMode,
  DraftFile,
  DraftImage,
  DraftPaste,
  MemoryCardPayload,
  MemoryDto,
  MessageDto,
  PipelineNodeSpec,
  PipelineTemplateId,
  PlannedRequirementSpec,
  RequirementCardDto,
  RequirementChip,
  RequirementPipelineSpec,
  RoleDto,
  RoleSnapshot,
  RouterThoughtPayload,
  TokenUsageSnapshot,
  WorkspaceMode,
} from '@shared/domain';
import { buildPipelineNodeFromRole, buildPipelineSpec } from '@shared/pipeline-presets';
import { BeeclawError } from '@shared/result';
import { withTransaction, type SqliteDatabase } from '@main/db/database';
import type { AppSettingsRepository } from '@main/db/repositories/app-settings-repository';
import type { MemoryRepository } from '@main/db/repositories/memory-repository';
import type { ProjectRepository } from '@main/db/repositories/project-repository';
import type { RequirementRepository } from '@main/db/repositories/requirement-repository';
import type { RoleRepository } from '@main/db/repositories/role-repository';
import type { SessionRepository } from '@main/db/repositories/session-repository';
import type { AgentEvent, AgentTurnHandle } from '@main/engine/agent-adapter';
import type { LocalHttpMcpBridge } from '@main/mcp/local-http-mcp-bridge';
import type { ProjectCodeMapService } from './codemap-service';
import { pickRoleAssignee } from './nickname-picker';
import type { Scheduler } from './scheduler';

export interface RouterLoopCallbacks {
  onRouterStream?: (ev: {
    sessionId: string;
    messageId: string;
    phase: 'started' | 'thought' | 'text' | 'completed' | 'error' | 'aborted';
    message: MessageDto;
    meta?: Record<string, unknown>;
  }) => void;
  onMessageUpdated?: (sessionId: string, msg: MessageDto) => void;
  onRequirementUpdated?: (req: RequirementCardDto) => void;
}

export function computeEffectiveTokens(usage: TokenUsageSnapshot): number {
  return Math.max(0, usage.inputTokens - usage.cachedInputTokens) + usage.outputTokens;
}

export class RouterLoop {
  private readonly activeRouterTurns = new Map<
    string,
    { handle: AgentTurnHandle; messageId: string; aborted: boolean }
  >();
  private readonly processedChatRequests = new Map<string, { messageId: string }>();
  private readonly processedCardRequests = new Map<string, boolean>();
  private readonly sessionRouterTokens = new Map<string, number>();
  private shuttingDown = false;
  private callbacks: RouterLoopCallbacks = {};
  private retryBaseDelayMs: number;
  private codeMapService: ProjectCodeMapService | null = null;

  constructor(
    private readonly db: SqliteDatabase,
    private readonly settingsRepo: AppSettingsRepository,
    private readonly projectRepo: ProjectRepository,
    private readonly roleRepo: RoleRepository,
    private readonly sessionRepo: SessionRepository,
    private readonly reqRepo: RequirementRepository,
    private readonly memoryRepo: MemoryRepository,
    private readonly mcpBridge: LocalHttpMcpBridge,
    private readonly scheduler: Scheduler,
    retryBaseDelayMs = 1000,
    private readonly routerWorkspaceDir?: string,
    private readonly routerTurnTimeoutMs = 90_000,
  ) {
    this.retryBaseDelayMs = retryBaseDelayMs;
  }

  setCodeMapService(service: ProjectCodeMapService): void {
    this.codeMapService = service;
  }

  private resolveRouterWorkingDirectory(): string {
    const dir = this.routerWorkspaceDir ?? path.join(os.tmpdir(), 'beeclaw-router-workspace');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  setCallbacks(callbacks: RouterLoopCallbacks): void {
    this.callbacks = callbacks;
  }

  getSessionRouterTokens(sessionId: string): number {
    const cached = this.sessionRouterTokens.get(sessionId);
    if (cached !== undefined) {
      return cached;
    }
    const persisted = this.sessionRepo.getRouterTokens(sessionId);
    this.sessionRouterTokens.set(sessionId, persisted);
    return persisted;
  }

  /** Attaches/updates newly dispatched requirement chips immediately on the active Router turn message. */
  attachRequirementChipToActiveTurn(req: RequirementCardDto): void {
    const active = this.activeRouterTurns.get(req.sessionId);
    if (!active) return;
    const msg = this.sessionRepo.getMessageScoped(req.projectId, req.sessionId, active.messageId);
    if (!msg) return;

    const nextChip: RequirementChip = {
      requirementId: req.id,
      stageId: req.currentStageId ?? undefined,
      title: req.title,
      roleName: req.roleName,
      assignee: req.assignee,
      status: req.status,
    };
    const existing = msg.chips ?? [];
    const idx = existing.findIndex((c) => c.requirementId === req.id);
    const nextChips =
      idx >= 0
        ? existing.map((c, i) => (i === idx ? nextChip : c))
        : [...existing, nextChip];

    const updated = this.sessionRepo.updateMessage(active.messageId, { chips: nextChips });
    if (updated) {
      this.callbacks.onRouterStream?.({
        sessionId: req.sessionId,
        messageId: active.messageId,
        phase: 'thought',
        message: updated,
      });
    }
  }

  private addSessionRouterTokens(sessionId: string, tokens: number): void {
    if (!Number.isFinite(tokens) || tokens <= 0) return;
    const nextTotal = this.sessionRepo.addRouterTokens(sessionId, Math.round(tokens));
    this.sessionRouterTokens.set(sessionId, nextTotal);
  }

  private buildRouterStreamMeta(params: {
    model?: string;
    durationMs?: number;
    toolCallCount?: number;
    usage?: TokenUsageSnapshot | null;
    isRelay: boolean;
    requirementId?: number;
    resumed?: boolean;
    errorMessage?: string;
  }): Record<string, unknown> {
    return {
      model: params.model || null,
      isRelay: params.isRelay,
      ...(params.durationMs !== undefined ? { durationMs: params.durationMs } : {}),
      ...(params.toolCallCount !== undefined ? { toolCallCount: params.toolCallCount } : {}),
      ...(params.requirementId !== undefined ? { requirementId: params.requirementId } : {}),
      ...(params.resumed !== undefined ? { resumed: params.resumed } : {}),
      ...(params.errorMessage ? { errorMessage: params.errorMessage } : {}),
      ...(params.usage
        ? {
            turnInputTokens: params.usage.inputTokens,
            turnCachedInputTokens: params.usage.cachedInputTokens,
            turnOutputTokens: params.usage.outputTokens,
            turnEffectiveTokens: computeEffectiveTokens(params.usage),
          }
        : {}),
    };
  }

  private finalizeShutdownAbort(params: {
    sessionId: string;
    messageId: string;
    thoughtState: RouterThoughtPayload;
    startTime: number;
    model: string;
    isRelay: boolean;
    requirementId?: number;
    finalResponse?: string;
    usage?: TokenUsageSnapshot | null;
  }): void {
    params.thoughtState.status = 'aborted';
    params.thoughtState.durationMs = Date.now() - params.startTime;
    const hasThought =
      Boolean(params.thoughtState.reasoningText.trim()) ||
      params.thoughtState.toolCalls.length > 0;
    const fallbackText = params.isRelay
      ? '（应用退出，阶段流转已中断）'
      : '（应用退出，Router 生成已中断）';
    const abortedMsg = this.sessionRepo.updateMessage(params.messageId, {
      contentText: params.finalResponse?.trim() || fallbackText,
      thought: hasThought ? { ...params.thoughtState } : null,
    });
    if (abortedMsg) {
      this.callbacks.onRouterStream?.({
        sessionId: params.sessionId,
        messageId: abortedMsg.id,
        phase: 'aborted',
        message: abortedMsg,
        meta: this.buildRouterStreamMeta({
          model: params.model,
          durationMs: params.thoughtState.durationMs,
          toolCallCount: params.thoughtState.toolCalls.length,
          usage: params.usage,
          isRelay: params.isRelay,
          requirementId: params.requirementId,
        }),
      });
    }
  }

  private applyThoughtAgentEvent(params: {
    sessionId: string;
    messageId: string;
    thoughtState: RouterThoughtPayload;
    startTime: number;
    ev: AgentEvent;
    onUsage?: (usage: TokenUsageSnapshot) => void;
    onThreadStarted?: (threadId: string) => void;
  }): void {
    const { sessionId, messageId, thoughtState, startTime, ev } = params;
    thoughtState.durationMs = Date.now() - startTime;
    if (ev.type === 'thread.started') {
      params.onThreadStarted?.(ev.threadId);
    } else if (ev.type === 'thinking.delta') {
      thoughtState.reasoningText += ev.text;
      const updated = this.sessionRepo.updateMessage(messageId, {
        thought: { ...thoughtState },
      });
      if (updated) {
        this.callbacks.onRouterStream?.({
          sessionId,
          messageId: updated.id,
          phase: 'thought',
          message: updated,
        });
      }
    } else if (ev.type === 'mcp.called') {
      const existingIdx = thoughtState.toolCalls.findIndex(
        (tc) => tc.tool === ev.tool && tc.status === 'running',
      );
      const mappedStatus =
        ev.status === 'in_progress'
          ? ('running' as const)
          : ev.status === 'completed'
            ? ('completed' as const)
            : ('failed' as const);
      const entry = {
        tool: ev.tool,
        summary: ev.error ?? `${ev.tool} (${mappedStatus})`,
        status: mappedStatus,
      };
      if (existingIdx >= 0) {
        thoughtState.toolCalls[existingIdx] = entry;
      } else {
        thoughtState.toolCalls.push(entry);
      }
      const updated = this.sessionRepo.updateMessage(messageId, {
        thought: { ...thoughtState },
      });
      if (updated) {
        this.callbacks.onRouterStream?.({
          sessionId,
          messageId: updated.id,
          phase: 'thought',
          message: updated,
        });
      }
    } else if (ev.type === 'usage.reported') {
      params.onUsage?.(ev.usage);
    }
  }

  isSessionBusy(sessionId: string): boolean {
    return this.activeRouterTurns.has(sessionId);
  }

  async shutdownAll(): Promise<void> {
    this.shuttingDown = true;
    const routerEntries = Array.from(this.activeRouterTurns.values());
    for (const entry of routerEntries) {
      entry.aborted = true;
    }
    this.activeRouterTurns.clear();

    await Promise.allSettled(routerEntries.map((entry) => entry.handle.abort('stop')));
  }

  async sendMessage(input: {
    projectId: string;
    sessionId: string;
    requestId: string;
    text: string;
    images?: DraftImage[];
    files?: DraftFile[];
    pastes?: DraftPaste[];
  }): Promise<{ messageId: string; status: string }> {
    const dedupKey = `${input.sessionId}:${input.requestId}`;
    const prev = this.processedChatRequests.get(dedupKey);
    if (prev) {
      return { messageId: prev.messageId, status: 'duplicate' };
    }

    const session = this.sessionRepo.getByIdScoped(input.projectId, input.sessionId);
    if (!session) {
      throw new BeeclawError(
        ERROR_CODES.ERR_CROSS_SESSION_FORBIDDEN,
        'Session does not belong to current project',
      );
    }

    if (this.activeRouterTurns.has(input.sessionId)) {
      throw new BeeclawError(
        ERROR_CODES.ERR_ROUTER_BUSY,
        'Router 正在处理当前轮，请先等待完成或点击停止',
      );
    }

    const project = this.projectRepo.getById(input.projectId);
    if (!project) {
      throw new BeeclawError(ERROR_CODES.ERR_PROJECT_NOT_FOUND, 'Project not found');
    }

    // Any new user message invalidates pending confirm cards (CARD-02) in this session.
    const staled = this.sessionRepo.markStaleConfirmCards(input.sessionId);
    for (const staleMsg of staled) {
      this.callbacks.onMessageUpdated?.(input.sessionId, staleMsg);
    }

    const pasteJoined = (input.pastes ?? [])
      .map((p) => p.content)
      .join('\n\n');
    const fullText = [input.text.trim(), pasteJoined].filter(Boolean).join('\n\n');

    const userMsg = this.sessionRepo.insertMessage({
      sessionId: input.sessionId,
      kind: 'user',
      contentText: fullText || '（附件消息）',
      attachments:
        (input.images?.length ?? 0) > 0 ||
        (input.files?.length ?? 0) > 0 ||
        (input.pastes?.length ?? 0) > 0
          ? {
              images: input.images ?? [],
              files: input.files ?? [],
              pastes: input.pastes ?? [],
            }
          : null,
    });

    // Clear draft on send
    this.sessionRepo.saveDraft(input.projectId, input.sessionId, {
      textContent: '',
      images: [],
      files: [],
      pastes: [],
    });

    // Auto-title session from first user message
    if (session.title === '新会话' && fullText) {
      this.sessionRepo.rename(
        input.projectId,
        input.sessionId,
        fullText.slice(0, 20),
      );
    }

    this.processedChatRequests.set(dedupKey, { messageId: userMsg.id });
    this.callbacks.onRouterStream?.({
      sessionId: input.sessionId,
      messageId: userMsg.id,
      phase: 'completed',
      message: userMsg,
    });

    // Layer 0 确定性拦截（/status 状态查看、无歧义单点 @角色 直派）
    const layer0Reply = this.tryHandleDeterministicFastPath({
      projectId: input.projectId,
      sessionId: input.sessionId,
      fullText,
      sourceMessageId: userMsg.id,
    });
    if (layer0Reply) {
      return { messageId: userMsg.id, status: 'completed' };
    }

    void this.runRouterTurn({
      projectId: input.projectId,
      sessionId: input.sessionId,
      promptText: fullText,
      imagePaths: (input.images ?? []).map((img) => img.localCachePath),
      attachedFiles: input.files ?? [],
      originalRequestText: fullText,
      sourceMessageId: userMsg.id,
    });

    return { messageId: userMsg.id, status: 'processing' };
  }

  private tryHandleDeterministicFastPath(params: {
    projectId: string;
    sessionId: string;
    fullText: string;
    sourceMessageId: string;
  }): boolean {
    const trimmed = params.fullText.trim();
    if (/^\/status(?:\s|$)/i.test(trimmed)) {
      const tasks = this.reqRepo.listBySession(params.projectId, params.sessionId);
      const summary =
        tasks.length === 0
          ? '当前会话还没有派出任何需求。'
          : tasks
              .map(
                (t) =>
                  `- #${t.id} ${t.title} | status=${t.status} | role=${t.roleName} | nextOwner=${t.nextOwner} | ${t.statusSubInfo || t.lastReportSummary}`,
              )
              .join('\n');
      const replyMsg = this.sessionRepo.insertMessage({
        sessionId: params.sessionId,
        kind: 'router',
        contentText: `当前会话需求进度（/status）：\n${summary}`,
        chips: tasks.map((t) => ({
          requirementId: t.id,
          stageId: t.currentStageId ?? undefined,
          title: t.title,
          roleName: t.roleName,
          assignee: t.assignee,
          status: t.status,
        })),
      });
      this.callbacks.onRouterStream?.({
        sessionId: params.sessionId,
        messageId: replyMsg.id,
        phase: 'completed',
        message: replyMsg,
      });
      return true;
    }

    // In real Codex mode, allow `@角色 <明确单条任务>` fast dispatch without invoking Router LLM.
    const settings = this.settingsRepo.getAll();
    if (settings.routerEngine === 'mock') {
      return false;
    }
    const mentionMatch = /^@([^\s]+)\s+([\s\S]+)$/.exec(trimmed);
    if (!mentionMatch) {
      return false;
    }
    const roleMention = mentionMatch[1];
    const body = mentionMatch[2].trim();
    if (!body || body.includes('另外') || body.includes('先确认') || /#\d+/.test(body)) {
      return false;
    }
    const project = this.projectRepo.getById(params.projectId);
    if (!project) return false;
    const enabledRoles = this.roleRepo
      .listByIds(project.enabledRoleIds)
      .filter((r) => r.enabled);
    const targetRole = enabledRoles.find(
      (r) => (r.id === roleMention || r.name === roleMention) && r.routable,
    );
    if (!targetRole) {
      return false;
    }

    const res = this.mcpBridge.routerTools.createRequirement(params.sessionId, {
      requestId: `fast-${params.sourceMessageId}`,
      title: body.split('\n')[0].slice(0, 32) || targetRole.name,
      targetRoleId: targetRole.id,
      prompt: body,
      summary: `快速直派给 ${targetRole.name}`,
    });
    if (res.pendingConfirm) {
      const replyMsg = this.sessionRepo.insertMessage({
        sessionId: params.sessionId,
        kind: 'router',
        contentText: '已开启「派单前流程确认」，请确认下方计划卡片后开始执行。',
      });
      this.callbacks.onRouterStream?.({
        sessionId: params.sessionId,
        messageId: replyMsg.id,
        phase: 'completed',
        message: replyMsg,
      });
      return true;
    }
    const createdReq = this.reqRepo.getByIdUnsafe(res.requirementId);
    const replyMsg = this.sessionRepo.insertMessage({
      sessionId: params.sessionId,
      kind: 'router',
      contentText: `已通过快速指令直接创建需求 #${res.requirementId}，交由「${res.roleName} · ${res.assignee}」执行。`,
      chips: createdReq
        ? [
            {
              requirementId: createdReq.id,
              stageId: createdReq.currentStageId ?? undefined,
              title: createdReq.title,
              roleName: createdReq.roleName,
              assignee: createdReq.assignee,
              status: createdReq.status,
            },
          ]
        : null,
    });
    this.callbacks.onRouterStream?.({
      sessionId: params.sessionId,
      messageId: replyMsg.id,
      phase: 'completed',
      message: replyMsg,
    });
    return true;
  }

  async stopRouter(projectId: string, sessionId: string): Promise<boolean> {
    const session = this.sessionRepo.getByIdScoped(projectId, sessionId);
    if (!session) {
      throw new BeeclawError(
        ERROR_CODES.ERR_CROSS_SESSION_FORBIDDEN,
        'Session does not belong to current project',
      );
    }
    const active = this.activeRouterTurns.get(sessionId);
    if (active) {
      active.aborted = true;
      await active.handle.abort('user_interrupt');
      return true;
    }
    return false;
  }

  async retryChatMessage(input: {
    projectId: string;
    sessionId: string;
    messageId: string;
    requestId: string;
  }): Promise<{ messageId: string; status: string }> {
    const msg = this.sessionRepo.getMessageScoped(
      input.projectId,
      input.sessionId,
      input.messageId,
    );
    if (!msg || msg.kind !== 'error') {
      throw new BeeclawError(ERROR_CODES.ERR_VALIDATION_FAILED, 'Target error message not found');
    }
    const originalText = String(msg.cardPayload?.originalRequestText ?? msg.contentText);
    const sourceMessageId =
      typeof msg.cardPayload?.sourceMessageId === 'string'
        ? msg.cardPayload.sourceMessageId
        : null;
    const sourceMsg = sourceMessageId
      ? this.sessionRepo.getMessageScoped(input.projectId, input.sessionId, sourceMessageId)
      : null;
    return this.sendMessage({
      projectId: input.projectId,
      sessionId: input.sessionId,
      requestId: input.requestId,
      text: originalText,
      images: sourceMsg?.attachments?.images ?? [],
      files: sourceMsg?.attachments?.files ?? [],
    });
  }

  private compactSessionRollingSummary(projectId: string, sessionId: string): string {
    const allMsgs = (this.sessionRepo
      .listMessages(projectId, sessionId) ?? [])
      .filter((m) => m.kind === 'user' || m.kind === 'router' || m.kind === 'system_notice');
    let summary = this.sessionRepo.getRollingSummary(sessionId);
    if (allMsgs.length <= 16) {
      return summary;
    }

    const olderMsgs = allMsgs.slice(0, allMsgs.length - 10);
    const snippetLines = olderMsgs
      .slice(-12)
      .map((m) => {
        const who = m.kind === 'user' ? '开发者' : m.kind === 'router' ? 'Router' : '系统';
        return `- [${who}] ${m.contentText.replace(/\s+/g, ' ').slice(0, 120)}`;
      });
    const nextSummary = snippetLines.join('\n').slice(0, 1200);
    if (nextSummary && nextSummary !== summary) {
      this.sessionRepo.updateRollingSummary(sessionId, nextSummary);
      summary = nextSummary;
    }
    return summary;
  }

  private buildTurnHints(params: {
    promptText: string;
    imagePaths: string[];
    attachedFiles: DraftFile[];
    sessionTasks: RequirementCardDto[];
    dispatchConfirmMode: DispatchConfirmMode;
  }): string {
    const hints: string[] = [];
    if (params.dispatchConfirmMode === 'always') {
      hints.push('当前派单前确认策略为 always（必须先确认）：涉及新建需求时请直接调用 ask_user_confirm 给出结构化确认卡，绝不未经确认直接建单。');
    } else if (params.dispatchConfirmMode === 'auto') {
      hints.push('当前派单前确认策略为 auto（直接执行）：意图明确时可直接调用 create_requirement 立即派单。');
    } else {
      hints.push('当前派单前确认策略为 smart（智能确认）：复杂拆单或存在歧义时调用 ask_user_confirm，明确小改动可直接 create_requirement。');
    }
    if (params.imagePaths.length > 0) {
      hints.push('开发者本轮附带了图片（可能是界面截图或设计稿），若涉及页面改动建议优先规划包含 UI/开发/代码审查 的流水线。');
    }
    if (params.attachedFiles.length > 0) {
      hints.push('开发者本轮附带了本地文件，派单后系统会自动整理透传给 Worker，无需人工复制粘贴文件内容。');
    }
    const closedCount = params.sessionTasks.filter(
      (r) => r.status === 'completed' || r.status === 'stopped',
    ).length;
    if (closedCount > 0) {
      hints.push('看板中标记 reusable=false（completed/stopped）的历史任务禁止再做 followup，新需求或后续跟进请使用 create_requirement。');
    }
    if (params.promptText.length > 160 || /[；;]\s*另外|[，,]\s*另外/.test(params.promptText)) {
      hints.push('本轮诉求信息量较高或可能包含多个子目标，如存在边界取舍或需拆分需求，请优先调用 ask_user_confirm 给出结构化计划。');
    }
    return hints.length > 0
      ? `[本轮系统路由提示]\n${hints.map((h) => `- ${h}`).join('\n')}`
      : '';
  }

  private async runRouterTurn(input: {
    projectId: string;
    sessionId: string;
    promptText: string;
    imagePaths: string[];
    attachedFiles?: DraftFile[];
    originalRequestText: string;
    sourceMessageId?: string;
  }): Promise<void> {
    const settings = this.settingsRepo.getAll();
    const project = this.projectRepo.getById(input.projectId);
    const session = this.sessionRepo.getByIdScoped(input.projectId, input.sessionId);
    if (!project || !session) return;

    const adapter = this.scheduler.getAdapter(settings.routerEngine);
    if (!adapter) {
      const errMsg = this.sessionRepo.insertMessage({
        sessionId: input.sessionId,
        kind: 'error',
        contentText: `Router 引擎 ${settings.routerEngine} 不可用，请前往设置检查。`,
        cardPayload: {
          errorCode: ERROR_CODES.ERR_CODEX_AUTH_INVALID,
          message: `Router 引擎 ${settings.routerEngine} 未就绪`,
          retryable: false,
          showSettingsLink: true,
          settingsTarget: 'router',
          originalRequestText: input.originalRequestText,
          ...(input.sourceMessageId ? { sourceMessageId: input.sourceMessageId } : {}),
        },
      });
      this.callbacks.onRouterStream?.({
        sessionId: input.sessionId,
        messageId: errMsg.id,
        phase: 'error',
        message: errMsg,
      });
      return;
    }

    const enabledRoles = this.roleRepo
      .listByIds(project.enabledRoleIds)
      .filter((r) => r.enabled);
    const memories = this.memoryRepo.listEnabledByProject(project.id);
    const sessionTasks = this.reqRepo.listBySession(project.id, session.id);

    const enabledRolesHeader = `[当前项目已启用角色]\n${
      enabledRoles.length > 0
        ? enabledRoles
            .map(
              (r) =>
                `- ${r.id} (${r.name}): [权限:${r.accessMode === 'read-only' ? '只读' : '可写'} | 可单点直派:${r.routable ? '是' : '否'}] ${r.scopeSummary || r.description}${r.notScopeSummary ? ` | 不负责: ${r.notScopeSummary}` : ''}`,
            )
            .join('\n')
        : '（无可用角色）'
    }`;
    const memoriesHeader =
      memories.length > 0
        ? `[已启用决策记忆]\n${memories
            .map((m) => `- [${m.memoryType}] ${m.content}`)
            .join('\n')}`
        : '';
    const sessionTasksHeader =
      sessionTasks.length > 0
        ? `[当前会话需求看板]\n${sessionTasks
            .map((r) => {
              const reusable = r.status !== 'completed' && r.status !== 'stopped';
              return `- #${r.id} ${r.title} | status=${r.status} | role=${r.roleName} | nextOwner=${r.nextOwner} | reusable=${reusable} | summary=${r.lastReportSummary.slice(0, 140)}`;
            })
            .join('\n')}`
        : '';

    const codeMap = (this.codeMapService ?? this.scheduler.codeMapService)?.getForRouter(project) ?? '';
    const rollingSummary = this.compactSessionRollingSummary(project.id, session.id);
    const recentMsgs = (this.sessionRepo
      .listMessages(project.id, session.id) ?? [])
      .filter((m) => m.kind === 'user' || m.kind === 'router' || m.kind === 'system_notice')
      .slice(-11, -1);

    const recentDialogueHeader =
      recentMsgs.length > 0
        ? `[近期对话记录]\n${recentMsgs
            .map((m) => {
              const who = m.kind === 'user' ? '开发者' : m.kind === 'router' ? 'Router' : '系统';
              return `- [${who}] ${m.contentText.replace(/\s+/g, ' ').slice(0, 240)}`;
            })
            .join('\n')}`
        : '';

    const attachedFiles = input.attachedFiles ?? [];
    const attachmentsHeader =
      attachedFiles.length > 0 || input.imagePaths.length > 0
        ? [
            '[本轮附带材料]',
            ...(attachedFiles.length > 0
              ? [`- 文件: ${attachedFiles.map((f) => `${f.name} (${f.path})`).join(', ')}`]
              : []),
            ...(input.imagePaths.length > 0
              ? [`- 图片数量: ${input.imagePaths.length} 张`]
              : []),
          ].join('\n')
        : '';

    const turnHintsHeader = this.buildTurnHints({
      promptText: input.promptText,
      imagePaths: input.imagePaths,
      attachedFiles,
      sessionTasks,
      dispatchConfirmMode: settings.dispatchConfirmMode,
    });

    const contextHeader = [
      settings.routerSystemPrompt,
      `[项目] ${project.name} (baseBranch=${project.baseBranch})`,
      project.routerNote ? `[项目说明]\n${project.routerNote}` : '',
      codeMap,
      enabledRolesHeader,
      memoriesHeader,
      sessionTasksHeader,
      rollingSummary ? `[会话历史摘要]\n${rollingSummary}` : '',
      recentDialogueHeader,
      attachmentsHeader,
      turnHintsHeader,
    ]
      .filter(Boolean)
      .join('\n\n');

    const startTime = Date.now();
    const thoughtState: RouterThoughtPayload = {
      status: 'thinking',
      durationMs: 0,
      reasoningText: '',
      toolCalls: [],
    };

    const placeholderMsg = this.sessionRepo.insertMessage({
      sessionId: input.sessionId,
      kind: 'router',
      contentText: '',
      thought: thoughtState,
    });

    this.callbacks.onRouterStream?.({
      sessionId: input.sessionId,
      messageId: placeholderMsg.id,
      phase: 'started',
      message: placeholderMsg,
      meta: this.buildRouterStreamMeta({
        model: settings.routerModel,
        isRelay: false,
        resumed: false,
      }),
    });

    let lastError = '';
    const maxAttempts = 4; // 1 initial + up to 3 transient retries (D32)
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (this.shuttingDown) {
        this.finalizeShutdownAbort({
          sessionId: input.sessionId,
          messageId: placeholderMsg.id,
          thoughtState,
          startTime,
          model: settings.routerModel,
          isRelay: false,
        });
        return;
      }
      if (attempt > 0) {
        const delayMs = this.retryBaseDelayMs * Math.pow(2, attempt - 1);
        await new Promise((r) => setTimeout(r, delayMs));
        if (this.shuttingDown) {
          this.finalizeShutdownAbort({
            sessionId: input.sessionId,
            messageId: placeholderMsg.id,
            thoughtState,
            startTime,
            model: settings.routerModel,
            isRelay: false,
          });
          return;
        }
      }

      const turnPromptText = `${contextHeader}\n\n[用户指令]\n${input.promptText}`;

      let turnUsageRecorded = false;
      let recordedUsage: TokenUsageSnapshot | null = null;
      const handle = adapter.runTurn(
        {
          mode: 'router',
          workingDirectory: this.resolveRouterWorkingDirectory(),
          model: settings.routerModel || undefined,
          reasoningEffort: settings.routerReasoningEffort || undefined,
          accessMode: 'read-only',
          networkAccessEnabled: false,
          ephemeral: true,
          mcpServerUrl: this.mcpBridge.getRouterEndpoint(input.sessionId),
          meta: {
            projectId: project.id,
            sessionId: input.sessionId,
          },
        },
        {
          text: turnPromptText,
          images: input.imagePaths,
        },
        (ev: AgentEvent) => {
          this.applyThoughtAgentEvent({
            sessionId: input.sessionId,
            messageId: placeholderMsg.id,
            thoughtState,
            startTime,
            ev,
            onUsage: (usage) => {
              recordedUsage = usage;
              if (!turnUsageRecorded) {
                this.addSessionRouterTokens(input.sessionId, computeEffectiveTokens(usage));
                turnUsageRecorded = true;
              }
            },
          });
        },
      );

      const activeTurnEntry = {
        handle,
        messageId: placeholderMsg.id,
        aborted: false,
      };
      this.activeRouterTurns.set(input.sessionId, activeTurnEntry);

      let timedOut = false;
      const timeoutTimer = setTimeout(() => {
        timedOut = true;
        activeTurnEntry.aborted = true;
        void handle.abort('timeout');
      }, this.routerTurnTimeoutMs);

      const completion = await handle.completion.finally(() => {
        clearTimeout(timeoutTimer);
      });
      if (this.activeRouterTurns.get(input.sessionId) === activeTurnEntry) {
        this.activeRouterTurns.delete(input.sessionId);
      }
      if (this.shuttingDown) {
        this.finalizeShutdownAbort({
          sessionId: input.sessionId,
          messageId: placeholderMsg.id,
          thoughtState,
          startTime,
          model: settings.routerModel,
          isRelay: false,
          finalResponse: completion.finalResponse,
          usage: completion.usage ?? recordedUsage,
        });
        return;
      }

      if (timedOut) {
        thoughtState.status = 'aborted';
        thoughtState.durationMs = Date.now() - startTime;
        const abortedMsg = this.sessionRepo.updateMessage(placeholderMsg.id, {
          contentText: completion.finalResponse || '（Router 响应超时，已安全中止）',
          thought:
            thoughtState.reasoningText || thoughtState.toolCalls.length > 0
              ? { ...thoughtState }
              : null,
        });
        if (abortedMsg) {
          this.callbacks.onRouterStream?.({
            sessionId: input.sessionId,
            messageId: abortedMsg.id,
            phase: 'aborted',
            message: abortedMsg,
            meta: this.buildRouterStreamMeta({
              model: settings.routerModel,
              durationMs: thoughtState.durationMs,
              toolCallCount: thoughtState.toolCalls.length,
              usage: completion.usage ?? recordedUsage,
              isRelay: false,
            }),
          });
        }
        const errMsg = this.sessionRepo.insertMessage({
          sessionId: input.sessionId,
          kind: 'error',
          contentText: `Router 响应超过 ${Math.round(this.routerTurnTimeoutMs / 1000)}s 已自动超时终止，可点击重试。`,
          cardPayload: {
            errorCode: ERROR_CODES.ERR_ROUTER_TIMEOUT,
            message: `Router turn exceeded ${this.routerTurnTimeoutMs}ms timeout`,
            retryable: true,
            showSettingsLink: false,
            originalRequestText: input.originalRequestText,
            ...(input.sourceMessageId ? { sourceMessageId: input.sourceMessageId } : {}),
          },
        });
        this.callbacks.onRouterStream?.({
          sessionId: input.sessionId,
          messageId: errMsg.id,
          phase: 'error',
          message: errMsg,
        });
        return;
      }

      const wasAborted = activeTurnEntry.aborted || Boolean(completion.aborted);

      if (wasAborted) {
        thoughtState.status = 'aborted';
        thoughtState.durationMs = Date.now() - startTime;
        const abortedMsg = this.sessionRepo.updateMessage(placeholderMsg.id, {
          contentText: completion.finalResponse || '（已手动停止 Router 生成）',
          thought:
            thoughtState.reasoningText || thoughtState.toolCalls.length > 0
              ? { ...thoughtState }
              : null,
        });
        if (abortedMsg) {
          this.callbacks.onRouterStream?.({
            sessionId: input.sessionId,
            messageId: abortedMsg.id,
            phase: 'aborted',
            message: abortedMsg,
            meta: this.buildRouterStreamMeta({
              model: settings.routerModel,
              durationMs: thoughtState.durationMs,
              toolCallCount: thoughtState.toolCalls.length,
              usage: completion.usage ?? recordedUsage,
              isRelay: false,
            }),
          });
        }
        return;
      }

      if (!completion.errorMessage) {
        const finalUsage = completion.usage ?? recordedUsage;
        if (!turnUsageRecorded && completion.usage) {
          this.addSessionRouterTokens(
            input.sessionId,
            computeEffectiveTokens(completion.usage),
          );
          turnUsageRecorded = true;
        }
        thoughtState.status = 'completed';
        thoughtState.durationMs = Date.now() - startTime;
        const shouldHideThought =
          !thoughtState.reasoningText.trim() && thoughtState.toolCalls.length === 0;

        // Collect chips for requirements created/touched in this session
        const updatedSessionReqs = this.reqRepo.listBySession(project.id, input.sessionId);
        const beforeIds = new Set(sessionTasks.map((t) => t.id));
        const newlyCreated = updatedSessionReqs.filter((r) => !beforeIds.has(r.id));
        const chips: RequirementChip[] | null =
          newlyCreated.length > 0
            ? newlyCreated.map((r) => ({
                requirementId: r.id,
                stageId: r.currentStageId ?? undefined,
                title: r.title,
                roleName: r.roleName,
                assignee: r.assignee,
                status: r.status,
              }))
            : null;

        const completedMsg = this.sessionRepo.updateMessage(placeholderMsg.id, {
          contentText: completion.finalResponse || '已处理完毕。',
          thought: shouldHideThought ? null : { ...thoughtState },
          chips,
        });
        if (completedMsg) {
          this.callbacks.onRouterStream?.({
            sessionId: input.sessionId,
            messageId: completedMsg.id,
            phase: 'completed',
            message: completedMsg,
            meta: this.buildRouterStreamMeta({
              model: settings.routerModel,
              durationMs: thoughtState.durationMs,
              toolCallCount: thoughtState.toolCalls.length,
              usage: finalUsage,
              isRelay: false,
            }),
          });
        }
        return;
      }

      lastError = completion.errorMessage;
      const isNonRetryableConfigFailure =
        lastError.includes(ERROR_CODES.ERR_CODEX_AUTH_INVALID) ||
        lastError.includes(ERROR_CODES.ERR_CODEX_NOT_FOUND) ||
        lastError.includes(ERROR_CODES.ERR_CODEX_VERSION_UNSUPPORTED) ||
        lastError.includes(ERROR_CODES.ERR_CODEX_HOME_UNAVAILABLE) ||
        lastError.includes('401') ||
        lastError.includes('403') ||
        lastError.includes('ERR_NO_ENABLED_ROLES');
      if (isNonRetryableConfigFailure) {
        break;
      }
    }

    // All retries exhausted or auth/config/no-role error
    const isNoRoles = lastError.includes(ERROR_CODES.ERR_NO_ENABLED_ROLES);
    const isCliMissingOrHome =
      lastError.includes(ERROR_CODES.ERR_CODEX_NOT_FOUND) ||
      lastError.includes(ERROR_CODES.ERR_CODEX_VERSION_UNSUPPORTED) ||
      lastError.includes(ERROR_CODES.ERR_CODEX_HOME_UNAVAILABLE);
    const isAuth =
      lastError.includes(ERROR_CODES.ERR_CODEX_AUTH_INVALID) ||
      lastError.includes('401') ||
      lastError.includes('403');

    this.sessionRepo.updateMessage(placeholderMsg.id, {
      contentText: isNoRoles
        ? '当前项目没有可用角色，请先在「设置 · 角色库」创建或导入内置模板，并在项目设置中启用。'
        : `Router 调用失败：${lastError}`,
      thought: null,
    });

    const errMsg = this.sessionRepo.insertMessage({
      sessionId: input.sessionId,
      kind: 'error',
      contentText: lastError,
      cardPayload: {
        errorCode: isNoRoles
          ? ERROR_CODES.ERR_NO_ENABLED_ROLES
          : isCliMissingOrHome
            ? ERROR_CODES.ERR_CODEX_HOME_UNAVAILABLE
            : isAuth
              ? ERROR_CODES.ERR_CODEX_AUTH_INVALID
              : 'ERR_ROUTER_FAILED',
        message: lastError,
        retryable: !isAuth && !isNoRoles && !isCliMissingOrHome,
        showSettingsLink: isAuth || isNoRoles || isCliMissingOrHome,
        settingsTarget: isNoRoles ? 'roles' : isCliMissingOrHome ? 'cli' : 'router',
        originalRequestText: input.originalRequestText,
        ...(input.sourceMessageId ? { sourceMessageId: input.sourceMessageId } : {}),
      },
    });
    this.callbacks.onRouterStream?.({
      sessionId: input.sessionId,
      messageId: errMsg.id,
      phase: 'error',
      message: errMsg,
    });
  }

  resolveConfirmCard(input: {
    projectId: string;
    sessionId: string;
    msgId: string;
    cardVersion: number;
    requestId: string;
    action: 'confirm' | 'revise';
    customNote?: string;
    stepToggles?: Record<string, Record<string, boolean>>;
    workspaceModes?: Record<string, WorkspaceMode>;
    pipelineOverrides?: Record<
      string,
      {
        templateId: PipelineTemplateId;
        steps: PipelineNodeSpec[];
      }
    >;
  }): { ok: true; alreadyResolved?: boolean } {
    const dedupKey = `confirm:${input.msgId}:${input.requestId}`;
    if (this.processedCardRequests.has(dedupKey)) {
      return { ok: true, alreadyResolved: true };
    }

    if (input.action === 'revise' && this.activeRouterTurns.has(input.sessionId)) {
      throw new BeeclawError(
        ERROR_CODES.ERR_ROUTER_BUSY,
        'Router 正在处理当前轮，请先等待完成或点击停止',
      );
    }

    let updatedMsg: MessageDto | null = null;
    let resolvedPayload: ConfirmCardPayload | null = null;
    let confirmProject: ReturnType<ProjectRepository['getById']> = null;
    let confirmEnabledRoles: RoleDto[] = [];

    withTransaction(this.db, () => {
      const msg = this.sessionRepo.getMessageScoped(
        input.projectId,
        input.sessionId,
        input.msgId,
      );
      if (!msg || msg.kind !== 'confirm' || !msg.cardPayload) {
        throw new BeeclawError(
          ERROR_CODES.ERR_CROSS_SESSION_FORBIDDEN,
          'Confirm card does not belong to current session',
        );
      }

      const payload = msg.cardPayload as unknown as ConfirmCardPayload;
      if (payload.status !== 'pending' || payload.cardVersion !== input.cardVersion) {
        throw new BeeclawError(
          ERROR_CODES.ERR_INTERACTION_ALREADY_RESOLVED,
          'Confirm card has already been resolved or expired',
        );
      }

      let finalPlanned = payload.plannedRequirements;
      if (input.action === 'confirm') {
        const project = this.projectRepo.getById(input.projectId);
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
        confirmProject = project;
        confirmEnabledRoles = enabledRoles;
        const enabledById = new Map(enabledRoles.map((r) => [r.id, r]));

        finalPlanned = payload.plannedRequirements.map((spec): PlannedRequirementSpec => {
          if (spec.targetRequirementId) {
            return spec;
          }
          const override = input.pipelineOverrides?.[spec.draftKey];
          const effectiveTemplateId = override?.templateId ?? spec.templateId;
          let baseSteps: PipelineNodeSpec[];
          if (override) {
            const validRoles = override.steps
              .map((step) => {
                const role = enabledById.get(step.roleId);
                return role ? { role, step } : null;
              })
              .filter((item): item is { role: RoleDto; step: PipelineNodeSpec } => Boolean(item));
            if (validRoles.length > 0) {
              baseSteps = validRoles.map(({ role, step }, idx) => ({
                ...buildPipelineNodeFromRole(
                  role,
                  idx,
                  effectiveTemplateId === 'solo_dev'
                    ? { skippable: false, gateMode: 'auto', stageGoal: step.stageGoal }
                    : { stageGoal: step.stageGoal },
                ),
                enabled: step.enabled,
              }));
            } else {
              baseSteps = buildPipelineSpec({
                templateId: effectiveTemplateId,
                enabledRoles,
              }).nodes;
            }
          } else {
            baseSteps = spec.steps;
          }

          const toggles = input.stepToggles?.[spec.draftKey] ?? {};
          let steps = baseSteps.map((step) =>
            step.skippable && toggles[step.nodeId] !== undefined
              ? { ...step, enabled: Boolean(toggles[step.nodeId]) }
              : { ...step, enabled: step.enabled ?? true },
          );
          if (!steps.some((s) => s.enabled) && steps.length > 0) {
            steps = steps.map((s, idx) => (idx === 0 ? { ...s, enabled: true } : s));
          }

          const enabledSteps = steps.filter((s) => s.enabled);
          const firstEnabledWrite = enabledSteps.find((s) => s.accessMode === 'write');
          const firstEnabledArch = enabledSteps.find(
            (s) => s.roleId === 'role-architect' || s.roleName.includes('架构'),
          );
          const normalizedSteps = steps.map((s) =>
            s.gateMode === 'verdict_gate'
              ? {
                  ...s,
                  onChangesRequested: firstEnabledWrite
                    ? {
                        targetNodeId: firstEnabledWrite.nodeId,
                        maxRounds:
                          s.onChangesRequested?.maxRounds ??
                          (effectiveTemplateId === 'quick_dev' ? 2 : 3),
                      }
                    : undefined,
                  onDesignIssue: firstEnabledArch
                    ? { targetNodeId: firstEnabledArch.nodeId }
                    : ('ask_user' as const),
                }
              : s,
          );

          const resolvedWorkspaceMode: WorkspaceMode =
            input.workspaceModes?.[spec.draftKey] ??
            spec.workspaceMode ??
            project.defaultWorkspaceMode;

          return {
            ...spec,
            templateId: effectiveTemplateId,
            steps: normalizedSteps,
            workspaceMode: resolvedWorkspaceMode,
          };
        });
      }

      const nextPayload: ConfirmCardPayload = {
        ...payload,
        plannedRequirements: finalPlanned,
        status: input.action === 'revise' ? 'revised' : 'confirmed',
        cardVersion: payload.cardVersion + 1,
        customNote: input.customNote,
      };

      updatedMsg = this.sessionRepo.updateMessage(msg.id, {
        cardPayload: nextPayload as unknown as Record<string, unknown>,
      });
      resolvedPayload = nextPayload;
      this.processedCardRequests.set(dedupKey, true);
    });

    if (updatedMsg) {
      this.callbacks.onMessageUpdated?.(input.sessionId, updatedMsg);
    }
    if (!resolvedPayload) {
      return { ok: true };
    }

    const payload = resolvedPayload as ConfirmCardPayload;
    const sourceMsg =
      payload.sourceMessageId && payload.sourceMessageId !== 'msg-unknown'
        ? this.sessionRepo.getMessageByIdUnsafe(payload.sourceMessageId)
        : null;
    const sourcePasteText = sourceMsg?.attachments?.pastes?.length
      ? sourceMsg.attachments.pastes.map((p) => p.content).join('\n\n')
      : '';
    const sourceUserText = [sourceMsg?.contentText ?? '', sourcePasteText]
      .filter(Boolean)
      .join('\n\n');

    // action === 'revise': re-run stateless Router retaining source attachments and original request
    if (input.action === 'revise') {
      const note = input.customNote?.trim() || '请根据我的意见重新拆解规划执行步骤。';
      const revUserMsg = this.sessionRepo.insertMessage({
        sessionId: input.sessionId,
        kind: 'user',
        contentText: `[修订确认计划] ${note}`,
        attachments: sourceMsg?.attachments ?? null,
      });
      this.callbacks.onRouterStream?.({
        sessionId: input.sessionId,
        messageId: revUserMsg.id,
        phase: 'completed',
        message: revUserMsg,
      });

      const combinedPrompt = [
        sourceUserText ? `[原始需求]\n${sourceUserText}` : `[原确认计划摘要]\n${payload.summary}`,
        `[开发者修订意见]\n${note}`,
      ].join('\n\n');

      void this.runRouterTurn({
        projectId: input.projectId,
        sessionId: input.sessionId,
        promptText: combinedPrompt,
        imagePaths: (sourceMsg?.attachments?.images ?? []).map((img) => img.localCachePath),
        attachedFiles: sourceMsg?.attachments?.files ?? [],
        originalRequestText: combinedPrompt,
        sourceMessageId: revUserMsg.id,
      });
      return { ok: true };
    }

    // action === 'confirm': deterministically materialize every planned requirement into DB + Pipeline
    const project = confirmProject ?? this.projectRepo.getById(input.projectId);
    if (!project) {
      throw new BeeclawError(ERROR_CODES.ERR_PROJECT_NOT_FOUND, 'Project not found');
    }
    const enabledRoles =
      confirmEnabledRoles.length > 0
        ? confirmEnabledRoles
        : this.roleRepo.listByIds(project.enabledRoleIds).filter((r) => r.enabled);
    if (enabledRoles.length === 0) {
      throw new BeeclawError(
        ERROR_CODES.ERR_NO_ENABLED_ROLES,
        '当前项目没有可用角色，请先在「设置 · 角色库」启用角色并在项目中勾选。',
      );
    }

    const createdReqs: RequirementCardDto[] = [];
    const noteSuffix = input.customNote?.trim()
      ? `\n\n[开发者确认补充意见]\n${input.customNote.trim()}`
      : '';

    for (const spec of payload.plannedRequirements) {
      if (spec.targetRequirementId) {
        const targetReq = this.reqRepo.getByIdUnsafe(spec.targetRequirementId);
        if (targetReq && targetReq.status !== 'completed' && targetReq.status !== 'stopped') {
          this.mcpBridge.routerTools.sendToRequirement(input.sessionId, {
            requestId: `confirm-fu-${randomUUID().slice(0, 8)}`,
            requirementId: targetReq.id,
            action: 'followup',
            message: `${spec.initialBrief}${noteSuffix}`,
          });
          const refreshed = this.reqRepo.getByIdUnsafe(targetReq.id);
          if (refreshed) createdReqs.push(refreshed);
          continue;
        }
      }

      const normalizedSteps = spec.steps;
      const firstStep = normalizedSteps.find((s) => s.enabled) ?? normalizedSteps[0];
      const firstRole =
        enabledRoles.find((r) => r.id === firstStep?.roleId) ?? enabledRoles[0];
      const pipeline: RequirementPipelineSpec = {
        templateId: spec.templateId,
        requiresCommit:
          spec.templateId === 'analysis_only'
            ? false
            : normalizedSteps.some((s) => s.enabled && s.accessMode === 'write'),
        nodes: normalizedSteps,
      };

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

      const criteriaText =
        spec.acceptanceCriteria.length > 0
          ? `\n\n[验收标准]\n${spec.acceptanceCriteria
              .map((c, idx) => `${idx + 1}. ${c}`)
              .join('\n')}`
          : '';
      const promptSummary = `${spec.initialBrief}${criteriaText}${noteSuffix}`;

      const resolvedWorkspaceMode: WorkspaceMode =
        input.workspaceModes?.[spec.draftKey] ??
        spec.workspaceMode ??
        project.defaultWorkspaceMode;

      const req = this.reqRepo.createWithFirstStage({
        projectId: project.id,
        sessionId: input.sessionId,
        title: spec.title,
        roleSnapshot,
        promptSummary,
        inputSource: 'router_dispatch',
        baseBranch: project.baseBranch,
        sourceMessageId: sourceMsg?.id ?? payload.sourceMessageId ?? null,
        sourceUserText: sourceUserText || spec.initialBrief,
        pipelineTemplateId: pipeline.templateId,
        pipeline,
        currentNodeId: firstStep?.nodeId ?? null,
        workspaceMode: resolvedWorkspaceMode,
      });

      const slug =
        spec.title
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '-')
          .replace(/^-+|-+$/g, '')
          .slice(0, 24) || 'task';
      const branchName =
        resolvedWorkspaceMode === 'worktree'
          ? project.branchTemplate.replace('{id}', String(req.id)).replace('{slug}', slug)
          : null;

      const finalReq = this.reqRepo.updateFields(req.id, {
        branchName,
        lastReportSummary: `已确认执行，交由 ${firstRole.name} 起步`,
      });
      if (finalReq) {
        createdReqs.push(finalReq);
        this.callbacks.onRequirementUpdated?.(finalReq);
      }
    }

    if (createdReqs.length > 0) {
      const chips: RequirementChip[] = createdReqs.map((r) => ({
        requirementId: r.id,
        stageId: r.currentStageId ?? undefined,
        title: r.title,
        roleName: r.roleName,
        assignee: r.assignee,
        status: r.status,
      }));
      const summaryMsg = this.sessionRepo.insertMessage({
        sessionId: input.sessionId,
        kind: 'router',
        contentText: `已按确认计划创建/推进 ${createdReqs.length} 个需求：${createdReqs
          .map((r) => `#${r.id} ${r.title}（${r.roleName} · ${r.assignee}）`)
          .join(' · ')}`,
        chips,
      });
      this.callbacks.onRouterStream?.({
        sessionId: input.sessionId,
        messageId: summaryMsg.id,
        phase: 'completed',
        message: summaryMsg,
      });
      this.scheduler.scheduleNext(project.id);
    }

    return { ok: true };
  }

  resolveMemoryCard(input: {
    projectId: string;
    sessionId: string;
    msgId: string;
    cardVersion: number;
    requestId: string;
    action: 'accept' | 'reject';
    editedContent?: string;
  }): { ok: true; alreadyResolved?: boolean; memory?: MemoryDto } {
    const dedupKey = `memory:${input.msgId}:${input.requestId}`;
    if (this.processedCardRequests.has(dedupKey)) {
      return { ok: true, alreadyResolved: true };
    }

    let updatedMsg: MessageDto | null = null;
    let savedMemory: MemoryDto | undefined;

    withTransaction(this.db, () => {
      const msg = this.sessionRepo.getMessageScoped(
        input.projectId,
        input.sessionId,
        input.msgId,
      );
      if (!msg || msg.kind !== 'memory' || !msg.cardPayload) {
        throw new BeeclawError(
          ERROR_CODES.ERR_CROSS_SESSION_FORBIDDEN,
          'Memory card does not belong to current session',
        );
      }

      const payload = msg.cardPayload as unknown as MemoryCardPayload;
      if (payload.status !== 'pending' || payload.cardVersion !== input.cardVersion) {
        throw new BeeclawError(
          ERROR_CODES.ERR_INTERACTION_ALREADY_RESOLVED,
          'Memory card has already been resolved or expired',
        );
      }

      const finalContent = input.editedContent?.trim() || payload.ruleText;
      if (input.action === 'accept') {
        savedMemory = this.memoryRepo.upsert({
          projectId: input.projectId,
          memoryType: payload.memoryType,
          content: finalContent,
          source: '对话确认',
          enabled: true,
        });
      }

      const nextPayload: MemoryCardPayload = {
        ...payload,
        status: input.action === 'accept' ? 'accepted' : 'rejected',
        cardVersion: payload.cardVersion + 1,
        editedContent: input.action === 'accept' ? finalContent : undefined,
        savedMemoryId: savedMemory?.id,
      };

      updatedMsg = this.sessionRepo.updateMessage(msg.id, {
        cardPayload: nextPayload as unknown as Record<string, unknown>,
      });
      this.processedCardRequests.set(dedupKey, true);
    });

    if (updatedMsg) {
      this.callbacks.onMessageUpdated?.(input.sessionId, updatedMsg);
    }
    return { ok: true, memory: savedMemory };
  }
}
