import { describe, expect, it } from 'vitest';
import {
  BackupApplyRequestSchema,
  CardResolveConfirmRequestSchema,
  CardResolveGuardrailRequestSchema,
  CardSubmitDecisionRequestSchema,
  ChatSendRequestSchema,
  RequirementSendDirectRequestSchema,
  SessionRenameRequestSchema,
} from '../../../src/shared/ipc';

describe('shared/ipc request schemas', () => {
  it('requires projectId and sessionId on scoped channels', () => {
    expect(
      SessionRenameRequestSchema.safeParse({
        sessionId: 'sess-1',
        title: '新标题',
      }).success,
    ).toBe(false);

    expect(
      ChatSendRequestSchema.safeParse({
        projectId: 'proj-1',
        sessionId: 'sess-1',
        requestId: 'req-1',
        text: '   ',
      }).success,
    ).toBe(false);

    expect(
      ChatSendRequestSchema.safeParse({
        projectId: 'proj-1',
        sessionId: 'sess-1',
        requestId: 'req-1',
        text: '请修复登录页样式',
      }).success,
    ).toBe(true);
  });

  it('enforces cardVersion, executionId, and interactionId on card actions', () => {
    expect(
      CardResolveConfirmRequestSchema.safeParse({
        projectId: 'proj-1',
        sessionId: 'sess-1',
        msgId: 'msg-1',
        cardVersion: 0,
        requestId: 'req-1',
        action: 'confirm',
      }).success,
    ).toBe(false);

    expect(
      CardSubmitDecisionRequestSchema.safeParse({
        projectId: 'proj-1',
        sessionId: 'sess-1',
        reqId: 12,
        stageId: 'stg-1',
        interactionId: 'int-1',
        requestId: 'req-1',
        answer: '逗号',
        remember: true,
      }).success,
    ).toBe(true);

    expect(
      CardResolveGuardrailRequestSchema.safeParse({
        projectId: 'proj-1',
        sessionId: 'sess-1',
        reqId: 12,
        stageId: 'stg-1',
        executionId: '',
        interactionId: 'int-1',
        requestId: 'req-1',
        decision: 'allow',
      }).success,
    ).toBe(false);
  });

  it('validates direct rework and backup apply schemas', () => {
    expect(
      RequirementSendDirectRequestSchema.safeParse({
        projectId: 'proj-1',
        sessionId: 'sess-1',
        reqId: 12,
        actionType: 'rework',
        message: '请补齐边界校验',
        targetRoleId: 'role-dev',
      }).success,
    ).toBe(true);

    expect(
      BackupApplyRequestSchema.safeParse({
        previewToken: 'tok-1',
        filePath: '/tmp/test.beeclaw-backup.json',
        mode: 'overwrite',
      }).success,
    ).toBe(true);

    expect(
      BackupApplyRequestSchema.safeParse({
        previewToken: 'tok-1',
        filePath: '/tmp/test.beeclaw-backup.json',
        mode: 'truncate',
      }).success,
    ).toBe(false);
  });
});
