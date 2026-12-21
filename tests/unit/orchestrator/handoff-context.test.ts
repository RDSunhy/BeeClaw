import { describe, expect, it } from 'vitest';
import {
  buildUpstreamHandoffContext,
  collapsePriorStagesByRole,
  UPSTREAM_SUMMARY_HARD_LIMIT,
  type StageReportSnapshot,
} from '../../../src/main/orchestrator/handoff-context';
import type { RequirementStageDto } from '../../../src/shared/domain';

function makeStage(
  index: number,
  roleId: string,
  roleName: string,
  assignee: string,
  overrides: Partial<RequirementStageDto> = {},
): RequirementStageDto {
  return {
    id: `stg-${index + 1}`,
    requirementId: 10,
    stageIndex: index,
    roleId,
    roleSnapshot: {
      roleId,
      roleName,
      assignee,
      engine: 'mock',
      model: 'mock',
      reasoningEffort: 'medium',
      accessMode: roleId === 'role-dev' ? 'write' : 'read-only',
      guideMarkdown: '',
      flowMode: roleId === 'role-dev' ? 'auto' : 'review',
      concurrencyLimit: 2,
    },
    codexThreadId: null,
    status: 'done',
    inputSource: index === 0 ? 'router_dispatch' : 'pipeline_advance',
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
    const firstStage = makeStage(0, 'role-analyst', '需求分析师', '小析', {
      status: 'running',
      outputSummary: '',
    });
    const text = buildUpstreamHandoffContext({
      stages: [firstStage],
      currentStageId: firstStage.id,
      reportsByStageId: new Map(),
      sourceUserText: '原始需求',
      currentPromptSummary: '原始需求',
    });
    expect(text).toBe('');
  });

  it('injects only title, summary (<= 300 chars), and local file path without inlining full notes', () => {
    const stages = [
      makeStage(0, 'role-analyst', '需求分析师', '小析'),
      makeStage(1, 'role-architect', '技术架构师', '天枢'),
      makeStage(2, 'role-dev', '开发工程师', '墨鱼', { status: 'queued', outputSummary: '' }),
    ];

    const longSummary = '摘'.repeat(450);
    const reports = new Map<string, StageReportSnapshot>([
      [
        'stg-1',
        {
          summary: longSummary,
          filesTouched: ['src/shared/export.ts'],
          testsPassed: null,
          notes: 'FULL_ANALYST_NOTES_MUST_NOT_BE_INLINED',
          documentTitle: '需求分析文档',
          documentPath: '/tmp/artifacts/req-10/01-需求分析文档.md',
        },
      ],
      [
        'stg-2',
        {
          summary: '已输出 CSV 导出方案',
          filesTouched: ['src/main/export/csv.ts', 'src/renderer/components/ExportBtn.tsx'],
          testsPassed: true,
          notes: 'FULL_ARCH_NOTES_MUST_NOT_BE_INLINED',
          documentTitle: '技术方案文档',
          documentPath: '/tmp/artifacts/req-10/02-技术方案文档.md',
        },
      ],
    ]);

    const result = buildUpstreamHandoffContext({
      stages,
      currentStageId: 'stg-3',
      reportsByStageId: reports,
      sourceUserText: '原始账单导出需求描述',
      currentPromptSummary: '请按方案开发 CSV 导出功能',
    });

    expect(result).toContain('[原始需求背景]\n原始账单导出需求描述');
    expect(result).toContain('[前置阶段交付记录]');
    expect(result).toContain('仅在需要核对细节时再按路径按需读取对应片段');
    expect(result).not.toContain('FULL_ANALYST_NOTES_MUST_NOT_BE_INLINED');
    expect(result).not.toContain('FULL_ARCH_NOTES_MUST_NOT_BE_INLINED');

    // Summary hard limit <= 300 chars
    const summaryMatch = /- 核心摘要：(摘+…)/.exec(result);
    expect(summaryMatch).not.toBeNull();
    expect(summaryMatch![1].length).toBeLessThanOrEqual(UPSTREAM_SUMMARY_HARD_LIMIT);

    // Local file paths injected
    expect(result).toContain('- 本地文件路径：/tmp/artifacts/req-10/01-需求分析文档.md');
    expect(result).toContain('- 本地文件路径：/tmp/artifacts/req-10/02-技术方案文档.md');
    expect(result).toContain('src/main/export/csv.ts, src/renderer/components/ExportBtn.tsx');
    expect(result).toContain('检查结果：通过');
  });

  it('collapses multiple rework rounds of the same role to keep only the latest round', () => {
    const stages = [
      makeStage(0, 'role-dev', '开发工程师', '阿码'),
      makeStage(1, 'role-review', '代码审核员', '严哥', { status: 'returned' }),
      makeStage(2, 'role-dev', '开发工程师', '墨鱼', { inputSource: 'review_rework' }),
      makeStage(3, 'role-review', '代码审核员', '清风', { status: 'queued', outputSummary: '' }),
    ];

    const collapsed = collapsePriorStagesByRole(stages.slice(0, 3));
    expect(collapsed).toHaveLength(2);
    expect(collapsed[0].stage.id).toBe('stg-2');
    expect(collapsed[0].collapsedCount).toBe(0);
    expect(collapsed[1].stage.id).toBe('stg-3');
    expect(collapsed[1].collapsedCount).toBe(1);

    const reports = new Map<string, StageReportSnapshot>([
      [
        'stg-1',
        {
          summary: 'DEV_ROUND_1_OLD_SUMMARY',
          filesTouched: ['old.ts'],
          testsPassed: false,
          notes: 'old notes',
          documentTitle: '开发实现与自测记录',
          documentPath: '/tmp/artifacts/req-10/01-dev.md',
        },
      ],
      [
        'stg-2',
        {
          summary: '发现空值防御缺失',
          filesTouched: ['a.ts'],
          testsPassed: false,
          verdict: 'changes_requested',
          notes: 'review notes',
          documentTitle: '代码审查报告',
          documentPath: '/tmp/artifacts/req-10/02-review.md',
        },
      ],
      [
        'stg-3',
        {
          summary: 'DEV_ROUND_2_LATEST_SUMMARY',
          filesTouched: ['a.ts'],
          testsPassed: true,
          notes: 'latest notes',
          documentTitle: '开发实现与自测记录',
          documentPath: '/tmp/artifacts/req-10/03-dev.md',
        },
      ],
    ]);

    const result = buildUpstreamHandoffContext({
      stages,
      currentStageId: 'stg-4',
      reportsByStageId: reports,
      sourceUserText: '请修复登录超时问题',
      currentPromptSummary: '背景：请修复登录超时问题\n请复审',
    });

    expect(result).not.toContain('[原始需求背景]');
    expect(result).not.toContain('DEV_ROUND_1_OLD_SUMMARY');
    expect(result).not.toContain('/tmp/artifacts/req-10/01-dev.md');
    expect(result).toContain('DEV_ROUND_2_LATEST_SUMMARY');
    expect(result).toContain('/tmp/artifacts/req-10/03-dev.md');
    expect(result).toContain('已折叠前 1 轮历史返工');
  });
});
