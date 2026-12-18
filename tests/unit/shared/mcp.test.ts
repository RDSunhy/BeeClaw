import { describe, expect, it } from 'vitest';
import {
  AskDecisionInputSchema,
  AskUserConfirmInputSchema,
  CreateRequirementInputSchema,
  MCP_TOOL_ANNOTATIONS,
  MCP_WRITE_TOOL_NAMES,
  ReadStageDocumentInputSchema,
  ReportStageInputSchema,
  SendToRequirementInputSchema,
  SuggestMemoryInputSchema,
  canonicalizeJson,
} from '../../../src/shared/mcp';

describe('shared/mcp schemas and annotations', () => {
  it('marks read-only tools as readOnlyHint=true and all write tools as readOnlyHint=false', () => {
    expect(MCP_TOOL_ANNOTATIONS.query_session_tasks).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    expect(MCP_TOOL_ANNOTATIONS.read_stage_document).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });

    for (const toolName of MCP_WRITE_TOOL_NAMES) {
      expect(MCP_TOOL_ANNOTATIONS[toolName].readOnlyHint).toBe(false);
      expect(MCP_TOOL_ANNOTATIONS[toolName].idempotentHint).toBe(false);
      expect(MCP_TOOL_ANNOTATIONS[toolName].openWorldHint).toBe(false);
    }
  });

  it('validates Router and Worker MCP tool payloads', () => {
    expect(
      CreateRequirementInputSchema.safeParse({
        requestId: 'r1',
        title: '导出 CSV',
        targetRoleId: 'role-dev',
        prompt: '实现 CSV 导出',
      }).success,
    ).toBe(true);

    expect(
      SendToRequirementInputSchema.safeParse({
        requestId: 'r2',
        requirementId: 1,
        action: 'handoff',
        message: '转测试',
      }).success,
    ).toBe(false);

    expect(
      SendToRequirementInputSchema.safeParse({
        requestId: 'r2-block',
        requirementId: 1,
        action: 'block',
        message: '缺少外部令牌无法继续',
      }).success,
    ).toBe(true);

    expect(
      AskUserConfirmInputSchema.safeParse({
        requestId: 'r3',
        confirmType: 'scope_split',
        summary: '是否转给测试？',
        plannedRequirements: [
          {
            title: '补充测试',
            initialBrief: '转给测试补充单测',
          },
        ],
      }).success,
    ).toBe(true);

    expect(
      SuggestMemoryInputSchema.safeParse({
        requestId: 'r4',
        memoryType: 'must_do',
        ruleText: 'CSV 默认使用逗号分隔',
      }).success,
    ).toBe(true);

    expect(
      AskDecisionInputSchema.safeParse({
        requestId: 'r5',
        turnId: 'turn-1',
        question: 'CSV 分隔符选哪个？',
        options: [{ label: '逗号', recommended: true }, { label: '分号' }],
      }).success,
    ).toBe(true);

    expect(
      ReportStageInputSchema.safeParse({
        turnId: 'turn-1',
        summary: '已完成开发',
        testsPassed: true,
        blocked: true,
        documentTitle: '开发实现与自测记录',
      }).success,
    ).toBe(true);

    expect(
      ReadStageDocumentInputSchema.safeParse({
        stageId: 'stg-1',
        offset: 0,
        limit: 12000,
      }).success,
    ).toBe(true);
    expect(ReadStageDocumentInputSchema.safeParse({}).success).toBe(true);
    expect(
      ReadStageDocumentInputSchema.safeParse({
        limit: 50000,
      }).success,
    ).toBe(false);
  });

  it('canonicalizes payloads deterministically for idempotency hashing', () => {
    const a = canonicalizeJson({ b: 2, a: 1, nested: { y: true, x: 'ok' } });
    const b = canonicalizeJson({ nested: { x: 'ok', y: true }, a: 1, b: 2 });
    const c = canonicalizeJson({ nested: { x: 'changed', y: true }, a: 1, b: 2 });

    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });
});
