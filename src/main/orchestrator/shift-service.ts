import type { GitService } from '@main/git/git-service';
import type { StageRepository } from '@main/db/repositories/stage-repository';
import type { RequirementCardDto, RequirementStageDto } from '@shared/domain';

export const SHIFT_CONTEXT_PERCENT_THRESHOLD = 75;
export const SHIFT_INPUT_TOKENS_THRESHOLD = 140_000;
export const FIX_FRESH_TOKENS_THRESHOLD = 80_000;

export interface ShiftEvaluation {
  shouldShift: boolean;
  reason: string | null;
}

/**
 * 上下文容量监控与确定性换班（Shift）服务（借鉴 CrewDesk shift.ts）：
 * 仅在超阈值、高水位返工或主动提交诊断存档时重置新线程，并通过客观系统事实交接。
 */
export class ShiftService {
  constructor(
    private readonly stageRepo: StageRepository,
    private readonly gitService?: GitService,
  ) {}

  evaluateBeforeResume(stage: RequirementStageDto): ShiftEvaluation {
    if (stage.diagnosis || stage.inputSource === 'shift_resume') {
      return {
        shouldShift: true,
        reason: stage.diagnosis
          ? '已完成问题排查并提交诊断存档，开启干净新会话直接实施修改'
          : '已触发上下文换班交接，开启干净新会话继续执行',
      };
    }

    if (!stage.codexThreadId) {
      return { shouldShift: false, reason: null };
    }

    const usage = stage.usage;
    if (!usage) {
      return { shouldShift: false, reason: null };
    }

    if (usage.contextPercent !== null && usage.contextPercent >= SHIFT_CONTEXT_PERCENT_THRESHOLD) {
      return {
        shouldShift: true,
        reason: `当前线程上下文占用已达 ${usage.contextPercent}%（阈值 ${SHIFT_CONTEXT_PERCENT_THRESHOLD}%），自动换班刷新上下文`,
      };
    }

    if (usage.inputTokens >= SHIFT_INPUT_TOKENS_THRESHOLD) {
      return {
        shouldShift: true,
        reason: `当前线程输入 Token 已达 ${usage.inputTokens}（阈值 ${SHIFT_INPUT_TOKENS_THRESHOLD}），自动换班刷新上下文`,
      };
    }

    const isReworkSource =
      stage.inputSource === 'direct_rework' ||
      stage.inputSource === 'direct_retry_hint' ||
      stage.inputSource === 'review_rework';
    if (isReworkSource && usage.inputTokens >= FIX_FRESH_TOKENS_THRESHOLD) {
      return {
        shouldShift: true,
        reason: `返工前线程输入 Token 已达 ${usage.inputTokens}（阈值 ${FIX_FRESH_TOKENS_THRESHOLD}），开启干净新会话修复`,
      };
    }

    return { shouldShift: false, reason: null };
  }

  async buildHandoverFacts(
    req: RequirementCardDto,
    stage: RequirementStageDto,
    workspaceDir?: string | null,
  ): Promise<string> {
    const lines: string[] = [];
    if (req.sourceUserText?.trim()) {
      lines.push(`- 原始需求摘要：${req.sourceUserText.trim().slice(0, 800)}`);
    }

    const events = this.stageRepo.listWorkerEventsByStage(stage.id);
    const decisions = events
      .filter((e) => e.eventType === 'direct_input' && e.payload.source === 'decision_reply')
      .map((e) => String(e.payload.message ?? '').trim())
      .filter(Boolean);
    if (decisions.length > 0) {
      lines.push(`- 本阶段已确认决策：${decisions.join('；')}`);
    }

    const targetDir = workspaceDir ?? req.worktreePath;
    if (targetDir && this.gitService && (await this.gitService.isGitRepo(targetDir))) {
      try {
        const changes = await this.gitService.collectWorkingTreeChanges(
          targetDir,
          req.baseCommitSha,
        );
        if (changes.filesChanged.length > 0) {
          lines.push(
            `- Worktree 当前已修改文件（${changes.filesChanged.length} 个，+${changes.additions}/-${changes.deletions}）：${changes.filesChanged.slice(0, 20).join(', ')}`,
          );
        } else {
          lines.push('- Worktree 当前状态：暂无文件改动');
        }
      } catch {
        // Ignore git inspection error
      }
    }

    return lines.join('\n');
  }
}
