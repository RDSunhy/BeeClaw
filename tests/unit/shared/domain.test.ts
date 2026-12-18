import { describe, expect, it } from 'vitest';
import {
  ENGINE_LABELS,
  ERROR_CODES,
  formatRoleWithAssignee,
} from '../../../src/shared/constants';
import {
  RequirementCardDtoSchema,
  RequirementStatusSchema,
  RoleSnapshotSchema,
  StageInputSourceSchema,
  StageStatusSchema,
} from '../../../src/shared/domain';
import { err, ok, BeeclawError } from '../../../src/shared/result';

describe('shared/domain and constants', () => {
  it('formats role labels with role first and assignee second (D60)', () => {
    expect(formatRoleWithAssignee('开发', '阿码')).toBe('开发 · 阿码');
    expect(formatRoleWithAssignee('开发', '')).toBe('开发');
    expect(formatRoleWithAssignee('开发', null)).toBe('开发');
    expect(formatRoleWithAssignee('开发', '开发')).toBe('开发');
  });

  it('validates RequirementStatus, StageStatus, and StageInputSource enums strictly', () => {
    expect(RequirementStatusSchema.parse('queued')).toBe('queued');
    expect(RequirementStatusSchema.parse('decision')).toBe('decision');
    expect(() => RequirementStatusSchema.parse('unknown_status')).toThrow();

    expect(StageStatusSchema.parse('returned')).toBe('returned');
    expect(() => StageStatusSchema.parse('paused')).toThrow();

    expect(StageInputSourceSchema.parse('direct_rework')).toBe('direct_rework');
    expect(StageInputSourceSchema.parse('guardrail_reply')).toBe('guardrail_reply');
    expect(() => StageInputSourceSchema.parse('chat_direct')).toThrow();
  });

  it('validates RoleSnapshot and RequirementCardDto without legacy cli field', () => {
    const snapshot = RoleSnapshotSchema.parse({
      roleId: 'role-dev',
      roleName: '开发',
      assignee: '阿码',
      engine: 'mock',
      model: 'mock-coder',
      reasoningEffort: 'medium',
      accessMode: 'write',
      guideMarkdown: '# Guide',
      flowMode: 'auto',
      concurrencyLimit: 2,
    });
    expect(snapshot.engine).toBe('mock');

    const card = RequirementCardDtoSchema.parse({
      id: 12,
      projectId: 'proj-1',
      sessionId: 'sess-1',
      title: '修复 Safari 登录页样式',
      currentStageId: 'stg-1',
      currentRoleId: 'role-dev',
      roleName: '开发',
      assignee: '阿码',
      engine: 'mock',
      engineLabel: ENGINE_LABELS.mock,
      model: 'mock-coder',
      status: 'running',
      reviewKind: null,
      pauseReason: null,
      pausedFromStatus: null,
      pendingInteractionId: null,
      pendingInteractionType: null,
      pendingDecision: null,
      pendingGuardrail: null,
      activeExecutionId: 'exec-1',
      priorityTier: 1,
      queueOrder: 1,
      autoRelayHops: 0,
      branchName: 'sa/12-safari-login',
      worktreePath: '/tmp/wt/sa-12',
      baseBranch: 'main',
      baseCommitSha: 'abc1234',
      finalCommitSha: null,
      lastReportSummary: '',
      statusSubInfo: '运行中',
      diffViolations: [],
      usage: null,
      pendingFollowupCount: 0,
      diffStats: null,
      createdAt: '2026-11-30T10:00:00.000Z',
      updatedAt: '2026-11-30T10:00:00.000Z',
    });

    expect(card.engineLabel).toBe('MockAdapter');
    expect('cli' in card).toBe(false);
  });

  it('constructs Result helpers and BeeclawError cleanly', () => {
    const success = ok({ count: 3 });
    expect(success).toEqual({ ok: true, data: { count: 3 } });

    const failure = err(ERROR_CODES.ERR_CROSS_SESSION_FORBIDDEN, 'Cross session forbidden');
    expect(failure.ok).toBe(false);
    if (!failure.ok) {
      expect(failure.error.code).toBe('ERR_CROSS_SESSION_FORBIDDEN');
    }

    const thrown = new BeeclawError(ERROR_CODES.ERR_EXECUTION_LOCKED, 'Locked', { reqId: 5 });
    expect(thrown.toAppError()).toEqual({
      code: 'ERR_EXECUTION_LOCKED',
      message: 'Locked',
      details: { reqId: 5 },
    });
  });
});
