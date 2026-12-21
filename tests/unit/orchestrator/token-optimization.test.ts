import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../../../src/main/db/database';
import { runMigrations } from '../../../src/main/db/migration-runner';
import { AppSettingsRepository } from '../../../src/main/db/repositories/app-settings-repository';
import { GuardrailRepository } from '../../../src/main/db/repositories/guardrail-repository';
import { McpIdempotencyRepository } from '../../../src/main/db/repositories/mcp-idempotency-repository';
import { MemoryRepository } from '../../../src/main/db/repositories/memory-repository';
import { ProjectRepository } from '../../../src/main/db/repositories/project-repository';
import { RequirementRepository } from '../../../src/main/db/repositories/requirement-repository';
import { RoleRepository } from '../../../src/main/db/repositories/role-repository';
import { SessionRepository } from '../../../src/main/db/repositories/session-repository';
import { StageOutboxRepository } from '../../../src/main/db/repositories/stage-outbox-repository';
import { StageRepository } from '../../../src/main/db/repositories/stage-repository';
import { WorklogRepository } from '../../../src/main/db/repositories/worklog-repository';
import { WorkerToolsService } from '../../../src/main/mcp/worker-tools';
import { ProjectCodeMapService } from '../../../src/main/orchestrator/codemap-service';
import type { StageReportSnapshot } from '../../../src/main/orchestrator/handoff-context';
import { buildPipelineSpec } from '../../../src/main/orchestrator/pipeline-engine';
import {
  buildRouterContextHeader,
  formatSessionTasksBoard,
  selectDialogueSlidingWindow,
} from '../../../src/main/orchestrator/router-context';
import { RouterLoop } from '../../../src/main/orchestrator/router-loop';
import { Scheduler } from '../../../src/main/orchestrator/scheduler';
import { SessionCardPublisher } from '../../../src/main/orchestrator/session-card-publisher';
import {
  isRawHtmlDocument,
  renderMarkdownToStandaloneHtml,
  renderMarkdownToStandaloneHtmlWithShiki,
  StageDocumentStore,
} from '../../../src/main/orchestrator/stage-document-store';
import { StageOutboxService } from '../../../src/main/orchestrator/stage-outbox-service';
import { RouterToolsService } from '../../../src/main/mcp/router-tools';
import { LocalHttpMcpBridge } from '../../../src/main/mcp/local-http-mcp-bridge';
import { GuardrailHookServer } from '../../../src/main/guardrail/guardrail-hook-server';
import { PendingGuardrailRegistry } from '../../../src/main/guardrail/mock-guardrail-handle';
import {
  computeStageRound,
  resolveEffectiveDeliveryMode,
} from '../../../src/shared/delivery-policy';
import { enhanceHtmlForIframePreview } from '../../../src/shared/html-template';
import type {
  ConfirmCardPayload,
  MessageDto,
  RequirementCardDto,
  StageDeliveryCardPayload,
} from '../../../src/shared/domain';

function makeTestDbEnv() {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'beeclaw-tokopt-'));
  const userDataDir = path.join(tmpRoot, 'userdata');
  const artifactsDir = path.join(userDataDir, 'artifacts');
  const db = openDatabase(':memory:');
  runMigrations(db, { dbPath: ':memory:' });

  const settingsRepo = new AppSettingsRepository(db);
  const projectRepo = new ProjectRepository(db);
  const roleRepo = new RoleRepository(db);
  const sessionRepo = new SessionRepository(db);
  const reqRepo = new RequirementRepository(db);
  const stageRepo = new StageRepository(db);
  const memoryRepo = new MemoryRepository(db);
  const guardrailRepo = new GuardrailRepository(db);
  const idemRepo = new McpIdempotencyRepository(db);
  const outboxRepo = new StageOutboxRepository(db);
  const worklogRepo = new WorklogRepository(db);
  const codeMapService = new ProjectCodeMapService(userDataDir);
  const stageDocStore = new StageDocumentStore(artifactsDir);

  roleRepo.importPresets();
  for (const role of roleRepo.list()) {
    roleRepo.upsert({ ...role, engine: 'mock', model: 'mock-worker' });
  }
  settingsRepo.updatePartial({
    routerEngine: 'mock',
    routerModel: 'mock-router',
    dispatchConfirmMode: 'auto',
  });

  const repoPath = path.join(tmpRoot, 'repo');
  fs.mkdirSync(repoPath, { recursive: true });
  const project = projectRepo.create({
    name: 'tokopt-proj',
    rootPath: repoPath,
    baseBranch: 'main',
    worktreeDir: path.join(tmpRoot, 'worktrees'),
    routerNote: 'D28 项目说明：核心模块位于 src/main。',
    defaultWorkspaceMode: 'direct',
    enabledRoleIds: ['role-analyst', 'role-architect', 'role-dev', 'role-review'],
    activate: true,
  });
  const session = sessionRepo.create(project.id, 'tokopt-session');

  return {
    tmpRoot,
    userDataDir,
    artifactsDir,
    db,
    settingsRepo,
    projectRepo,
    roleRepo,
    sessionRepo,
    reqRepo,
    stageRepo,
    memoryRepo,
    guardrailRepo,
    idemRepo,
    outboxRepo,
    worklogRepo,
    codeMapService,
    stageDocStore,
    project,
    session,
    cleanup: () => {
      db.close();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    },
  };
}

describe('Token optimization suite', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length > 0) {
      cleanups.pop()!();
    }
  });

  it('1. resolves deliveryLevel auto / brief / full rules and rework downgrade', () => {
    // Pure read-only Q&A / analysis_only -> none
    expect(
      resolveEffectiveDeliveryMode({
        deliveryLevel: 'auto',
        templateId: 'analysis_only',
        requiresCommit: false,
        roleRound: 1,
      }),
    ).toBe('none');

    // solo_dev -> brief
    expect(
      resolveEffectiveDeliveryMode({
        deliveryLevel: 'auto',
        templateId: 'solo_dev',
        requiresCommit: true,
        roleRound: 1,
      }),
    ).toBe('brief');

    // Rework rounds (roleRound >= 2 or reworkRound >= 1) -> brief
    expect(
      resolveEffectiveDeliveryMode({
        deliveryLevel: 'auto',
        templateId: 'standard_dev',
        requiresCommit: true,
        roleRound: 2,
      }),
    ).toBe('brief');
    expect(
      resolveEffectiveDeliveryMode({
        deliveryLevel: 'auto',
        templateId: 'quick_dev',
        requiresCommit: true,
        roleRound: 1,
        reworkRound: 1,
      }),
    ).toBe('brief');

    // Full pipeline first round -> full
    expect(
      resolveEffectiveDeliveryMode({
        deliveryLevel: 'auto',
        templateId: 'standard_dev',
        requiresCommit: true,
        roleRound: 1,
        reworkRound: 0,
      }),
    ).toBe('full');

    // Explicit overrides always win
    expect(
      resolveEffectiveDeliveryMode({
        deliveryLevel: 'full',
        templateId: 'solo_dev',
        requiresCommit: true,
        roleRound: 2,
      }),
    ).toBe('full');
    expect(
      resolveEffectiveDeliveryMode({
        deliveryLevel: 'brief',
        templateId: 'standard_dev',
        requiresCommit: true,
        roleRound: 1,
      }),
    ).toBe('brief');

    // computeStageRound handles in-place rework
    const inPlaceStages = [
      { id: 's1', roleId: 'role-dev', stageIndex: 0, inputSource: 'direct_rework' as const },
    ];
    expect(computeStageRound(inPlaceStages, inPlaceStages[0])).toBe(2);
  });

  it('1b. analysis_only emits no disk file and no attachment block; CARD-02 persists deliveryLevels override', () => {
    const env = makeTestDbEnv();
    cleanups.push(env.cleanup);

    const workerTools = new WorkerToolsService(
      env.db,
      env.reqRepo,
      env.stageRepo,
      env.idemRepo,
      env.stageDocStore,
    );
    const routerTools = new RouterToolsService(
      env.db,
      env.settingsRepo,
      env.projectRepo,
      env.roleRepo,
      env.sessionRepo,
      env.reqRepo,
      env.stageRepo,
      env.idemRepo,
    );
    routerTools.setOutboxRepository(env.outboxRepo);
    const mcpBridge = new LocalHttpMcpBridge(routerTools, workerTools);
    const guardrailServer = new GuardrailHookServer(
      env.projectRepo,
      env.reqRepo,
      env.stageRepo,
      env.guardrailRepo,
      new PendingGuardrailRegistry(),
    );
    const scheduler = new Scheduler(
      env.db,
      env.settingsRepo,
      env.projectRepo,
      env.roleRepo,
      env.sessionRepo,
      env.reqRepo,
      env.stageRepo,
      env.memoryRepo,
      mcpBridge,
      guardrailServer,
      60_000,
      { stageDocStore: env.stageDocStore, userDataDir: env.userDataDir },
    );
    const routerLoop = new RouterLoop(
      env.db,
      env.settingsRepo,
      env.projectRepo,
      env.roleRepo,
      env.sessionRepo,
      env.reqRepo,
      env.memoryRepo,
      mcpBridge,
      scheduler,
      10,
      path.join(env.userDataDir, 'router-ws'),
    );
    routerLoop.setGuardrailRepository(env.guardrailRepo);

    // Confirm card with analysis_only overridden to default auto -> creates none delivery mode
    const confirm = routerTools.askUserConfirm(env.session.id, {
      requestId: 'cfm-del-1',
      confirmType: 'intent',
      summary: '确认快查任务',
      plannedRequirements: [
        {
          title: '快查入口函数',
          templateId: 'analysis_only',
          initialBrief: '说明 bootstrap 作用',
        },
        {
          title: '完整报告覆盖',
          templateId: 'analysis_only',
          initialBrief: '输出完整架构调研',
        },
      ],
    });
    routerLoop.resolveConfirmCard({
      projectId: env.project.id,
      sessionId: env.session.id,
      msgId: confirm.cardMessageId,
      cardVersion: 1,
      requestId: 'exec-del-1',
      action: 'confirm',
      deliveryLevels: {
        'plan-1': 'auto',
        'plan-2': 'full',
      },
    });

    const cardMsg = env.sessionRepo.getMessageScoped(
      env.project.id,
      env.session.id,
      confirm.cardMessageId,
    )!;
    const cardPayload = cardMsg.cardPayload as unknown as ConfirmCardPayload;
    expect(cardPayload.plannedRequirements[0].deliveryLevel).toBe('auto');
    expect(cardPayload.plannedRequirements[1].deliveryLevel).toBe('full');

    const reqs = env.reqRepo.listBySession(env.project.id, env.session.id);
    const qaReq = reqs.find((r) => r.title === '快查入口函数')!;
    const fullReq = reqs.find((r) => r.title === '完整报告覆盖')!;
    expect(qaReq.pipeline?.deliveryLevel).toBe('auto');
    expect(fullReq.pipeline?.deliveryLevel).toBe('full');

    // Simulate worker reporting on qaReq -> no file written, hasDocument === false
    env.stageRepo.updateStage(qaReq.currentStageId!, { status: 'running' });
    env.reqRepo.updateFields(qaReq.id, { status: 'running' });
    const rep = workerTools.reportStage(qaReq.currentStageId!, {
      turnId: 'turn-qa-1',
      summary: 'bootstrap 负责初始化 SQLite、MCP 与调度器。',
    });
    expect(rep.documentPath).toBeNull();
    expect(rep.hasDocument).toBe(false);

    const publisher = new SessionCardPublisher(env.sessionRepo, env.stageDocStore);
    const latestQaReq = env.reqRepo.getByIdUnsafe(qaReq.id)!;
    const latestQaStage = env.stageRepo.getById(qaReq.currentStageId!)!;
    const reportSnapshot = env.stageRepo.listStageReportsByRequirement(qaReq.id).get(latestQaStage.id);
    const deliveryMsg = publisher.publishStageDelivery({
      req: latestQaReq,
      stage: latestQaStage,
      stageReport: reportSnapshot,
      fallbackDocTitle: '需求分析文档',
      gateMode: 'user_approve',
      reviewKind: 'final',
      status: 'pending_final_review',
    });
    const deliveryPayload = deliveryMsg.cardPayload as unknown as StageDeliveryCardPayload;
    expect(deliveryPayload.hasDocument).toBe(false);
    expect(deliveryPayload.documentTitle).toBe('');
    expect(deliveryPayload.documentPath).toBeNull();
  });

  it('2 & 3. enforces Markdown-only worker prompts (no HTML/CSS skeleton), brief <=15 lines, and review round>=2 incremental mode', () => {
    const env = makeTestDbEnv();
    cleanups.push(env.cleanup);

    const outboxService = new StageOutboxService(
      env.outboxRepo,
      env.sessionRepo,
      env.worklogRepo,
      env.codeMapService,
    );

    const devRole = env.roleRepo.getById('role-dev')!;
    const reviewRole = env.roleRepo.getById('role-review')!;
    const enabledRoles = env.roleRepo.list();

    // Case A: solo_dev + role deliverableFormat = 'html' -> still Markdown-only brief (<=15 lines), NO HTML/style skeleton instruction
    const soloReq = env.reqRepo.createWithFirstStage({
      projectId: env.project.id,
      sessionId: env.session.id,
      title: '小修改测试',
      roleSnapshot: {
        roleId: devRole.id,
        roleName: devRole.name,
        assignee: '阿码',
        engine: 'mock',
        model: 'mock-worker',
        reasoningEffort: 'medium',
        accessMode: 'write',
        guideMarkdown: 'guide',
        flowMode: 'auto',
        concurrencyLimit: 2,
        deliverableFormat: 'html',
      },
      promptSummary: '微调按钮文案',
      inputSource: 'router_dispatch',
      baseBranch: 'main',
      pipelineTemplateId: 'solo_dev',
      pipeline: buildPipelineSpec({ templateId: 'solo_dev', enabledRoles }),
      workspaceMode: 'direct',
    });
    const soloStage = env.stageRepo.getById(soloReq.currentStageId!)!;
    const soloPayload = outboxService.prepareTurnInput({
      project: env.project,
      req: soloReq,
      stage: soloStage,
      allStages: [soloStage],
      reportsByStageId: new Map(),
      memories: [],
      guardrailRuleNames: [],
      turnId: 't-solo',
      inputsDir: path.join(env.tmpRoot, 'inputs'),
      repoReadOnlyTarget: null,
      shiftHandoverFacts: null,
      freshThread: true,
    });
    expect(soloPayload.promptText).toContain('[交付级别：精简变更简报（brief）]');
    expect(soloPayload.promptText).toContain('≤15 行纯 Markdown');
    expect(soloPayload.promptText).not.toContain('原生 HTML（D75）');
    expect(soloPayload.promptText).not.toContain('自包含单文件 HTML');

    // Case B: code review round 1 -> NO incremental re-review block
    const rev1Req = env.reqRepo.createWithFirstStage({
      projectId: env.project.id,
      sessionId: env.session.id,
      title: '复审测试',
      roleSnapshot: {
        roleId: devRole.id,
        roleName: devRole.name,
        assignee: '阿码',
        engine: 'mock',
        model: 'mock-worker',
        reasoningEffort: 'medium',
        accessMode: 'write',
        guideMarkdown: '',
        flowMode: 'auto',
        concurrencyLimit: 2,
        deliverableFormat: 'html',
      },
      promptSummary: 'dev 1',
      inputSource: 'router_dispatch',
      baseBranch: 'main',
      pipelineTemplateId: 'quick_dev',
      pipeline: buildPipelineSpec({ templateId: 'quick_dev', enabledRoles }),
      workspaceMode: 'direct',
    });
    const devStage1 = env.stageRepo.updateStage(rev1Req.currentStageId!, { status: 'done' })!;
    const revStage1 = env.stageRepo.createStage({
      requirementId: rev1Req.id,
      stageIndex: 1,
      roleId: reviewRole.id,
      roleSnapshot: {
        roleId: reviewRole.id,
        roleName: reviewRole.name,
        assignee: '严哥',
        engine: 'mock',
        model: 'mock-worker',
        reasoningEffort: 'high',
        accessMode: 'read-only',
        guideMarkdown: '',
        flowMode: 'review',
        concurrencyLimit: 2,
        deliverableFormat: 'html',
      },
      status: 'running',
      inputSource: 'pipeline_advance',
      promptSummary: 'review 1',
    });

    const round1Payload = outboxService.prepareTurnInput({
      project: env.project,
      req: rev1Req,
      stage: revStage1,
      allStages: [devStage1, revStage1],
      reportsByStageId: new Map(),
      memories: [],
      guardrailRuleNames: [],
      turnId: 't-rev-1',
      inputsDir: path.join(env.tmpRoot, 'inputs-r1'),
      repoReadOnlyTarget: env.project.rootPath,
      shiftHandoverFacts: null,
      freshThread: true,
    });
    expect(round1Payload.promptText).not.toContain('增量复审模式');
    expect(round1Payload.promptText).toContain('[交付级别：完整结构化 Markdown 文档（full）]');
    expect(round1Payload.promptText).toContain('严禁输出 `<!DOCTYPE html>`');

    // Case C: code review round 2 -> injects incremental re-review constraints + previous findings + incremental files
    const revStage1Returned = env.stageRepo.updateStage(revStage1.id, { status: 'returned' })!;
    const devStage2 = env.stageRepo.createStage({
      requirementId: rev1Req.id,
      stageIndex: 2,
      roleId: devRole.id,
      roleSnapshot: devStage1.roleSnapshot,
      status: 'done',
      inputSource: 'review_rework',
      promptSummary: 'fix findings',
    });
    const revStage2 = env.stageRepo.createStage({
      requirementId: rev1Req.id,
      stageIndex: 3,
      roleId: reviewRole.id,
      roleSnapshot: revStage1.roleSnapshot,
      status: 'running',
      inputSource: 'pipeline_advance',
      promptSummary: 'review 2',
    });

    const reports = new Map<string, StageReportSnapshot>([
      [
        revStage1Returned.id,
        {
          summary: '发现 1 个主要问题',
          filesTouched: ['src/auth.ts'],
          testsPassed: false,
          verdict: 'changes_requested',
          findings: [
            {
              severity: 'major',
              file: 'src/auth.ts',
              line: 42,
              message: '未校验过期令牌',
              suggestion: '补充 exp 检查',
            },
          ],
          notes: 'review notes',
          documentPath: '/tmp/02-review.md',
        },
      ],
      [
        devStage2.id,
        {
          summary: '已补充 exp 检查',
          filesTouched: ['src/auth.ts', 'tests/auth.test.ts'],
          testsPassed: true,
          notes: 'dev2 notes',
          documentPath: '/tmp/03-dev.md',
        },
      ],
    ]);

    const round2Payload = outboxService.prepareTurnInput({
      project: env.project,
      req: { ...rev1Req, reworkRound: 1 },
      stage: revStage2,
      allStages: [devStage1, revStage1Returned, devStage2, revStage2],
      reportsByStageId: reports,
      memories: [],
      guardrailRuleNames: [],
      turnId: 't-rev-2',
      inputsDir: path.join(env.tmpRoot, 'inputs-r2'),
      repoReadOnlyTarget: env.project.rootPath,
      shiftHandoverFacts: null,
      freshThread: true,
    });
    expect(round2Payload.promptText).toContain('[代码审核员增量复审模式（第 2 轮复审）]');
    expect(round2Payload.promptText).toContain('未校验过期令牌');
    expect(round2Payload.promptText).toContain('src/auth.ts, tests/auth.test.ts');
    expect(round2Payload.promptText).toContain('严禁在复审轮次重新全量扫库或发散提出无关的新需求');
    expect(round2Payload.promptText).toContain('[交付级别：精简变更简报（brief）]');
  });

  it('4. Router context keeps mandatory blocks, slices dialogue to recent 8 turns, and folds completed/stopped tasks', () => {
    const messages: MessageDto[] = [];
    for (let turn = 1; turn <= 12; turn += 1) {
      messages.push({
        id: `u-${turn}`,
        sessionId: 's1',
        kind: 'user',
        contentText: `用户第${turn}轮指令`,
        attachments: null,
        thought: null,
        cardPayload: null,
        chips: null,
        createdAt: `2026-01-01T00:${String(turn).padStart(2, '0')}:00.000Z`,
      });
      messages.push({
        id: `d-${turn}`,
        sessionId: 's1',
        kind: 'stage_delivery',
        contentText: `巨长交付卡片正文-${turn}`.repeat(20),
        attachments: null,
        thought: null,
        cardPayload: null,
        chips: null,
        createdAt: `2026-01-01T00:${String(turn).padStart(2, '0')}:10.000Z`,
      });
      messages.push({
        id: `r-${turn}`,
        sessionId: 's1',
        kind: 'router',
        contentText: `Router第${turn}轮回复`,
        attachments: null,
        thought: null,
        cardPayload: null,
        chips: null,
        createdAt: `2026-01-01T00:${String(turn).padStart(2, '0')}:20.000Z`,
      });
    }

    const windowResult = selectDialogueSlidingWindow(messages, { maxTurns: 8 });
    expect(windowResult.omittedTurns).toBe(4);
    expect(windowResult.keptMessages.some((m) => m.id === 'u-4')).toBe(false);
    expect(windowResult.keptMessages.some((m) => m.id === 'u-5')).toBe(true);
    expect(windowResult.keptMessages.some((m) => m.id === 'u-12')).toBe(true);
    expect(windowResult.keptMessages.some((m) => m.kind === 'stage_delivery')).toBe(false);

    const makeReq = (
      id: number,
      title: string,
      status: RequirementCardDto['status'],
      summary: string,
    ): RequirementCardDto => ({
      id,
      projectId: 'p1',
      sessionId: 's1',
      title,
      currentStageId: 'stg-1',
      currentRoleId: 'role-dev',
      roleName: '开发工程师',
      assignee: '阿码',
      engine: 'mock',
      engineLabel: 'Mock',
      model: 'mock',
      status,
      reviewKind: status === 'review' ? 'final' : null,
      pauseReason: null,
      pausedFromStatus: null,
      pendingInteractionId: null,
      pendingInteractionType: null,
      pendingDecision: null,
      pendingGuardrail: null,
      activeExecutionId: null,
      priorityTier: 1,
      queueOrder: id,
      autoRelayHops: 0,
      branchName: null,
      worktreePath: null,
      workspaceMode: 'direct',
      baseBranch: 'main',
      baseCommitSha: null,
      finalCommitSha: null,
      lastReportSummary: summary,
      statusSubInfo: summary,
      diffViolations: [],
      usage: null,
      pendingFollowupCount: 0,
      diffStats: null,
      pipelineTemplateId: 'quick_dev',
      pipeline: null,
      currentNodeId: null,
      reworkRound: 0,
      nextOwner: status === 'completed' ? 'none' : 'user',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });

    const board = formatSessionTasksBoard([
      makeReq(1, '已完成导出功能', 'completed', 'SECRET_COMPLETED_DOC_BODY'),
      makeReq(2, '已停止实验任务', 'stopped', 'SECRET_STOPPED_BODY'),
      makeReq(3, '活跃登录修复', 'running', '正在跑单测'),
    ]);

    expect(board).toContain('- #1 已完成导出功能 [已完成]');
    expect(board).toContain('- #2 已停止实验任务 [已停止]');
    expect(board).not.toContain('SECRET_COMPLETED_DOC_BODY');
    expect(board).not.toContain('SECRET_STOPPED_BODY');
    expect(board).toContain('- #3 活跃登录修复 | status=running');
    expect(board).toContain('query_session_tasks');

    const header = buildRouterContextHeader({
      routerSystemPrompt: 'ROUTER_SYS_PROMPT',
      project: { name: 'demo', baseBranch: 'main', routerNote: 'D28_PROJECT_NOTE' },
      enabledRoles: [],
      memories: [
        {
          id: 'm1',
          projectId: 'p1',
          memoryType: 'must_not',
          content: 'MEMORY_NO_YARN',
          source: 'manual',
          enabled: true,
          createdAt: '',
          updatedAt: '',
        },
      ],
      guardrailRuleNames: ['GUARDRAIL_NO_PUSH'],
      sessionTasks: [makeReq(1, '已完成导出功能', 'completed', 'HIDDEN')],
      sessionMessages: messages,
      maxTurns: 8,
    });

    expect(header).toContain('ROUTER_SYS_PROMPT');
    expect(header).toContain('D28_PROJECT_NOTE');
    expect(header).toContain('MEMORY_NO_YARN');
    expect(header).toContain('[必须先问我清单]');
    expect(header).toContain('GUARDRAIL_NO_PUSH');
    expect(header).not.toContain('用户第4轮指令');
    expect(header).toContain('用户第5轮指令');
  });

  it('5. decouples HTML styling into app template with Shiki highlight and preserves legacy raw HTML', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'beeclaw-html-'));
    cleanups.push(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
    const store = new StageDocumentStore(tmpRoot);

    // Markdown payload with role format='html' is persisted as clean .md
    const mdPath = store.writeStageDocument({
      requirementId: 7,
      requirementTitle: 'HTML 解耦测试',
      stageId: 'stg-1',
      stageIndex: 0,
      roleName: 'UI分析师',
      assignee: '小绘',
      documentTitle: '交互规范报告',
      summary: '已完成规范梳理',
      content: '# 总览\n\n## 代码示例\n\n```ts\nexport const ok = true;\n```',
      filesTouched: ['src/App.tsx'],
      testsPassed: true,
      format: 'html',
    });
    expect(mdPath.endsWith('.md')).toBe(true);
    expect(fs.readFileSync(mdPath, 'utf8')).not.toContain('<!DOCTYPE html>');

    // Legacy raw HTML payload stays verbatim as .html
    const legacyHtml = '<!doctype html><html><body><h1>Legacy Report</h1></body></html>';
    const legacyPath = store.writeStageDocument({
      requirementId: 7,
      requirementTitle: '历史原生 HTML',
      stageId: 'stg-2',
      stageIndex: 1,
      roleName: 'UI分析师',
      assignee: '小绘',
      documentTitle: '历史原型',
      summary: 'legacy',
      content: legacyHtml,
      filesTouched: [],
      testsPassed: true,
      format: 'html',
    });
    expect(legacyPath.endsWith('.html')).toBe(true);
    expect(isRawHtmlDocument(legacyHtml)).toBe(true);
    expect(isRawHtmlDocument('# Markdown Title')).toBe(false);
    expect(fs.readFileSync(legacyPath, 'utf8')).toBe(legacyHtml);

    // Standalone template & Shiki rendering produce TOC + dual theme + zero CDN
    const syncHtml = renderMarkdownToStandaloneHtml('报告', '# Intro\n\n## Details\nBody', {
      theme: 'dark',
      subtitle: 'UI分析师 · 小绘',
    });
    expect(syncHtml).toContain('data-theme="dark"');
    expect(syncHtml).toContain('toc-title">目录</div>');
    expect(syncHtml).toContain('UI分析师 · 小绘');
    expect(syncHtml).not.toMatch(/https?:\/\/cdn/i);

    const shikiHtml = await renderMarkdownToStandaloneHtmlWithShiki(
      '代码报告',
      '# 示例\n\n```ts\nconst answer: number = 42;\n```',
      { theme: 'light' },
    );
    expect(shikiHtml).toContain('class="shiki');
    expect(shikiHtml).toContain('--shiki-dark');
    expect(shikiHtml).toContain('toc-title">目录</div>');

    // Legacy HTML passes through untouched
    expect(await renderMarkdownToStandaloneHtmlWithShiki('Legacy', legacyHtml)).toBe(legacyHtml);
  });

  it('6. enhanceHtmlForIframePreview injects idempotent anchor-scroll guard cleanly', () => {
    const htmlWithDollar =
      '<!doctype html><html><body><p>price $100 $&</p><a href="#sec-1">Go</a><h2 id="sec-1">S1</h2></body></html>';
    const enhanced = enhanceHtmlForIframePreview(htmlWithDollar);
    expect(enhanced).toContain('data-beeclaw-anchor-fix="1"');
    expect(enhanced).toContain('price $100 $&');
    expect(enhanced.indexOf('data-beeclaw-anchor-fix="1"')).toBeLessThan(
      enhanced.indexOf('</body>'),
    );
    // Idempotent: second call does not duplicate script
    expect(enhanceHtmlForIframePreview(enhanced)).toBe(enhanced);

    // Fallback when </body> is missing but </html> exists
    const noBodyClose = '<html><a href="#a">A</a></html>';
    const enhancedNoBody = enhanceHtmlForIframePreview(noBodyClose);
    expect(enhancedNoBody).toContain('data-beeclaw-anchor-fix="1"');
    expect(enhancedNoBody.indexOf('data-beeclaw-anchor-fix="1"')).toBeLessThan(
      enhancedNoBody.indexOf('</html>'),
    );

    // Fallback when neither closing tag exists
    const fragment = '<a href="#x">X</a><div id="x">target</div>';
    expect(enhanceHtmlForIframePreview(fragment)).toContain('data-beeclaw-anchor-fix="1"');
    // Original content stays untouched in empty case
    expect(enhanceHtmlForIframePreview('')).toBe('');
  });
});
