import { formatRoleWithAssignee } from '@shared/constants';
import type {
  EffectiveDeliveryMode,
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
  deliveryMode?: EffectiveDeliveryMode;
  hasDocument?: boolean;
}

export interface CollapsedPriorStage {
  stage: RequirementStageDto;
  collapsedCount: number;
}

export interface BuildUpstreamHandoffParams {
  stages: RequirementStageDto[];
  currentStageId: string;
  reportsByStageId: Map<string, StageReportSnapshot>;
  sourceUserText?: string;
  currentPromptSummary?: string;
}

const SOURCE_USER_TEXT_LIMIT = 800;
export const UPSTREAM_SUMMARY_HARD_LIMIT = 300;
const FILES_LIMIT = 10;

function clipWithEllipsis(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) {
    return trimmed;
  }
  if (maxChars <= 1) {
    return '…';
  }
  return `${trimmed.slice(0, maxChars - 1).trimEnd()}…`;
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

/**
 * Collapses multiple rework rounds of the same roleId so downstream stages
 * only receive the latest round's summary and file path.
 */
export function collapsePriorStagesByRole(
  priorStages: readonly RequirementStageDto[],
): CollapsedPriorStage[] {
  const sorted = [...priorStages].sort((a, b) => a.stageIndex - b.stageIndex);
  const latestByRole = new Map<string, { stage: RequirementStageDto; count: number }>();

  for (const stage of sorted) {
    const existing = latestByRole.get(stage.roleId);
    if (!existing) {
      latestByRole.set(stage.roleId, { stage, count: 1 });
    } else {
      latestByRole.set(stage.roleId, {
        stage: stage.stageIndex >= existing.stage.stageIndex ? stage : existing.stage,
        count: existing.count + 1,
      });
    }
  }

  return Array.from(latestByRole.values())
    .sort((a, b) => a.stage.stageIndex - b.stage.stageIndex)
    .map(({ stage, count }) => ({
      stage,
      collapsedCount: Math.max(0, count - 1),
    }));
}

function formatStageEntry(
  entry: CollapsedPriorStage,
  allPriorStages: RequirementStageDto[],
  report: StageReportSnapshot | undefined,
): string {
  const { stage, collapsedCount } = entry;
  const roleLabel = formatRoleWithAssignee(
    stage.roleSnapshot.roleName,
    stage.roleSnapshot.assignee,
  );
  const docTitle = resolveStageDocTitle(stage, allPriorStages, report);
  const hasDocument =
    report?.hasDocument !== false &&
    report?.deliveryMode !== 'none' &&
    Boolean(report?.documentPath || report?.documentTitle);
  const foldedTag =
    collapsedCount > 0 ? `，已折叠前 ${collapsedCount} 轮历史返工` : '';
  const titlePart = hasDocument ? ` · 《${docTitle}》` : '';
  const header = `### 阶段 ${stage.stageIndex + 1} · ${roleLabel}${titlePart}（${formatStageStatusLabel(stage.status)}${foldedTag}）`;
  const lines: string[] = [header];

  const rawSummary = (report?.summary || stage.outputSummary || '').trim();
  if (rawSummary) {
    lines.push(`- 核心摘要：${clipWithEllipsis(rawSummary, UPSTREAM_SUMMARY_HARD_LIMIT)}`);
  }

  const docPath = report?.documentPath?.trim();
  if (docPath) {
    lines.push(`- 本地文件路径：${docPath}`);
  } else if (hasDocument && report?.notes?.trim()) {
    lines.push(
      `- 交付索引：[stageId=${stage.id}]（可调用 \`read_stage_document({ stageId: "${stage.id}" })\` 按需读取片段）`,
    );
  }

  const files = report?.filesTouched ?? [];
  if (files.length > 0) {
    const shown = files.slice(0, FILES_LIMIT);
    const extraCount = files.length - shown.length;
    lines.push(
      `- 涉及文件：${shown.join(', ')}${extraCount > 0 ? ` 等共 ${files.length} 个` : ''}`,
    );
  }

  if (report?.verdict) {
    const verdictLabel =
      report.verdict === 'pass'
        ? '通过（pass）'
        : report.verdict === 'design_revision_needed'
          ? '需修订方案（design_revision_needed）'
          : '要求修改（changes_requested）';
    lines.push(`- 审查结论：${verdictLabel}`);
  }

  if (report && report.testsPassed !== null) {
    lines.push(`- 检查结果：${report.testsPassed ? '通过' : '未通过'}`);
  }

  return lines.join('\n');
}

/**
 * Builds compact upstream handoff context:
 * - NEVER inlines full upstream document bodies (`notes`);
 * - Emits only title + core summary (<= 300 chars) + local file path;
 * - Collapses earlier rework rounds of the same role so only the latest round is injected.
 */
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
    const clippedSource = clipWithEllipsis(cleanSource, SOURCE_USER_TEXT_LIMIT);
    sections.push(`[原始需求背景]\n${clippedSource}`);
  }

  const collapsedEntries = collapsePriorStagesByRole(priorStages);
  const intro =
    '以下为本需求前置阶段交付索引（仅含文档标题、核心摘要与本地文件路径，同角色多轮返工已折叠为最新一轮）。**仅在需要核对细节时再按路径按需读取对应片段**（或调用 `read_stage_document` 分段读取），严禁无差别通读全部上游文档；如与真实代码冲突，以真实代码为准：';

  const bodyEntries = collapsedEntries.map((entry) =>
    formatStageEntry(entry, priorStages, reportsByStageId.get(entry.stage.id)),
  );

  sections.push([`[前置阶段交付记录]`, intro, ...bodyEntries].join('\n\n'));
  return sections.join('\n\n');
}
