import { formatRoleWithAssignee } from '@shared/constants';
import type {
  RequirementStageDto,
  ReviewFinding,
  ReviewVerdict,
  StageOutcome,
} from '@shared/domain';
import { inferDefaultDocumentTitle } from './stage-document-store';

export interface StageReportSnapshot {
  summary: string;
  filesTouched: string[];
  testsPassed: boolean | null;
  blocked?: boolean;
  outcome?: StageOutcome;
  verdict?: ReviewVerdict | null;
  findings?: ReviewFinding[];
  testCommand?: string | null;
  testSuggestion?: string | null;
  synthesized?: boolean;
  notes: string | null;
  documentTitle?: string | null;
  documentPath?: string | null;
}

export interface BuildUpstreamHandoffParams {
  stages: RequirementStageDto[];
  currentStageId: string;
  reportsByStageId: Map<string, StageReportSnapshot>;
  sourceUserText?: string;
  currentPromptSummary?: string;
}

const SOURCE_USER_TEXT_LIMIT = 800;
const RECENT_SUMMARY_LIMIT = 1200;
const RECENT_NOTES_LIMIT = 3500;
const EARLIER_SUMMARY_LIMIT = 600;
const RECENT_FILES_LIMIT = 30;
const EARLIER_FILES_LIMIT = 15;
const RECENT_DETAILED_STAGE_COUNT = 2;
const HANDOFF_TOTAL_CHAR_BUDGET = 10_000;

function truncateText(text: string, maxChars: number, truncatedSuffix: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) {
    return trimmed;
  }
  return `${trimmed.slice(0, maxChars).trimEnd()}\n${truncatedSuffix}`;
}

function formatStageStatusLabel(status: RequirementStageDto['status']): string {
  if (status === 'done') return '已完成';
  if (status === 'returned') return '已退回';
  return status;
}

function resolveStageDocTitle(
  stage: RequirementStageDto,
  priorStages: RequirementStageDto[],
  report: StageReportSnapshot | undefined,
): string {
  if (report?.documentTitle?.trim()) {
    return report.documentTitle.trim();
  }
  const hasEarlierSameRole = priorStages.some(
    (prev) => prev.stageIndex < stage.stageIndex && prev.roleId === stage.roleId,
  );
  return inferDefaultDocumentTitle({
    roleId: stage.roleId,
    roleName: stage.roleSnapshot.roleName,
    isRevision: hasEarlierSameRole,
  });
}

function formatStageEntry(
  stage: RequirementStageDto,
  priorStages: RequirementStageDto[],
  report: StageReportSnapshot | undefined,
  isRecent: boolean,
): { text: string; needsReadTool: boolean; docTitle: string; charCount: number } {
  const roleLabel = formatRoleWithAssignee(
    stage.roleSnapshot.roleName,
    stage.roleSnapshot.assignee,
  );
  const docTitle = resolveStageDocTitle(stage, priorStages, report);
  const header = `### 阶段 ${stage.stageIndex + 1} · ${roleLabel} · 《${docTitle}》（${formatStageStatusLabel(stage.status)}）`;
  const lines: string[] = [header];

  const rawSummary = (report?.summary || stage.outputSummary || '').trim();
  if (rawSummary) {
    const summaryText = truncateText(
      rawSummary,
      isRecent ? RECENT_SUMMARY_LIMIT : EARLIER_SUMMARY_LIMIT,
      '…（摘要已截断）',
    );
    lines.push(`- 结论摘要：${summaryText}`);
  }

  const files = report?.filesTouched ?? [];
  if (files.length > 0) {
    const limit = isRecent ? RECENT_FILES_LIMIT : EARLIER_FILES_LIMIT;
    const shown = files.slice(0, limit);
    const extraCount = files.length - shown.length;
    lines.push(
      `- 涉及文件：${shown.join(', ')}${extraCount > 0 ? ` 等共 ${files.length} 个` : ''}`,
    );
  }

  if (isRecent && report && report.testsPassed !== null) {
    lines.push(`- 检查结果：${report.testsPassed ? '通过' : '未通过'}`);
  }

  const rawNotes = report?.notes?.trim() ?? '';
  const charCount = (rawNotes || rawSummary).length;
  let needsReadTool = false;

  if (isRecent && rawNotes) {
    const truncated = rawNotes.length > RECENT_NOTES_LIMIT;
    needsReadTool = truncated;
    const notesText = truncateText(
      rawNotes,
      RECENT_NOTES_LIMIT,
      `…（正文共 ${rawNotes.length} 字已截断，完整内容请调用 \`read_stage_document({ stageId: "${stage.id}" })\` 读取）`,
    );
    lines.push(`- 交付详情 / 定位与方案：\n${notesText}`);
  } else if (!isRecent && rawNotes) {
    needsReadTool = true;
    lines.push(
      `- 完整交付文档（${rawNotes.length} 字）：可调用 \`read_stage_document({ stageId: "${stage.id}" })\` 按需读取全文`,
    );
  }

  return {
    text: lines.join('\n'),
    needsReadTool,
    docTitle,
    charCount,
  };
}

/** Builds bounded upstream handoff context so downstream workers reuse verified findings without rescanning. */
export function buildUpstreamHandoffContext(params: BuildUpstreamHandoffParams): string {
  const { stages, currentStageId, reportsByStageId, sourceUserText, currentPromptSummary } = params;
  const currentStage = stages.find((s) => s.id === currentStageId);
  if (!currentStage) {
    return '';
  }

  const priorStages = stages
    .filter(
      (s) =>
        s.id !== currentStageId &&
        s.stageIndex < currentStage.stageIndex &&
        (s.status === 'done' || s.status === 'returned'),
    )
    .sort((a, b) => a.stageIndex - b.stageIndex);

  if (priorStages.length === 0) {
    return '';
  }

  const sections: string[] = [];

  const cleanSource = sourceUserText?.trim() ?? '';
  const cleanPrompt = currentPromptSummary?.trim() ?? '';
  if (cleanSource && !cleanPrompt.includes(cleanSource)) {
    const clippedSource = truncateText(
      cleanSource,
      SOURCE_USER_TEXT_LIMIT,
      '…（原始需求已截断）',
    );
    sections.push(`[原始需求背景]\n${clippedSource}`);
  }

  const intro =
    '以下为本需求前置阶段已交付的真实结论与文档清单；请直接据此定向核对关键文件并推进当前工作，避免对无关目录重复全仓扫描（若标注“需按需读取全文”或想查看更早阶段细节，请调用只读 MCP 工具 `read_stage_document`；如与真实代码冲突，以真实代码为准）：';

  const detailCutoff = Math.max(0, priorStages.length - RECENT_DETAILED_STAGE_COUNT);
  const formattedItems = priorStages.map((stage, idx) =>
    formatStageEntry(stage, priorStages, reportsByStageId.get(stage.id), idx >= detailCutoff),
  );

  const indexLines = [
    '前置交付文档清单：',
    ...priorStages.map((stage, idx) => {
      const item = formattedItems[idx];
      const statusHint = item.needsReadTool
        ? `已截断或仅留摘要（${item.charCount} 字），可调用 \`read_stage_document({ stageId: "${stage.id}" })\` 读取全文`
        : item.charCount > 0
          ? `已全文内联（${item.charCount} 字）`
          : '见阶段摘要';
      return `- 阶段 ${stage.stageIndex + 1} · 《${item.docTitle}》 [stageId=${stage.id}]：${statusHint}`;
    }),
  ];

  // Keep as many recent stage entries as fit within total character budget.
  const indexBlock = indexLines.join('\n');
  const selectedFromEnd: string[] = [];
  let usedChars = intro.length + indexBlock.length + 4;
  let omittedCount = 0;

  for (let i = formattedItems.length - 1; i >= 0; i -= 1) {
    const entry = formattedItems[i].text;
    const addition = entry.length + 2;
    if (selectedFromEnd.length > 0 && usedChars + addition > HANDOFF_TOTAL_CHAR_BUDGET) {
      omittedCount = i + 1;
      break;
    }
    if (selectedFromEnd.length === 0 && usedChars + addition > HANDOFF_TOTAL_CHAR_BUDGET) {
      const remaining = Math.max(600, HANDOFF_TOTAL_CHAR_BUDGET - usedChars - 40);
      selectedFromEnd.unshift(truncateText(entry, remaining, '…（已按预算截断）'));
      omittedCount = i;
      break;
    }
    selectedFromEnd.unshift(entry);
    usedChars += addition;
  }

  const headerLines = [`[前置阶段交付记录]`, intro, indexBlock];
  if (omittedCount > 0) {
    headerLines.push(
      `（注：以上已省略更早 ${omittedCount} 个阶段内联详情，可从上方文档清单调用 \`read_stage_document\` 读取全文）`,
    );
  }

  sections.push([...headerLines, ...selectedFromEnd].join('\n\n'));
  return sections.join('\n\n');
}
