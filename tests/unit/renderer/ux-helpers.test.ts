import { describe, expect, it } from 'vitest';
import type { RequirementCardDto, RequirementDetailDto, RoleDto } from '../../../src/shared/domain';
import {
  buildRequirementDiagnosticSummary,
  DEFAULT_DRAWER_SORT_ORDERS,
  DRAWER_SORT_ORDERS_STORAGE_KEY,
  findWritableRoleForRequirement,
  formatRelativeAgo,
  formatRelativeDuration,
  getNeedYouPriority,
  isWritablePresetEnabled,
  MAX_DRAFT_FILES,
  MAX_DRAFT_IMAGES,
  MAX_FILE_BYTES,
  MAX_IMAGE_BYTES,
  normalizeConfirmCardPayload,
  orderByDirection,
  readDrawerSortOrders,
  resolveEffectiveTheme,
  resolveRequirementChipDisplay,
  toggleWritablePreset,
  validateDroppedFiles,
  writeDrawerSortOrders,
} from '../../../src/renderer/utils/ux-helpers';
import { SANDBOX_WRITABLE_PRESETS } from '../../../src/shared/constants';

function makeRole(overrides: Partial<RoleDto> = {}): RoleDto {
  return {
    id: 'role-dev',
    name: '开发',
    enabled: true,
    nicknames: ['阿码'],
    description: '开发角色',
    engine: 'mock',
    engineLabel: 'MockAdapter',
    model: 'mock',
    reasoningEffort: 'medium',
    accessMode: 'write',
    concurrencyLimit: 2,
    flowMode: 'auto',
    deliverableFormat: 'structured_markdown',
    guideMarkdown: '',
    routable: true,
    scopeSummary: '',
    notScopeSummary: '',
    sortOrder: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeRequirement(overrides: Partial<RequirementCardDto> = {}): RequirementCardDto {
  return {
    id: 1,
    projectId: 'proj-1',
    sessionId: 'sess-1',
    title: '实现导出功能',
    status: 'running',
    reviewKind: null,
    pauseReason: null,
    pausedFromStatus: null,
    currentStageId: 'stg-1',
    currentRoleId: 'role-dev',
    roleName: '开发',
    assignee: '阿码',
    engine: 'mock',
    engineLabel: 'MockAdapter',
    model: 'mock',
    branchName: 'sa/1-export',
    worktreePath: '/tmp/wt/1',
    workspaceMode: 'worktree',
    baseBranch: 'main',
    baseCommitSha: null,
    finalCommitSha: null,
    priorityTier: 1,
    queueOrder: 1,
    autoRelayHops: 0,
    statusSubInfo: '正在运行测试',
    lastReportSummary: '',
    activeExecutionId: null,
    pendingInteractionId: null,
    pendingInteractionType: null,
    pendingDecision: null,
    pendingGuardrail: null,
    diffStats: null,
    diffViolations: [],
    usage: null,
    pendingFollowupCount: 0,
    lastActivityAt: '2026-01-01T00:09:30.000Z',
    stageStartedAt: '2026-01-01T00:05:00.000Z',
    pipeline: null,
    pipelineTemplateId: null,
    currentNodeId: null,
    reworkRound: 0,
    nextOwner: 'worker',
    sourceMessageId: null,
    sourceUserText: '',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:09:30.000Z',
    ...overrides,
  };
}

function makeFakeFile(name: string, type: string, size: number): File {
  return { name, type, size } as unknown as File;
}

describe('renderer ux-helpers', () => {
  it('resolves effective theme correctly for explicit and system modes', () => {
    expect(resolveEffectiveTheme('dark', false)).toBe('dark');
    expect(resolveEffectiveTheme('light', true)).toBe('light');
    expect(resolveEffectiveTheme('system', true)).toBe('dark');
    expect(resolveEffectiveTheme('system', false)).toBe('light');
  });

  it('finds writable role with priority: current role -> latest writable stage -> first enabled writable -> null', () => {
    const devRole = makeRole({ id: 'role-dev', name: '开发', accessMode: 'write' });
    const qaRole = makeRole({ id: 'role-qa', name: '测试', accessMode: 'read-only' });
    const archRole = makeRole({ id: 'role-arch', name: '架构', accessMode: 'write' });
    const roles = [qaRole, devRole, archRole];
    const enabled = ['role-qa', 'role-dev', 'role-arch'];

    const snapshotBase = {
      assignee: '阿码',
      engine: 'mock' as const,
      model: 'mock',
      reasoningEffort: 'medium',
      guideMarkdown: '',
      flowMode: 'auto' as const,
      concurrencyLimit: 1,
    };

    const detailCurrentWritable: RequirementDetailDto = {
      requirement: makeRequirement({ currentRoleId: 'role-dev' }),
      stages: [
        {
          id: 'stg-1',
          requirementId: 1,
          stageIndex: 0,
          roleId: 'role-dev',
          roleSnapshot: { ...snapshotBase, roleId: 'role-dev', roleName: '开发', accessMode: 'write' },
          codexThreadId: null,
          inputSource: 'router_dispatch',
          promptSummary: 's1',
          outputSummary: '',
          status: 'done',
          usage: null,
          nudgeCount: 0,
          grantedWritableRoots: [],
          diagnosis: null,
          startedAt: '2026-01-01T00:00:00.000Z',
          endedAt: null,
          createdAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      events: [],
      pendingFollowups: [],
    };
    expect(findWritableRoleForRequirement(detailCurrentWritable, roles, enabled)).toBe('role-dev');

    const detailReadonlyCurrent: RequirementDetailDto = {
      ...detailCurrentWritable,
      requirement: makeRequirement({ currentRoleId: 'role-qa' }),
      stages: [
        {
          ...detailCurrentWritable.stages[0],
          roleId: 'role-arch',
          roleSnapshot: { ...snapshotBase, roleId: 'role-arch', roleName: '架构', accessMode: 'write' },
        },
        {
          ...detailCurrentWritable.stages[0],
          id: 'stg-2',
          stageIndex: 1,
          roleId: 'role-qa',
          roleSnapshot: { ...snapshotBase, roleId: 'role-qa', roleName: '测试', accessMode: 'read-only' },
        },
      ],
    };
    expect(findWritableRoleForRequirement(detailReadonlyCurrent, roles, enabled)).toBe('role-arch');

    expect(findWritableRoleForRequirement(null, roles, enabled)).toBe('role-dev');
    expect(findWritableRoleForRequirement(detailReadonlyCurrent, [qaRole], ['role-qa'])).toBeNull();
  });

  it('orders needYou items strictly by risk priority', () => {
    const guardrail = makeRequirement({ id: 1, status: 'decision', pendingInteractionType: 'guardrail' });
    const failed = makeRequirement({ id: 2, status: 'failed' });
    const blocked = makeRequirement({ id: 3, status: 'blocked' });
    const decision = makeRequirement({ id: 4, status: 'decision', pendingInteractionType: 'decision' });
    const stageReview = makeRequirement({ id: 5, status: 'review', reviewKind: 'stage' });
    const finalReview = makeRequirement({ id: 6, status: 'review', reviewKind: 'final' });

    const sorted = [finalReview, stageReview, decision, blocked, failed, guardrail].sort(
      (a, b) => getNeedYouPriority(a) - getNeedYouPriority(b),
    );
    expect(sorted.map((r) => r.id)).toEqual([1, 3, 2, 4, 5, 6]);
  });

  it('validates dropped images and files with count and size limits', () => {
    const res = validateDroppedFiles(
      [
        makeFakeFile('ok.png', 'image/png', 1024),
        makeFakeFile('too-big.png', 'image/png', MAX_IMAGE_BYTES + 1),
        makeFakeFile('doc.txt', 'text/plain', 512),
        makeFakeFile('huge.bin', 'application/octet-stream', MAX_FILE_BYTES + 1),
      ],
      MAX_DRAFT_IMAGES - 1,
      MAX_DRAFT_FILES - 1,
    );
    expect(res.acceptedImages).toHaveLength(1);
    expect(res.acceptedFiles).toHaveLength(1);
    expect(res.errors).toHaveLength(2);

    const overflow = validateDroppedFiles(
      [
        makeFakeFile('extra-img.jpg', 'image/jpeg', 100),
        makeFakeFile('extra-file.md', 'text/markdown', 100),
      ],
      MAX_DRAFT_IMAGES,
      MAX_DRAFT_FILES,
    );
    expect(overflow.acceptedImages).toHaveLength(0);
    expect(overflow.acceptedFiles).toHaveLength(0);
    expect(overflow.errors).toHaveLength(2);
  });

  it('formats relative stage duration and activity ago strings', () => {
    const nowMs = Date.parse('2026-01-01T00:10:00.000Z');
    expect(formatRelativeDuration('2026-01-01T00:05:00.000Z', nowMs)).toBe('5m');
    expect(formatRelativeDuration('2026-01-01T00:09:40.000Z', nowMs)).toBe('20s');
    expect(formatRelativeAgo('2026-01-01T00:09:50.000Z', nowMs)).toBe('刚刚活动');
    expect(formatRelativeAgo('2026-01-01T00:09:30.000Z', nowMs)).toBe('30秒前活动');
    expect(formatRelativeAgo('2026-01-01T00:06:00.000Z', nowMs)).toBe('4分钟前活动');
  });

  it('builds structured diagnostic summary with worker log path and optional latest error', () => {
    const req = makeRequirement();
    const summary = buildRequirementDiagnosticSummary({
      req,
      projectName: 'BeeClaw',
      logsDir: '/tmp/beeclaw-logs',
      latestError: 'Command failed with exit 1',
    });
    expect(summary).toContain('#1 实现导出功能');
    expect(summary).toContain('BeeClaw');
    expect(summary).toContain('/tmp/beeclaw-logs/workers/req-1-role-dev.log');
    expect(summary).toContain('Command failed with exit 1');
  });

  it('scopes persisted CARD-01 chips to their own stage instead of overwriting history with later stages', () => {
    const analystChip = {
      requirementId: 2,
      stageId: 'stg-1',
      title: '全流程导出',
      roleName: '需求分析师',
      assignee: '小析',
      status: 'review' as const,
    };
    const devChip = {
      requirementId: 2,
      stageId: 'stg-4',
      title: '全流程导出',
      roleName: '开发工程师',
      assignee: '墨鱼',
      status: 'running' as const,
    };
    const legacyUiChip = {
      requirementId: 2,
      title: '全流程导出',
      roleName: 'UI分析师',
      assignee: '青柠',
      status: 'running' as const,
    };

    expect(resolveRequirementChipDisplay(analystChip, null)).toEqual({
      requirementId: 2,
      title: '全流程导出',
      roleName: '需求分析师',
      assignee: '小析',
      status: 'review',
      reviewKind: null,
      pendingInteractionType: null,
    });

    const liveReqAtDevH1 = makeRequirement({
      id: 2,
      title: '全流程导出（已更新）',
      currentStageId: 'stg-4',
      currentRoleId: 'role-dev',
      roleName: '开发工程师',
      assignee: '墨鱼',
      status: 'decision',
      reviewKind: null,
      pendingInteractionType: 'guardrail',
      stageSummaries: [
        { id: 'stg-1', roleName: '需求分析师', assignee: '小析', status: 'done' },
        { id: 'stg-2', roleName: 'UI分析师', assignee: '青柠', status: 'returned' },
        { id: 'stg-4', roleName: '开发工程师', assignee: '墨鱼', status: 'running' },
      ],
    });

    // Historical completed stage retains its own role & turns completed
    expect(resolveRequirementChipDisplay(analystChip, liveReqAtDevH1)).toEqual({
      requirementId: 2,
      title: '全流程导出（已更新）',
      roleName: '需求分析师',
      assignee: '小析',
      status: 'completed',
      reviewKind: null,
      pendingInteractionType: null,
    });

    // Returned stage displays explicit rework label
    const returnedUiChip = { ...legacyUiChip, stageId: 'stg-2' };
    expect(resolveRequirementChipDisplay(returnedUiChip, liveReqAtDevH1)).toMatchObject({
      roleName: 'UI分析师',
      assignee: '青柠',
      status: 'paused',
      labelOverride: '已退回返工',
    });

    // Active stage reflects live H1 guardrail status
    expect(resolveRequirementChipDisplay(devChip, liveReqAtDevH1)).toEqual({
      requirementId: 2,
      title: '全流程导出（已更新）',
      roleName: '开发工程师',
      assignee: '墨鱼',
      status: 'decision',
      reviewKind: null,
      pendingInteractionType: 'guardrail',
    });

    // Legacy chip without stageId settles instead of staying spinning or switching role
    expect(resolveRequirementChipDisplay(legacyUiChip, liveReqAtDevH1)).toEqual({
      requirementId: 2,
      title: '全流程导出（已更新）',
      roleName: 'UI分析师',
      assignee: '青柠',
      status: 'completed',
      reviewKind: null,
      pendingInteractionType: null,
    });
  });

  it('persists and recovers per-tab drawer sort orders cleanly', () => {
    const store = new Map<string, string>();
    const memoryStorage = {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => {
        store.set(key, value);
      },
    };

    expect(readDrawerSortOrders(null)).toEqual(DEFAULT_DRAWER_SORT_ORDERS);
    expect(readDrawerSortOrders(memoryStorage)).toEqual(DEFAULT_DRAWER_SORT_ORDERS);

    writeDrawerSortOrders({ process: 'desc', diff: 'asc', brief: 'desc' }, memoryStorage);
    expect(readDrawerSortOrders(memoryStorage)).toEqual({
      process: 'desc',
      diff: 'asc',
      brief: 'desc',
    });

    // Partial or corrupted storage values fall back safely
    store.set(DRAWER_SORT_ORDERS_STORAGE_KEY, JSON.stringify({ process: 'desc', diff: 'weird' }));
    expect(readDrawerSortOrders(memoryStorage)).toEqual({
      process: 'desc',
      diff: 'asc',
      brief: 'asc',
    });

    store.set(DRAWER_SORT_ORDERS_STORAGE_KEY, '{invalid-json');
    expect(readDrawerSortOrders(memoryStorage)).toEqual(DEFAULT_DRAWER_SORT_ORDERS);

    // Restricted storage errors do not throw
    const failingStorage = {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('quota');
      },
    };
    expect(readDrawerSortOrders(failingStorage)).toEqual(DEFAULT_DRAWER_SORT_ORDERS);
    expect(() => writeDrawerSortOrders(DEFAULT_DRAWER_SORT_ORDERS, failingStorage)).not.toThrow();
  });

  it('orders lists by direction without mutating the source array', () => {
    const source = ['stage-1', 'stage-2', 'stage-3'];
    expect(orderByDirection(source, 'asc')).toEqual(['stage-1', 'stage-2', 'stage-3']);
    expect(orderByDirection(source, 'desc')).toEqual(['stage-3', 'stage-2', 'stage-1']);
    expect(source).toEqual(['stage-1', 'stage-2', 'stage-3']);
  });

  it('toggles writable-root presets cleanly by preset ID and expanded paths', () => {
    const larkPreset = SANDBOX_WRITABLE_PRESETS.find((p) => p.id === 'preset:lark-cli')!;
    expect(larkPreset.relativePaths).toContain('Library/Application Support/lark-cli');
    expect(larkPreset.relativePaths).toContain('AppData/Roaming/lark-cli');
    expect(isWritablePresetEnabled([], larkPreset)).toBe(false);

    const enabledRoots = toggleWritablePreset(['/tmp/custom'], 'preset:lark-cli', true);
    expect(enabledRoots).toEqual(['/tmp/custom', 'preset:lark-cli']);
    expect(isWritablePresetEnabled(enabledRoots, larkPreset)).toBe(true);

    const disabledRoots = toggleWritablePreset(enabledRoots, 'preset:lark-cli', false);
    expect(disabledRoots).toEqual(['/tmp/custom']);
    expect(isWritablePresetEnabled(disabledRoots, larkPreset)).toBe(false);
  });

  it('normalizes valid CARD-02 payloads and returns null for malformed legacy payloads', () => {
    expect(normalizeConfirmCardPayload(null)).toBeNull();
    expect(normalizeConfirmCardPayload({ summary: 'broken' })).toBeNull();

    const valid = normalizeConfirmCardPayload({
      cardVersion: 1,
      confirmType: 'intent',
      sourceMessageId: 'msg-1',
      summary: '拆分计划',
      status: 'pending',
      plannedRequirements: [
        {
          draftKey: 'd1',
          title: '修复登录',
          templateId: 'quick_dev',
          initialBrief: '修复登录页问题',
          steps: [
            {
              nodeId: 'dev',
              roleId: 'role-dev',
              roleName: '开发工程师',
              accessMode: 'write',
              gateMode: 'auto',
            },
          ],
        },
      ],
    });
    expect(valid).not.toBeNull();
    expect(valid?.plannedRequirements[0].acceptanceCriteria).toEqual([]);
  });
});
