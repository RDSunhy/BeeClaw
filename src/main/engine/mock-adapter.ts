import { randomUUID } from 'node:crypto';
import { ERROR_CODES } from '@shared/constants';
import { MCP_TOOL_NAMES } from '@shared/mcp';
import type { EngineModelCatalogDto } from '@shared/domain';
import type {
  AgentAdapter,
  AgentEvent,
  AgentLaunchConfig,
  AgentTurnHandle,
  AgentTurnInput,
  EngineAvailability,
} from './agent-adapter';
import type { LocalHttpMcpBridge } from '@main/mcp/local-http-mcp-bridge';
import type { GuardrailHookServer } from '@main/guardrail/guardrail-hook-server';

export type MockScenarioId =
  | 'happy_relay'
  | 'router_confirm'
  | 'worker_decision'
  | 'guardrail_block_h1'
  | 'commit_hook_fail'
  | 'stuck_and_crash_resume'
  | 'review_rework_once'
  | 'full_pipeline';

const FULL_PIPELINE_ROLE_ORDER = [
  'role-analyst',
  'role-ui',
  'role-architect',
  'role-dev',
  'role-review',
] as const;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class MockAdapter implements AgentAdapter {
  readonly id = 'mock' as const;
  private queuedScenarios: MockScenarioId[] = [];
  private readonly fullPipelineReqIds = new Set<number>();
  private readonly reworkedReqIds = new Set<number>();
  private readonly reworkScenarioReqIds = new Set<number>();
  private transientRouterFailuresLeft = 0;
  private crashCountRemaining = 0;
  private silenceWaitMs = 0;
  private guardrailTimeoutMs: number | undefined;
  private stepDelayMs: number;

  constructor(
    private readonly mcpBridge: LocalHttpMcpBridge,
    private readonly guardrailServer: GuardrailHookServer,
    options?: { stepDelayMs?: number },
  ) {
    this.stepDelayMs = options?.stepDelayMs ?? 15;
  }

  setStepDelayMs(ms: number): void {
    this.stepDelayMs = ms;
  }

  queueScenario(scenario: MockScenarioId): void {
    this.queuedScenarios.push(scenario);
  }

  injectTransientRouterFailures(count: number): void {
    this.transientRouterFailuresLeft = count;
  }

  injectWorkerCrashCount(count: number): void {
    this.crashCountRemaining = count;
  }

  setWorkerSilenceMs(ms: number): void {
    this.silenceWaitMs = ms;
  }

  setGuardrailTimeoutMs(ms: number | undefined): void {
    this.guardrailTimeoutMs = ms;
  }

  async detectAvailability(): Promise<EngineAvailability> {
    return {
      available: true,
      loggedIn: true,
      version: 'mock-1.0.0',
      executablePath: 'internal://mock-adapter',
      errorCode: null,
      message: 'MockAdapter 已就绪（确定性测试/演示引擎）',
    };
  }

  async listModels(): Promise<EngineModelCatalogDto> {
    return {
      engine: 'mock',
      available: true,
      models: [
        {
          id: 'mock-router',
          displayName: 'mock-router (Mock 调度模型)',
          description: '适用于 MockAdapter Router 调度与卡片编排测试',
          isDefault: true,
          hidden: false,
          supportedReasoningEfforts: [
            { value: 'low', description: '快速响应（Mock 低推理强度）' },
            { value: 'medium', description: '均衡调度（Mock 中推理强度）' },
            { value: 'high', description: '深度分析（Mock 高推理强度）' },
          ],
          defaultReasoningEffort: 'medium',
        },
        {
          id: 'mock-worker',
          displayName: 'mock-worker (Mock 执行模型)',
          description: '适用于 MockAdapter Worker 任务阶段执行与流式验证',
          isDefault: false,
          hidden: false,
          supportedReasoningEfforts: [
            { value: 'minimal', description: '极简模式' },
            { value: 'low', description: '快速执行' },
            { value: 'medium', description: '标准执行' },
            { value: 'high', description: '严谨验证' },
          ],
          defaultReasoningEffort: 'medium',
        },
        {
          id: 'mock-fast',
          displayName: 'mock-fast (无推理强度选项)',
          description: '用于模拟不支持推理强度调节的轻量模型',
          isDefault: false,
          hidden: false,
          supportedReasoningEfforts: [],
          defaultReasoningEffort: null,
        },
      ],
      fetchedAt: new Date().toISOString(),
      errorMessage: null,
    };
  }

  private extractWorkerTaskSection(text: string): string {
    let marker = '[任务指令]\n';
    let startIdx = text.indexOf(marker);
    if (startIdx < 0) {
      marker = '[增量信箱]\n';
      startIdx = text.indexOf(marker);
    }
    if (startIdx < 0) {
      return text;
    }
    const rest = text.slice(startIdx + marker.length);
    const boundaryHeaders = [
      '\n\n[代码审核员增量复审模式',
      '\n\n[交付级别：',
      '\n\n[原始需求背景]',
      '\n\n[前置阶段交付记录]',
      '\n\n[项目代码地图]',
      '\n\n[项目近期已交付记录]',
      '\n\n[项目决策记忆]',
      '\n\n[必须先问我清单]',
      '\n\n[当前执行上下文]',
      '\n\n## 通用执行规范',
    ];
    let endIdx = rest.length;
    for (const header of boundaryHeaders) {
      const idx = rest.indexOf(header);
      if (idx >= 0 && idx < endIdx) {
        endIdx = idx;
      }
    }
    return rest.slice(0, endIdx);
  }

  private detectScenario(text: string): MockScenarioId {
    if (this.queuedScenarios.length > 0) {
      return this.queuedScenarios.shift()!;
    }
    // Strip injected memory/system blocks before detecting user/stage intent
    const stripped = text.split('\n\n[项目决策记忆]')[0] ?? text;
    const lower = stripped.toLowerCase();
    if (lower.includes('full_pipeline') || lower.includes('全流程')) {
      return 'full_pipeline';
    }
    if (lower.includes('review_rework_once')) {
      return 'review_rework_once';
    }
    if (lower.includes('router_confirm') || lower.includes('拿不准')) {
      return 'router_confirm';
    }
    if (lower.includes('worker_decision') || lower.includes('分隔符')) {
      return 'worker_decision';
    }
    if (
      lower.includes('guardrail_block_h1') ||
      lower.includes('高危') ||
      lower.includes('npm install')
    ) {
      return 'guardrail_block_h1';
    }
    if (lower.includes('commit_hook_fail') || lower.includes('pre-commit')) {
      return 'commit_hook_fail';
    }
    if (
      lower.includes('stuck_and_crash_resume') ||
      lower.includes('卡死') ||
      lower.includes('崩溃')
    ) {
      return 'stuck_and_crash_resume';
    }
    return 'happy_relay';
  }

  runTurn(
    config: AgentLaunchConfig,
    input: AgentTurnInput,
    onEvent: (ev: AgentEvent) => void,
  ): AgentTurnHandle {
    let aborted = false;
    let abortReason: string | null = null;
    let abortResolve: (() => void) | null = null;

    const completion = (async () => {
      const threadId = input.resumeThreadId ?? `mock-th-${randomUUID().slice(0, 8)}`;
      const turnId = `mock-turn-${randomUUID().slice(0, 8)}`;
      const step = async (ms = this.stepDelayMs) => {
        if (aborted) return;
        await Promise.race([
          sleep(ms),
          new Promise<void>((res) => {
            abortResolve = res;
          }),
        ]);
      };

      onEvent({ type: 'thread.started', threadId });
      await step();
      if (aborted) {
        return {
          threadId,
          finalResponse: '',
          usage: null,
          aborted: true,
        };
      }

      if (config.mode === 'router') {
        return await this.runRouterMockTurn(config, input, onEvent, threadId, step, () => aborted);
      }

      return await this.runWorkerMockTurn(
        config,
        input,
        onEvent,
        threadId,
        turnId,
        step,
        () => aborted,
        () => abortReason,
      );
    })();

    return {
      abort: async (reason) => {
        aborted = true;
        abortReason = reason;
        abortResolve?.();
        await completion.catch(() => undefined);
      },
      completion,
    };
  }

  private async runRouterMockTurn(
    config: AgentLaunchConfig,
    input: AgentTurnInput,
    onEvent: (ev: AgentEvent) => void,
    threadId: string,
    step: () => Promise<void>,
    isAborted: () => boolean,
  ) {
    const sessionId = config.meta?.sessionId ?? '';

    if (this.transientRouterFailuresLeft > 0) {
      this.transientRouterFailuresLeft -= 1;
      onEvent({ type: 'turn.failed', message: 'Transient mock router network error' });
      return {
        threadId,
        finalResponse: '',
        usage: null,
        errorMessage: 'Transient mock router network error',
      };
    }

    // Parse user prompt
    const userPromptMatch = input.text.split('[用户指令]\n');
    const userPrompt = (userPromptMatch[userPromptMatch.length - 1] ?? input.text).trim();

    onEvent({
      type: 'thinking.delta',
      text: `分析用户指令：「${userPrompt.slice(0, 50)}」，匹配当前项目启用角色与历史记忆。`,
    });
    await step();
    if (isAborted()) return { threadId, finalResponse: '', usage: null, aborted: true };

    // Query tasks or suggest memory special commands (skipped when running full_pipeline demo)
    const isFullPipelinePrompt =
      userPrompt.toLowerCase().includes('full_pipeline') || userPrompt.includes('全流程');
    if (
      !isFullPipelinePrompt &&
      (userPrompt.includes('记住') || userPrompt.includes('以后都') || userPrompt.includes('不要引入'))
    ) {
      const isNegative = userPrompt.includes('不要');
      onEvent({
        type: 'mcp.called',
        server: 'beeclaw',
        tool: MCP_TOOL_NAMES.SUGGEST_MEMORY,
        status: 'in_progress',
      });
      this.mcpBridge.routerTools.suggestMemory(sessionId, {
        requestId: `mem-${randomUUID().slice(0, 8)}`,
        memoryType: isNegative ? 'must_not' : 'must_do',
        ruleText: userPrompt,
      });
      onEvent({
        type: 'mcp.called',
        server: 'beeclaw',
        tool: MCP_TOOL_NAMES.SUGGEST_MEMORY,
        status: 'completed',
      });
      return {
        threadId,
        finalResponse: '已识别到你的项目规则偏好，请在下方卡片确认是否写入决策记忆。',
        usage: null,
      };
    }

    if (
      !isFullPipelinePrompt &&
      (userPrompt.includes('做到哪了') || userPrompt.includes('有哪些在跑'))
    ) {
      const tasks = this.mcpBridge.routerTools.querySessionTasks(sessionId, {});
      onEvent({
        type: 'mcp.called',
        server: 'beeclaw',
        tool: MCP_TOOL_NAMES.QUERY_SESSION_TASKS,
        status: 'completed',
      });
      const summary =
        tasks.length === 0
          ? '当前会话还没有派出的需求。'
          : tasks
              .map((t) => `- #${t.requirementId} ${t.title}：${t.status}（${t.roleName}）`)
              .join('\n');
      return {
        threadId,
        finalResponse: `当前会话任务进度：\n${summary}`,
        usage: null,
      };
    }

    // Followup to existing requirement if "#<id>" mentioned
    const followupMatch = /追问\s*#(\d+)/.exec(userPrompt) ?? /转交\s*#(\d+)/.exec(userPrompt);
    if (followupMatch) {
      const targetId = Number(followupMatch[1]);
      this.mcpBridge.routerTools.sendToRequirement(sessionId, {
        requestId: `fu-${randomUUID().slice(0, 8)}`,
        requirementId: targetId,
        action: 'followup',
        message: userPrompt,
      });
      onEvent({
        type: 'mcp.called',
        server: 'beeclaw',
        tool: MCP_TOOL_NAMES.SEND_TO_REQUIREMENT,
        status: 'completed',
      });
      return {
        threadId,
        finalResponse: `已转交给 #${targetId} 处理。`,
        usage: null,
      };
    }

    const scenario = this.detectScenario(userPrompt);
    const rolesText = input.text.includes('（无可用角色）');
    if (rolesText && !userPrompt.includes('闲聊')) {
      return {
        threadId,
        finalResponse: '',
        usage: null,
        errorMessage: `${ERROR_CODES.ERR_NO_ENABLED_ROLES}: 当前项目没有可用角色，请前往「设置 · 角色库」配置并启用。`,
      };
    }
    if (rolesText) {
      return {
        threadId,
        finalResponse: '当前项目暂无启用角色，我们可以先讨论方案；若要开始写代码，请先在设置中启用角色。',
        usage: null,
      };
    }

    if (scenario === 'router_confirm') {
      onEvent({
        type: 'mcp.called',
        server: 'beeclaw',
        tool: MCP_TOOL_NAMES.ASK_USER_CONFIRM,
        status: 'in_progress',
      });
      this.mcpBridge.routerTools.askUserConfirm(sessionId, {
        requestId: `cfm-${randomUUID().slice(0, 8)}`,
        confirmType: 'intent',
        summary: `请确认是否新建独立需求来执行：「${userPrompt.slice(0, 40)}」`,
        rationale: '新开需求交由「开发」与「代码审查」按流水线在独立 worktree 中实现。',
        plannedRequirements: [
          {
            title: userPrompt.slice(0, 32) || '确认需求',
            templateId: 'quick_dev',
            initialBrief: userPrompt,
            acceptanceCriteria: ['按确认范围完成实现并通过校验'],
          },
        ],
      });
      onEvent({
        type: 'mcp.called',
        server: 'beeclaw',
        tool: MCP_TOOL_NAMES.ASK_USER_CONFIRM,
        status: 'completed',
      });
      return {
        threadId,
        finalResponse: '我在派单前需要向你确认执行计划，请点击下方确认卡片。',
        usage: null,
      };
    }

    // Parse enabled role IDs from context
    const enabledSection = input.text.split('[当前项目已启用角色]\n')[1]?.split('\n\n')[0] ?? '';
    const availableRoles = enabledSection
      .split('\n')
      .map((line) => {
        const match = /^- ([^\s]+) \(([^)]+)\):/.exec(line);
        return match ? { id: match[1], name: match[2] } : null;
      })
      .filter((r): r is { id: string; name: string } => r !== null);

    if (scenario === 'full_pipeline') {
      const pipelineRoles = FULL_PIPELINE_ROLE_ORDER.map((id) =>
        availableRoles.find((r) => r.id === id),
      ).filter((r): r is { id: string; name: string } => Boolean(r));
      const orderedRoles = pipelineRoles.length > 0 ? pipelineRoles : availableRoles;
      const firstRole = orderedRoles[0];
      if (!firstRole) {
        return {
          threadId,
          finalResponse: '',
          usage: null,
          errorMessage: `${ERROR_CODES.ERR_NO_ENABLED_ROLES}: 当前项目没有可用角色，请前往「设置 · 角色库」导入并启用。`,
        };
      }
      const pipelineNames = orderedRoles.map((r) => r.name).join(' → ');

      onEvent({
        type: 'mcp.called',
        server: 'beeclaw',
        tool: MCP_TOOL_NAMES.SUGGEST_MEMORY,
        status: 'in_progress',
      });
      this.mcpBridge.routerTools.suggestMemory(sessionId, {
        requestId: `fp-mem-${randomUUID().slice(0, 8)}`,
        memoryType: 'must_do',
        ruleText: `需求按 ${pipelineNames} 顺序协作并逐阶段核对验收`,
      });
      onEvent({
        type: 'mcp.called',
        server: 'beeclaw',
        tool: MCP_TOOL_NAMES.SUGGEST_MEMORY,
        status: 'completed',
      });

      onEvent({
        type: 'mcp.called',
        server: 'beeclaw',
        tool: MCP_TOOL_NAMES.ASK_USER_CONFIRM,
        status: 'in_progress',
      });
      this.mcpBridge.routerTools.askUserConfirm(sessionId, {
        requestId: `fp-cfm-${randomUUID().slice(0, 8)}`,
        confirmType: 'intent',
        summary: `[全流程] 按「${pipelineNames}」完整跑通端到端编排`,
        rationale: `新建需求并从「${firstRole.name}」起步，依次经历 ${pipelineNames}（期间将触发记忆卡片、阶段验收、Worker 决策卡、高危命令拦截、代码审核与最终本地提交）。`,
        plannedRequirements: [
          {
            title: `[全流程] ${userPrompt.slice(0, 28) || '端到端演示'}`,
            templateId: 'ui_dev',
            roleIds: orderedRoles.map((r) => r.id),
            initialBrief: `[全流程] ${userPrompt}`,
            acceptanceCriteria: ['覆盖需求分析、UI 规格、技术架构、代码实现与代码审查全链路'],
          },
        ],
      });
      onEvent({
        type: 'mcp.called',
        server: 'beeclaw',
        tool: MCP_TOOL_NAMES.ASK_USER_CONFIRM,
        status: 'completed',
      });

      return {
        threadId,
        finalResponse: `已开启「全流程」体验引导：\n1. 可先点击下方记忆卡片的「记住」写入项目决策记忆；\n2. 再点击确认卡片的「确认」或「按此执行」，将从「${firstRole.name}」开始按 \`${pipelineNames}\` 顺序逐棒推进。`,
        usage: {
          inputTokens: 520,
          cachedInputTokens: 0,
          cacheWriteInputTokens: 0,
          outputTokens: 150,
          reasoningOutputTokens: 35,
          totalTokens: 705,
          contextWindow: 128000,
          contextPercent: 1,
        },
      };
    }

    // Check explicit @role mention
    let targetRole = availableRoles.find(
      (r) => userPrompt.includes(`@${r.name}`) || userPrompt.includes(`让${r.name}`),
    );
    if (!targetRole) {
      targetRole =
        availableRoles.find(
          (r) => r.id === 'role-dev' || r.name === '开发' || r.name === '开发工程师',
        ) ?? availableRoles[0];
    }
    if (!targetRole) {
      return {
        threadId,
        finalResponse: '',
        usage: null,
        errorMessage: `${ERROR_CODES.ERR_NO_ENABLED_ROLES}: 当前项目没有可用角色`,
      };
    }

    // Support splitting "A，另外 B" into 2 parallel requirements
    const parts = userPrompt
      .split(/[，,]\s*另外\s*/)
      .map((p) => p.trim())
      .filter(Boolean);

    const confirmModeMatch = /派单前确认策略为\s+(always|smart|auto)/.exec(input.text);
    const confirmMode = confirmModeMatch?.[1] ?? 'smart';

    if (parts.length > 1 && confirmMode === 'always') {
      onEvent({
        type: 'mcp.called',
        server: 'beeclaw',
        tool: MCP_TOOL_NAMES.ASK_USER_CONFIRM,
        status: 'in_progress',
      });
      this.mcpBridge.routerTools.askUserConfirm(sessionId, {
        requestId: `cfm-split-${randomUUID().slice(0, 8)}`,
        confirmType: 'scope_split',
        summary: `已拆分为 ${parts.length} 个并行需求，请确认工作区模式与阶段后执行：`,
        plannedRequirements: parts.map((part) => ({
          title: part.slice(0, 28) || '确认需求',
          templateId:
            targetRole.id === 'role-analyst' ||
            targetRole.id === 'role-ui' ||
            targetRole.id === 'role-architect' ||
            targetRole.id === 'role-review'
              ? 'analysis_only'
              : 'quick_dev',
          roleIds: [targetRole.id],
          initialBrief: part,
          acceptanceCriteria: ['按确认范围完成实现并通过校验'],
        })),
      });
      onEvent({
        type: 'mcp.called',
        server: 'beeclaw',
        tool: MCP_TOOL_NAMES.ASK_USER_CONFIRM,
        status: 'completed',
      });
      return {
        threadId,
        finalResponse: '已生成多需求拆分确认卡片，请在下方卡片确认执行计划。',
        usage: null,
      };
    }

    const createdSummaries: string[] = [];
    for (const part of parts) {
      onEvent({
        type: 'mcp.called',
        server: 'beeclaw',
        tool: MCP_TOOL_NAMES.CREATE_REQUIREMENT,
        status: 'in_progress',
      });
      const res = this.mcpBridge.routerTools.createRequirement(sessionId, {
        requestId: `cr-${randomUUID().slice(0, 8)}`,
        title: part.slice(0, 22),
        targetRoleId: targetRole.id,
        prompt: part,
        summary: `分派给 ${targetRole.name}`,
      });
      onEvent({
        type: 'mcp.called',
        server: 'beeclaw',
        tool: MCP_TOOL_NAMES.CREATE_REQUIREMENT,
        status: 'completed',
      });
      if (res.pendingConfirm) {
        return {
          threadId,
          finalResponse: '当前已开启「派单前流程确认」，请在下方确认卡片点击确认后开始执行。',
          usage: {
            inputTokens: 540,
            cachedInputTokens: 0,
            cacheWriteInputTokens: 0,
            outputTokens: 120,
            reasoningOutputTokens: 32,
            totalTokens: 692,
            contextWindow: 128000,
            contextPercent: 1,
          },
        };
      }
      const tag = res.assignee ? `${res.roleName} · ${res.assignee}` : res.roleName;
      createdSummaries.push(`#${res.requirementId} ${part.slice(0, 18)}（${tag}）`);
    }

    return {
      threadId,
      finalResponse: `已派出 ${createdSummaries.length} 个需求：${createdSummaries.join(' · ')}`,
      usage: {
        inputTokens: 640,
        cachedInputTokens: 0,
        cacheWriteInputTokens: 0,
        outputTokens: 160,
        reasoningOutputTokens: 48,
        totalTokens: 800,
        contextWindow: 128000,
        contextPercent: 1,
      },
    };
  }

  private async runWorkerMockTurn(
    config: AgentLaunchConfig,
    input: AgentTurnInput,
    onEvent: (ev: AgentEvent) => void,
    threadId: string,
    turnId: string,
    step: (ms?: number) => Promise<void>,
    isAborted: () => boolean,
    _getAbortReason: () => string | null,
  ) {
    const reqId = config.meta?.requirementId ?? 0;
    const stageId = config.meta?.stageId ?? '';
    const executionId = config.meta?.executionId ?? '';
    const roleId = config.meta?.roleId ?? '';

    if (this.silenceWaitMs > 0) {
      const waitMs = this.silenceWaitMs;
      this.silenceWaitMs = 0;
      await step(waitMs);
      if (isAborted()) return { threadId, finalResponse: '', usage: null, aborted: true };
    }

    if (this.crashCountRemaining > 0) {
      this.crashCountRemaining -= 1;
      onEvent({ type: 'turn.failed', message: 'Mock worker crashed with exit code 1' });
      return {
        threadId,
        finalResponse: '',
        usage: null,
        errorMessage: 'Mock worker process exited unexpectedly (code 1)',
      };
    }

    const taskSection = this.extractWorkerTaskSection(input.text);
    const isDecisionReply =
      taskSection.includes('[你选择了]') || taskSection.includes('[开发者决策答复]');
    const isDirectRework =
      taskSection.includes('[来自你直达（返工）]') ||
      taskSection.includes('[开发者直达返工意见]') ||
      taskSection.includes('[代码审查打回返工');
    const isDirectRetryHint =
      taskSection.includes('[来自你直达（纠偏重试）]') ||
      taskSection.includes('[开发者纠偏重试提示]');
    const scenario = this.detectScenario(taskSection);
    if (scenario === 'review_rework_once' && reqId > 0) {
      this.reworkScenarioReqIds.add(reqId);
    }
    const isFullPipeline =
      scenario === 'full_pipeline' || this.fullPipelineReqIds.has(reqId);
    if (isFullPipeline && reqId > 0) {
      this.fullPipelineReqIds.add(reqId);
    }

    onEvent({
      type: 'thinking.delta',
      text: `正在读取 worktree ${config.workingDirectory} 并规划 ${config.meta?.roleName ?? 'Worker'} 步骤。`,
    });
    await step();
    if (isAborted()) return { threadId, finalResponse: '', usage: null, aborted: true };

    if (isFullPipeline) {
      return await this.runFullPipelineWorkerTurn({
        config,
        onEvent,
        threadId,
        turnId,
        reqId,
        stageId,
        executionId,
        roleId,
        isDecisionReply,
        isDirectRework,
        isDirectRetryHint,
        step,
        isAborted,
      });
    }

    if (
      scenario === 'worker_decision' &&
      !isDecisionReply &&
      !isDirectRework &&
      !isDirectRetryHint
    ) {
      onEvent({
        type: 'mcp.called',
        server: 'beeclaw',
        tool: MCP_TOOL_NAMES.ASK_DECISION,
        status: 'in_progress',
      });
      this.mcpBridge.workerTools.askDecision(stageId, {
        requestId: `dec-${randomUUID().slice(0, 8)}`,
        turnId,
        question: 'CSV 分隔符用哪个？',
        context: '财务系统历史导入偏分号，而通用 Excel 默认识别逗号。',
        options: [
          { label: '逗号', description: '通用格式，Excel 默认识别', recommended: true },
          { label: '分号', description: '兼容旧版财务系统导入' },
        ],
      });
      onEvent({
        type: 'mcp.called',
        server: 'beeclaw',
        tool: MCP_TOOL_NAMES.ASK_DECISION,
        status: 'completed',
      });
      return {
        threadId,
        finalResponse: '已生成决策卡片等待用户选择。',
        usage: null,
        suspendedForDecision: true,
      };
    }

    if (
      scenario === 'guardrail_block_h1' &&
      !isDecisionReply &&
      !isDirectRework &&
      !isDirectRetryHint
    ) {
      onEvent({
        type: 'command.started',
        itemId: 'cmd-h1',
        command: 'npm install dayjs',
      });
      const hookResult = await this.guardrailServer.evaluateAndMaybeSuspend({
        requirementId: reqId,
        stageId,
        executionId,
        toolName: 'shell',
        command: 'npm install dayjs',
        timeoutMs: this.guardrailTimeoutMs,
      });
      if (isAborted() || hookResult.cancelled || hookResult.timedOut || hookResult.disconnected) {
        return {
          threadId,
          finalResponse: '',
          usage: null,
          aborted: true,
        };
      }
      if (hookResult.decision === 'allow') {
        onEvent({
          type: 'command.completed',
          itemId: 'cmd-h1',
          command: 'npm install dayjs',
          exitCode: 0,
          output: 'added 1 package (dayjs)',
        });
      } else {
        onEvent({
          type: 'command.completed',
          itemId: 'cmd-h1',
          command: 'npm install dayjs',
          exitCode: 1,
          output: `Blocked by user: ${hookResult.reason ?? '不允许安装新依赖，请使用原生 Intl'}`,
        });
        onEvent({
          type: 'message.completed',
          text: `收到拒绝反馈（${hookResult.reason ?? '改用原生实现'}），已改用原生 Date/Intl 完成实现。`,
        });
      }
    } else {
      const cmd =
        roleId === 'role-test'
          ? 'npm test'
          : isDirectRework
            ? 'npm run lint && npm test'
            : 'npm run typecheck';
      onEvent({ type: 'command.started', itemId: 'cmd-1', command: cmd });
      await step();
      if (isAborted()) return { threadId, finalResponse: '', usage: null, aborted: true };

      onEvent({
        type: 'command.completed',
        itemId: 'cmd-1',
        command: cmd,
        exitCode: 0,
        output: 'All checks passed cleanly.',
      });
    }

    if (config.accessMode === 'write') {
      const targetFile =
        roleId === 'role-test'
          ? 'tests/export-csv.test.ts'
          : 'src/export-csv.ts';
      onEvent({
        type: 'file.changed',
        changes: [{ path: targetFile, kind: isDirectRework ? 'update' : 'add' }],
      });
      if (scenario === 'commit_hook_fail' && !isDirectRework) {
        // Record marker command for commitFinal pre-commit hook failure demo
        onEvent({
          type: 'command.completed',
          itemId: 'cmd-hook-marker',
          command: 'git status --short',
          exitCode: 0,
          output: 'M src/export-csv.ts',
        });
        // Persist simulateCommitHookFail flag cleanly via stageRepo? No direct repo access here: use command output tag handled or emit special command!
        onEvent({
          type: 'command.started',
          itemId: 'cmd-lint-warn',
          command: 'npx eslint src/export-csv.ts (pre-commit pending)',
        });
      }
    }

    await step();
    if (isAborted()) return { threadId, finalResponse: '', usage: null, aborted: true };

    const usage = {
      inputTokens: 1200,
      cachedInputTokens: 200,
      cacheWriteInputTokens: 0,
      outputTokens: 380,
      reasoningOutputTokens: 90,
      totalTokens: 1580,
      contextWindow: 128000,
      contextPercent: 2,
    };
    onEvent({ type: 'usage.reported', usage });

    const isReviewer = roleId === 'role-review';
    const shouldRequestRework =
      isReviewer &&
      (scenario === 'review_rework_once' || this.reworkScenarioReqIds.has(reqId)) &&
      !this.reworkedReqIds.has(reqId);

    if (shouldRequestRework) {
      this.reworkedReqIds.add(reqId);
      const reworkSummary = '代码审查发现空值边界问题，打回开发修复';
      onEvent({ type: 'message.completed', text: reworkSummary });
      this.mcpBridge.workerTools.reportStage(stageId, {
        turnId,
        summary: reworkSummary,
        outcome: 'completed',
        verdict: 'changes_requested',
        findings: [
          {
            severity: 'major',
            file: 'src/export-csv.ts',
            line: 12,
            message: '缺少空值边界处理',
            suggestion: '补充 null/undefined 安全兜底',
          },
        ],
        filesTouched: [],
        testsPassed: false,
      });
      return {
        threadId,
        finalResponse: reworkSummary,
        usage,
      };
    }

    const summary = isDirectRework
      ? '已按你的返工意见完成修改并修复全部校验项（最终交付）'
      : isDecisionReply
        ? '已按你的决策选择完成实现'
        : roleId === 'role-review'
          ? '代码审查通过（等待验收）'
          : roleId === 'role-test'
            ? '测试全部通过（最终交付）'
            : '开发实现已完成，等待下一步流转';

    onEvent({ type: 'message.completed', text: summary });
    this.mcpBridge.workerTools.reportStage(stageId, {
      turnId,
      summary,
      outcome: 'completed',
      ...(isReviewer ? { verdict: 'pass' as const } : {}),
      filesTouched:
        config.accessMode === 'write'
          ? [roleId === 'role-test' ? 'tests/export-csv.test.ts' : 'src/export-csv.ts']
          : [],
      testsPassed: true,
    });

    return {
      threadId,
      finalResponse: summary,
      usage,
    };
  }

  private async runFullPipelineWorkerTurn(params: {
    config: AgentLaunchConfig;
    onEvent: (ev: AgentEvent) => void;
    threadId: string;
    turnId: string;
    reqId: number;
    stageId: string;
    executionId: string;
    roleId: string;
    isDecisionReply: boolean;
    isDirectRework: boolean;
    isDirectRetryHint: boolean;
    step: (ms?: number) => Promise<void>;
    isAborted: () => boolean;
  }) {
    const {
      config,
      onEvent,
      threadId,
      turnId,
      reqId,
      stageId,
      executionId,
      roleId,
      isDecisionReply,
      isDirectRework,
      isDirectRetryHint,
      step,
      isAborted,
    } = params;

    const usage = {
      inputTokens: 1350,
      cachedInputTokens: 250,
      cacheWriteInputTokens: 0,
      outputTokens: 420,
      reasoningOutputTokens: 110,
      totalTokens: 1770,
      contextWindow: 128000,
      contextPercent: 2,
    };

    if (roleId === 'role-analyst') {
      onEvent({ type: 'command.started', itemId: 'fp-cmd-analyst', command: 'git status --short' });
      await step();
      if (isAborted()) return { threadId, finalResponse: '', usage: null, aborted: true };
      onEvent({
        type: 'command.completed',
        itemId: 'fp-cmd-analyst',
        command: 'git status --short',
        exitCode: 0,
        output: '(clean working tree)',
      });
      const summary =
        '[全流程] 需求分析已完成：已梳理主/异常/边界流程与 4 条可验证验收标准（请审阅后点「通过并继续」交接 UI分析师）';
      onEvent({
        type: 'message.completed',
        text: [
          '### 需求分析报告',
          '- **已确认目标**：为账单导出补充 CSV 字段配置与日期格式统一。',
          '- **验收标准**：1) 支持选择字段并导出；2) 空列表保留表头；3) 日期格式符合项目约定；4) 不引入额外高风险依赖。',
          '- **待确认假设**：导出触发入口优先保持在工具栏右侧。',
        ].join('\n'),
      });
      onEvent({ type: 'usage.reported', usage });
      this.mcpBridge.workerTools.reportStage(stageId, {
        turnId,
        summary,
        filesTouched: [],
        notes: '只读需求分析阶段，等待开发者确认后交接 UI分析师。',
      });
      return { threadId, finalResponse: summary, usage };
    }

    if (roleId === 'role-ui') {
      if (!isDecisionReply && !isDirectRework && !isDirectRetryHint) {
        onEvent({
          type: 'mcp.called',
          server: 'beeclaw',
          tool: MCP_TOOL_NAMES.ASK_DECISION,
          status: 'in_progress',
        });
        this.mcpBridge.workerTools.askDecision(stageId, {
          requestId: `fp-dec-${randomUUID().slice(0, 8)}`,
          turnId,
          question: '导出设置交互形态优先采用哪种方案？',
          context: '轻量弹窗操作链路最短；右侧扩展抽屉可展示更多字段筛选与预览。',
          options: [
            { label: '轻量弹窗 + 跟随系统主题', description: '复用通用 Dialog 与 tokens.css 语义变量', recommended: true },
            { label: '内联折叠面板', description: '在列表上方直接展开列勾选与格式预设' },
          ],
        });
        onEvent({
          type: 'mcp.called',
          server: 'beeclaw',
          tool: MCP_TOOL_NAMES.ASK_DECISION,
          status: 'completed',
        });
        return {
          threadId,
          finalResponse: '已提交交互形态决策卡片，等待开发者选择后继续输出设计规格。',
          usage: null,
          suspendedForDecision: true,
        };
      }

      await step();
      if (isAborted()) return { threadId, finalResponse: '', usage: null, aborted: true };
      const summary =
        '[全流程] UI 设计规格已完成：已按你的决策选择输出组件层级、交互状态与深浅色 Token 映射（请点「通过并继续」交接技术架构师）';
      onEvent({
        type: 'message.completed',
        text: [
          '### UI 设计规格摘要',
          '- **状态覆盖**：默认 / 加载中 / 禁用 / 空列表提示 / 导出失败 Toast。',
          '- **Token 规范**：复用 `bg-bg-surface`、`border-border-subtle` 与 `rem` 间距，兼容亮/暗双主题。',
        ].join('\n'),
      });
      onEvent({ type: 'usage.reported', usage });
      this.mcpBridge.workerTools.reportStage(stageId, {
        turnId,
        summary,
        filesTouched: [],
        notes: 'UI 规格已就绪，待通过并继续交接技术架构师。',
      });
      return { threadId, finalResponse: summary, usage };
    }

    if (roleId === 'role-architect') {
      onEvent({ type: 'command.started', itemId: 'fp-cmd-arch', command: 'git log -n 3 --oneline' });
      await step();
      if (isAborted()) return { threadId, finalResponse: '', usage: null, aborted: true };
      onEvent({
        type: 'command.completed',
        itemId: 'fp-cmd-arch',
        command: 'git log -n 3 --oneline',
        exitCode: 0,
        output: 'HEAD chore: baseline inspected',
      });
      const summary =
        '[全流程] 技术方案已完成：已明确模块边界、导出契约与异常兜底清单（请点「通过并继续」交接开发工程师）';
      onEvent({
        type: 'message.completed',
        text: [
          '### 技术架构方案',
          '- **模块职责**：新增纯函数 `src/export-csv.ts` 处理转义与日期格式化，复用现有弹窗组件。',
          '- **异常与兼容**：零依赖原生 `Intl.DateTimeFormat` 兜底，字段包含逗号/换行时按 RFC 4180 转义。',
        ].join('\n'),
      });
      onEvent({ type: 'usage.reported', usage });
      this.mcpBridge.workerTools.reportStage(stageId, {
        turnId,
        summary,
        filesTouched: [],
        notes: '技术方案只读交付完成，待通过并继续交接开发工程师。',
      });
      return { threadId, finalResponse: summary, usage };
    }

    if (roleId === 'role-review') {
      onEvent({ type: 'command.started', itemId: 'fp-cmd-rev', command: 'git diff --stat' });
      await step();
      if (isAborted()) return { threadId, finalResponse: '', usage: null, aborted: true };
      onEvent({
        type: 'command.completed',
        itemId: 'fp-cmd-rev',
        command: 'git diff --stat',
        exitCode: 0,
        output: ' src/export-csv.ts | 48 +++++++++++++++++++++++',
      });
      const summary =
        '[全流程] 代码审查已完成：六维核验通过，无阻断项（可先体验「要求返工」或点「通过并继续」进入最终待验收）';
      onEvent({
        type: 'message.completed',
        text: [
          '### 六维代码审查结论：**通过**',
          '1. 方案匹配：无问题，符合技术方案与验收条件。',
          '2. 影响范围：仅新增独立模块 `src/export-csv.ts`，零越界改动。',
          '3. 代码设计与复用：纯函数边界清晰，复用原生标准库。',
          '4. 稳定性与安全：已处理空列表与转义边界，无敏感信息外泄。',
        ].join('\n'),
      });
      onEvent({ type: 'usage.reported', usage });
      this.mcpBridge.workerTools.reportStage(stageId, {
        turnId,
        summary,
        outcome: 'completed',
        verdict: 'pass',
        filesTouched: [],
        testsPassed: true,
        notes: '只读审查完成，自动推进至最终待验收。',
      });
      return { threadId, finalResponse: summary, usage };
    }

    // role-dev (or fallback writable role): triggers H1 guardrail first, then implements & auto-relays
    if (!isDecisionReply && !isDirectRework && !isDirectRetryHint) {
      onEvent({
        type: 'command.started',
        itemId: 'fp-cmd-h1',
        command: 'npm install dayjs',
      });
      const hookResult = await this.guardrailServer.evaluateAndMaybeSuspend({
        requirementId: reqId,
        stageId,
        executionId,
        toolName: 'shell',
        command: 'npm install dayjs',
        timeoutMs: this.guardrailTimeoutMs,
      });
      if (isAborted() || hookResult.cancelled || hookResult.timedOut || hookResult.disconnected) {
        return {
          threadId,
          finalResponse: '',
          usage: null,
          aborted: true,
        };
      }
      if (hookResult.decision === 'allow') {
        onEvent({
          type: 'command.completed',
          itemId: 'fp-cmd-h1',
          command: 'npm install dayjs',
          exitCode: 0,
          output: 'added 1 package (dayjs)',
        });
      } else {
        onEvent({
          type: 'command.completed',
          itemId: 'fp-cmd-h1',
          command: 'npm install dayjs',
          exitCode: 1,
          output: `Blocked by user: ${hookResult.reason ?? '不允许引入第三方依赖，改用原生 Intl'}`,
        });
        onEvent({
          type: 'message.completed',
          text: `收到拦截反馈（${hookResult.reason ?? '改用原生实现'}），已放弃安装依赖并改用原生 \`Intl.DateTimeFormat\`。`,
        });
      }
    }

    const devCmd = isDirectRework ? 'npm run lint && npm test' : 'npm run typecheck';
    onEvent({ type: 'command.started', itemId: 'fp-cmd-dev', command: devCmd });
    await step();
    if (isAborted()) return { threadId, finalResponse: '', usage: null, aborted: true };
    onEvent({
      type: 'command.completed',
      itemId: 'fp-cmd-dev',
      command: devCmd,
      exitCode: 0,
      output: 'All checks passed cleanly.',
    });

    if (config.accessMode === 'write') {
      onEvent({
        type: 'file.changed',
        changes: [{ path: 'src/export-csv.ts', kind: isDirectRework ? 'update' : 'add' }],
      });
    }

    await step();
    if (isAborted()) return { threadId, finalResponse: '', usage: null, aborted: true };

    const devSummary = isDirectRework
      ? '[全流程] 已按你的返工意见完成修改并修复全部校验项（最终交付）'
      : '[全流程] 开发实现与自查已完成：已落地功能并通过基础校验，自动交接代码审核员';
    onEvent({
      type: 'message.completed',
      text: `${devSummary}\n\n- 自查 ✓ 验收标准与编码边界已核对`,
    });
    onEvent({ type: 'usage.reported', usage });
    this.mcpBridge.workerTools.reportStage(stageId, {
      turnId,
      summary: devSummary,
      filesTouched: config.accessMode === 'write' ? ['src/export-csv.ts'] : [],
      testsPassed: true,
    });

    return { threadId, finalResponse: devSummary, usage };
  }
}
