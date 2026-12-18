import { describe, expect, it } from 'vitest';
import {
  buildUpstreamHandoffContext,
  type StageReportSnapshot,
} from '../../../src/main/orchestrator/handoff-context';
import type { RequirementStageDto } from '../../../src/shared/domain';

function makeStage(
  index: number,
  roleName: string,
  assignee: string,
  overrides: Partial<RequirementStageDto> = {},
): RequirementStageDto {
  return {
    id: `stg-${index + 1}`,
    requirementId: 10,
    stageIndex: index,
    roleId: `role-${index + 1}`,
    roleSnapshot: {
      roleId: `role-${index + 1}`,
      roleName,
      assignee,
      engine: 'mock',
      model: 'mock',
      reasoningEffort: 'medium',
      accessMode: 'read-only',
      guideMarkdown: '',
      flowMode: 'review',
      concurrencyLimit: 2,
    },
    codexThreadId: null,
    status: 'done',
    inputSource: index === 0 ? 'router_dispatch' : 'router_handoff',
    promptSummary: `task-${index + 1}`,
    outputSummary: `stage ${index + 1} output summary`,
    usage: null,
      nudgeCount: 0,
      grantedWritableRoots: [],
      diagnosis: null,
    startedAt: '2026-01-01T00:00:00.000Z',
    endedAt: '2026-01-01T00:01:00.000Z',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

describe('buildUpstreamHandoffContext', () => {
  it('returns empty string for the first stage with no completed upstream stages', () => {
    const firstStage = makeStage(0, '需求分析师', '小析', { status: 'running', outputSummary: '' });
    const text = buildUpstreamHandoffContext({
      stages: [firstStage],
      currentStageId: firstStage.id,
      reportsByStageId: new Map(),
      sourceUserText: '原始需求',
      currentPromptSummary: '原始需求',
    });
    expect(text).toBe('');
  });

  it('includes detailed notes, filesTouched, and testsPassed for recent 2 prior stages while compacting older ones', () => {
    const stages = [
      makeStage(0, '需求分析师', '小析'),
      makeStage(1, 'UI分析师', '青柠'),
      makeStage(2, '技术架构师', '天枢'),
      makeStage(3, '开发工程师', '墨鱼', { status: 'queued', outputSummary: '' }),
    ];

    const reports = new Map<string, StageReportSnapshot>([
      [
        'stg-1',
        {
          summary: '已梳理导出流程与 4 条验收标准',
          filesTouched: ['src/shared/export.ts'],
          testsPassed: null,
          notes: 'OLDER_STAGE_NOTES_SHOULD_BE_OMITTED',
        },
      ],
      [
        'stg-2',
        {
          summary: 'UI 规格已对齐 tokens.css',
          filesTouched: ['src/renderer/styles/tokens.css'],
          testsPassed: true,
          notes: 'UI_SPEC_TABLE_DETAILS',
        },
      ],
      [
        'stg-3',
        {
          summary: '已输出 CSV 导出伪代码方案',
          filesTouched: ['src/main/export/csv.ts', 'src/renderer/components/ExportBtn.tsx'],
          testsPassed: true,
          notes: 'ARCH_PSEUDOCODE_AND_CONTRACTS',
        },
      ],
    ]);

    const result = buildUpstreamHandoffContext({
      stages,
      currentStageId: 'stg-4',
      reportsByStageId: reports,
      sourceUserText: '原始账单导出需求描述',
      currentPromptSummary: '请按方案开发 CSV 导出功能',
    });

    expect(result).toContain('[原始需求背景]\n原始账单导出需求描述');
    expect(result).toContain('[前置阶段交付记录]');
    expect(result).toContain('前置交付文档清单：');
    expect(result).toContain('阶段 1 · 《需求分析文档》 [stageId=stg-1]');
    expect(result).toContain('read_stage_document({ stageId: "stg-1" })');
    expect(result).toContain('阶段 1 · 需求分析师 · 小析 · 《需求分析文档》（已完成）');
    expect(result).toContain('已梳理导出流程与 4 条验收标准');
    expect(result).not.toContain('OLDER_STAGE_NOTES_SHOULD_BE_OMITTED');

    expect(result).toContain('阶段 2 · UI分析师 · 青柠 · 《UI设计规格文档》（已完成）');
    expect(result).toContain('UI_SPEC_TABLE_DETAILS');

    expect(result).toContain('阶段 3 · 技术架构师 · 天枢 · 《技术方案文档》（已完成）');
    expect(result).toContain('src/main/export/csv.ts, src/renderer/components/ExportBtn.tsx');
    expect(result).toContain('检查结果：通过');
    expect(result).toContain('ARCH_PSEUDOCODE_AND_CONTRACTS');
  });

  it('bounds oversized notes and drops redundant sourceUserText when already in promptSummary', () => {
    const stages = [
      makeStage(0, '技术架构师', '老架'),
      makeStage(1, '开发工程师', '阿码', { status: 'queued', outputSummary: '' }),
    ];
    const hugeNotes = 'X'.repeat(5000);
    const reports = new Map<string, StageReportSnapshot>([
      [
        'stg-1',
        {
          summary: '方案已确定',
          filesTouched: [],
          testsPassed: null,
          notes: hugeNotes,
        },
      ],
    ]);

    const result = buildUpstreamHandoffContext({
      stages,
      currentStageId: 'stg-2',
      reportsByStageId: reports,
      sourceUserText: '请修复登录超时问题',
      currentPromptSummary: '背景：请修复登录超时问题\n请实现自动重试',
    });

    expect(result).not.toContain('[原始需求背景]');
    expect(result).toContain('read_stage_document({ stageId: "stg-1" })');
    expect(result.length).toBeLessThan(4800);
  });
});
