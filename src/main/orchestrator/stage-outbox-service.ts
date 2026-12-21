import fs from 'node:fs';
import path from 'node:path';
import type { StageOutboxItem, StageOutboxRepository } from '@main/db/repositories/stage-outbox-repository';
import type { WorklogRepository } from '@main/db/repositories/worklog-repository';
import type { SessionRepository } from '@main/db/repositories/session-repository';
import type {
  MemoryDto,
  MessageAttachments,
  ProjectDto,
  RequirementCardDto,
  RequirementStageDto,
  StageDiagnosis,
} from '@shared/domain';
import { DEFAULT_WORKER_COMMON_PROMPT, RETRY_INTERRUPTED_PREFIX } from '@shared/constants';
import {
  computeStageRound,
  isCodeReviewStage,
  resolveEffectiveDeliveryMode,
} from '@shared/delivery-policy';
import { buildUpstreamHandoffContext, type StageReportSnapshot } from './handoff-context';
import type { ProjectCodeMapService } from './codemap-service';

export interface ResolvedStagePayload {
  promptText: string;
  images: string[];
  inputFilesInWorkspace: string[];
  usedIncrementalResume: boolean;
  consumedOutboxIds: string[];
}

function uniqueValidFiles(paths: string[]): string[] {
  const seen = new Set<string>();
  const valid: string[] = [];
  for (const p of paths) {
    const trimmed = p.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    if (fs.existsSync(trimmed)) {
      seen.add(trimmed);
      valid.push(trimmed);
    }
  }
  return valid;
}

function copyIntoInputsDir(
  inputsDir: string,
  attachments: MessageAttachments | null | undefined,
): string[] {
  if (!attachments) return [];
  const copied: string[] = [];
  fs.mkdirSync(inputsDir, { recursive: true });

  for (const file of attachments.files ?? []) {
    if (!file.path || !fs.existsSync(file.path)) continue;
    const baseName = path.basename(file.path).replace(/[^a-zA-Z0-9._-\u4e00-\u9fa5]/g, '_');
    const dest = path.join(inputsDir, baseName);
    try {
      fs.copyFileSync(file.path, dest);
      copied.push(dest);
    } catch {
      // Ignore unreadable external attachment copy failure
    }
  }

  attachments.pastes?.forEach((paste, idx) => {
    const dest = path.join(inputsDir, `paste-${idx + 1}.txt`);
    try {
      fs.writeFileSync(dest, paste.content, 'utf8');
      copied.push(dest);
    } catch {
      // Ignore paste staging error
    }
  });

  return copied;
}

function formatOutboxSection(items: StageOutboxItem[]): string {
  if (items.length === 0) return '';
  return items
    .map((item) => {
      switch (item.kind) {
        case 'decision_reply':
          return `[开发者决策答复] ${item.contentText}`;
        case 'guardrail_reply':
          return `[操作审批答复] ${item.contentText}`;
        case 'write_access_reply':
          return `[目录权限审批答复] ${item.contentText}`;
        case 'direct_rework':
          return `[开发者直达返工意见] ${item.contentText}`;
        case 'direct_retry_hint':
          return `[开发者纠偏重试提示] ${item.contentText}`;
        case 'user_followup':
          return `[开发者补充指令] ${item.contentText}`;
        case 'nudge_reminder':
          return `[系统轮末提醒] ${item.contentText}`;
        case 'new_memory':
          return `[新增项目约束] ${item.contentText}`;
      }
    })
    .join('\n\n');
}

/**
 * 管理阶段输入附件透传、不可变首轮简报与续跑纯增量信箱投递，
 * 根除 `resume` 重复重喂 1.5 万字 Prompt 与附件丢失问题。
 */
export class StageOutboxService {
  constructor(
    private readonly outboxRepo: StageOutboxRepository,
    private readonly sessionRepo: SessionRepository,
    private readonly worklogRepo: WorklogRepository,
    private readonly codeMapService: ProjectCodeMapService,
  ) {}

  prepareTurnInput(params: {
    project: ProjectDto;
    req: RequirementCardDto;
    stage: RequirementStageDto;
    allStages: RequirementStageDto[];
    reportsByStageId: Map<string, StageReportSnapshot>;
    memories: MemoryDto[];
    guardrailRuleNames: string[];
    turnId: string;
    inputsDir: string;
    repoReadOnlyTarget: string | null;
    shiftHandoverFacts: string | null;
    freshThread: boolean;
    deferConsume?: boolean;
  }): ResolvedStagePayload {
    const pendingOutbox = params.deferConsume
      ? this.outboxRepo.listPendingForStage(params.stage.id)
      : this.outboxRepo.consumeForStage(params.stage.id);
    const consumedOutboxIds = pendingOutbox.map((i) => i.id);

    const imageCandidates: string[] = [];
    const stagedFiles: string[] = [];

    const isFreshOrShiftTurn = params.freshThread || !params.stage.codexThreadId;
    if (isFreshOrShiftTurn && params.req.sourceMessageId) {
      const sourceMsg = this.sessionRepo.getMessageByIdUnsafe(params.req.sourceMessageId);
      if (sourceMsg?.attachments) {
        for (const img of sourceMsg.attachments.images) {
          imageCandidates.push(img.localCachePath);
        }
        stagedFiles.push(...copyIntoInputsDir(params.inputsDir, sourceMsg.attachments));
      }
    }

    for (const item of pendingOutbox) {
      if (item.attachments) {
        for (const img of item.attachments.images) {
          imageCandidates.push(img.localCachePath);
        }
        stagedFiles.push(...copyIntoInputsDir(params.inputsDir, item.attachments));
      }
    }

    const images = uniqueValidFiles(imageCandidates);
    const inputFilesInWorkspace = Array.from(new Set(stagedFiles));
    const attachmentsBlock =
      inputFilesInWorkspace.length > 0 || images.length > 0
        ? [
            '[随附输入材料]',
            ...(inputFilesInWorkspace.length > 0
              ? [`- 已整理参考文件路径：\n${inputFilesInWorkspace.map((f) => `  - ${f}`).join('\n')}`]
              : []),
            ...(images.length > 0
              ? [`- 已随本轮挂载图片数量：${images.length} 张（可直接识别查看）`]
              : []),
          ].join('\n')
        : '';

    const outboxText = formatOutboxSection(pendingOutbox);

    const absRepoReadOnlyTarget =
      params.repoReadOnlyTarget && params.stage.roleSnapshot.accessMode === 'read-only'
        ? path.resolve(params.repoReadOnlyTarget)
        : null;

    const turnContextFooterLines = [
      '[当前执行上下文]',
      `- requirementId: ${params.req.id}`,
      `- stageId: ${params.stage.id}`,
      `- turnId: ${params.turnId}`,
      `- accessMode: ${params.stage.roleSnapshot.accessMode}`,
      ...(absRepoReadOnlyTarget
        ? [
            `- [仓库只读目标目录 / 项目源码根目录]: ${absRepoReadOnlyTarget}（只读角色严禁写入该目录）`,
            `- [只读工作目录提示]: 你当前的 shell 工作目录位于隔离临时目录（非代码仓库根）；调用项目级只读 CLI（如 \`codegraph\`、\`git -C\`、\`rg\` 等）时，请显式传入目标仓库绝对路径或针对 \`${absRepoReadOnlyTarget}\` 执行只读查询，严禁向源码目录写入、修改或删除任何文件（含索引写入或临时文件）。`,
          ]
        : []),
      ...(params.req.branchName ? [`- branch: ${params.req.branchName}`] : []),
      ...(params.req.baseBranch ? [`- baseBranch: ${params.req.baseBranch}`] : []),
      `完成工作后请调用 \`report_stage\`（参数 \`turnId\` 严格填写 "${params.turnId}"）并立即结束本轮输出。`,
    ];
    const turnContextFooter = turnContextFooterLines.join('\n');

    // 路径 B：已有 codexThreadId 且未触发 Shift 换班时，仅投递纯增量信箱内容！
    if (!params.freshThread && params.stage.codexThreadId) {
      const prefix =
        params.stage.inputSource === 'recovery_resume' ? RETRY_INTERRUPTED_PREFIX : '';
      const deltaText = [
        prefix,
        '[增量信箱]',
        outboxText || '请继续推进并按要求调用 `report_stage`（或 `ask_decision`）完成当前阶段收敛。',
        attachmentsBlock,
        turnContextFooter,
      ]
        .filter(Boolean)
        .join('\n\n');

      return {
        promptText: deltaText,
        images,
        inputFilesInWorkspace,
        usedIncrementalResume: true,
        consumedOutboxIds,
      };
    }

    // 路径 A：新线程首轮完整简报或换班（Shift）交接简报
    const memoryText =
      params.memories.length > 0
        ? `[项目决策记忆]\n${params.memories
            .map((m) => `- (${m.memoryType === 'must_do' ? '定了的事' : '不做的事'}) ${m.content}`)
            .join('\n')}`
        : '';

    const guardrailText =
      params.guardrailRuleNames.length > 0
        ? `[必须先问我清单]\n执行涉及以下受保护操作前，须先征得开发者同意（触发规则时系统将暂停弹窗确认）：\n${params.guardrailRuleNames
            .map((name) => `- ${name}`)
            .join('\n')}`
        : '';

    const upstreamHandoffText =
      params.allStages.length > 1
        ? buildUpstreamHandoffContext({
            stages: params.allStages,
            currentStageId: params.stage.id,
            reportsByStageId: params.reportsByStageId,
            sourceUserText: params.req.sourceUserText,
            currentPromptSummary: params.stage.promptSummary,
          })
        : '';

    const stageRound = computeStageRound(params.allStages, params.stage);
    const isReviewStage = isCodeReviewStage(params.stage, params.req);
    const isIncrementalReReview = isReviewStage && stageRound >= 2;
    const effectiveDeliveryMode = resolveEffectiveDeliveryMode({
      deliveryLevel: params.req.pipeline?.deliveryLevel ?? 'auto',
      templateId: params.req.pipeline?.templateId ?? params.req.pipelineTemplateId ?? null,
      requiresCommit: params.req.pipeline?.requiresCommit ?? true,
      roleRound: stageRound,
      reworkRound: params.req.reworkRound,
    });

    const incrementalReReviewBlock = isIncrementalReReview
      ? buildIncrementalReReviewBlock({
          allStages: params.allStages,
          currentStage: params.stage,
          stageRound,
          reportsByStageId: params.reportsByStageId,
        })
      : '';

    const codeMap = isIncrementalReReview ? '' : this.codeMapService.getForWorker(params.project);
    const recentWorklogs = isIncrementalReReview
      ? []
      : this.worklogRepo.listRecentByProject(params.project.id, 3);
    const worklogsBlock =
      recentWorklogs.length > 0
        ? `[项目近期已交付记录]\n${recentWorklogs
            .map(
              (w) =>
                `- #${w.requirementId} ${w.title}: ${w.summary.slice(0, 120)}${
                  w.touchedFiles.length > 0 ? `（涉及：${w.touchedFiles.slice(0, 5).join(', ')}）` : ''
                }`,
            )
            .join('\n')}`
        : '';

    const diagnosisBlock = params.stage.diagnosis
      ? formatDiagnosisBlock(params.stage.diagnosis)
      : '';

    const deliverableFormatBlock =
      effectiveDeliveryMode === 'none'
        ? [
            '[交付级别：纯文本精简结论（不生成交付文档）]',
            '- 本次为纯问答 / 代码咨询 / 只读快查，**无需生成长文档、不落盘交付文档**。',
            '- 调用 `report_stage` 时，直接把精简纯文本结论写入 `summary`，可留空 `notes` 且不填 `documentTitle`，严禁套用长文档大纲，严禁输出 `<html>`、`<style>` 或 HTML/CSS 骨架。',
          ].join('\n')
        : effectiveDeliveryMode === 'brief'
          ? [
              '[交付级别：精简变更简报（brief）]',
              '- 调用 `report_stage` 时，`notes` **仅允许输出 ≤15 行纯 Markdown**，严格只包含以下三项：',
              '  1. **变更文件**（列表）',
              '  2. **核心改动**（简明要点）',
              '  3. **验证结果**（命令与通过情况）',
              '- 禁止套用长文档大纲、背景铺垫，严禁输出 `<html>`、`<style>` 或整套 HTML/CSS 骨架。',
              '- `summary` 请浓缩为 1–3 条核心要点。',
            ].join('\n')
          : [
              '[交付级别：完整结构化 Markdown 文档（full）]',
              '- 无论角色呈现偏好为何，调用 `report_stage` 时 `notes` **一律只输出精简的结构化 Markdown**：`# 文档标题` → `> 核心结论摘要` → `## 一、...` / `### 1.1 ...`。',
              '- **严禁输出 `<!DOCTYPE html>`、`<html>`、`<style>` 或任何 HTML/CSS 骨架**（HTML 报告视图与导出由应用前端统一模板自动套壳渲染）。',
              '- 流程/架构/状态机优先使用 **Mermaid 图表**（```` ```mermaid ````），对比项/字段表/验收清单优先使用 **Markdown 表格与 Checkbox**。',
              '- `summary` 字段请提炼 3–5 条核心要点，方便主对话流摘要展示与下游交接。',
            ].join('\n');

    const promptParts = [
      params.stage.inputSource === 'recovery_resume' ? RETRY_INTERRUPTED_PREFIX : '',
      params.stage.roleSnapshot.guideMarkdown.trim(),
      `[任务指令]\n${params.stage.promptSummary}`,
      incrementalReReviewBlock,
      params.shiftHandoverFacts ? `[上下文换班交接事实]\n${params.shiftHandoverFacts}` : '',
      diagnosisBlock,
      outboxText ? `[最新追加消息]\n${outboxText}` : '',
      attachmentsBlock,
      upstreamHandoffText.trim(),
      codeMap,
      worklogsBlock,
      memoryText,
      deliverableFormatBlock,
      DEFAULT_WORKER_COMMON_PROMPT,
      guardrailText,
      turnContextFooter,
    ].filter(Boolean);

    return {
      promptText: promptParts.join('\n\n'),
      images,
      inputFilesInWorkspace,
      usedIncrementalResume: false,
      consumedOutboxIds,
    };
  }
}

function formatDiagnosisBlock(diagnosis: StageDiagnosis): string {
  return [
    '[上一轮排查诊断结论]',
    `- 根因定位：${diagnosis.rootCause}`,
    ...(diagnosis.targetFiles.length > 0
      ? [`- 目标文件：${diagnosis.targetFiles.join(', ')}`]
      : []),
    `- 实施修复计划：${diagnosis.fixPlan}`,
  ].join('\n');
}

function buildIncrementalReReviewBlock(params: {
  allStages: RequirementStageDto[];
  currentStage: RequirementStageDto;
  stageRound: number;
  reportsByStageId: Map<string, StageReportSnapshot>;
}): string {
  const { allStages, currentStage, stageRound, reportsByStageId } = params;
  const priorStages = allStages
    .filter(
      (s) =>
        s.id !== currentStage.id &&
        s.stageIndex < currentStage.stageIndex &&
        (s.status === 'done' || s.status === 'returned'),
    )
    .sort((a, b) => a.stageIndex - b.stageIndex);

  const prevReviewStage = [...priorStages]
    .reverse()
    .find((s) => s.roleId === currentStage.roleId);
  const prevReviewReport = prevReviewStage
    ? reportsByStageId.get(prevReviewStage.id)
    : undefined;

  const latestDevAfterPrevReview = [...priorStages]
    .reverse()
    .find(
      (s) =>
        s.roleSnapshot.accessMode === 'write' &&
        (!prevReviewStage || s.stageIndex > prevReviewStage.stageIndex),
    );
  const latestDevReport = latestDevAfterPrevReview
    ? reportsByStageId.get(latestDevAfterPrevReview.id)
    : undefined;

  const lines = [
    `[代码审核员增量复审模式（第 ${stageRound} 轮复审）]`,
    '- 本轮为**增量复审**：请仅核验「上一轮审查提出的未关闭问题清单 + 本轮开发新增的增量改动 / Git Diff」。',
    '- 确认上一轮问题已修复且无明显回归，即可直接提交 `verdict: "pass"` 放行。',
    '- **严禁在复审轮次重新全量扫库或发散提出无关的新需求**。',
  ];

  const findings = prevReviewReport?.findings ?? [];
  if (findings.length > 0) {
    lines.push('上一轮审查未关闭问题清单：');
    findings.slice(0, 12).forEach((f, idx) => {
      const loc = f.file ? `${f.file}${f.line ? `:${f.line}` : ''} — ` : '';
      lines.push(
        `${idx + 1}. [${f.severity}] ${loc}${f.message}${f.suggestion ? `（建议：${f.suggestion}）` : ''}`,
      );
    });
  } else if (prevReviewReport?.summary || prevReviewStage?.outputSummary) {
    lines.push(
      `上一轮审查结论：${(prevReviewReport?.summary || prevReviewStage?.outputSummary || '').trim().slice(0, 300)}`,
    );
  }

  const incrementalFiles = latestDevReport?.filesTouched ?? [];
  if (incrementalFiles.length > 0) {
    lines.push(`本轮开发增量改动文件：${incrementalFiles.slice(0, 20).join(', ')}`);
  }

  return lines.join('\n');
}
