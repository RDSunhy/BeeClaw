import type {
  MemoryDto,
  MessageDto,
  ProjectDto,
  RequirementCardDto,
  RoleDto,
} from '@shared/domain';

export const ROUTER_DIALOGUE_MAX_TURNS = 8;
export const ROUTER_DIALOGUE_MAX_MESSAGES = 16;
const DIALOGUE_ITEM_CHAR_LIMIT = 240;
const ACTIVE_TASK_SUMMARY_LIMIT = 80;

export interface DialogueSlidingWindowResult {
  keptMessages: MessageDto[];
  omittedTurns: number;
}

/**
 * Selects only the most recent `maxTurns` (6~8 turns, default 8) of `user` / `router` dialogue
 * messages so long sessions never bloat the stateless Router prompt.
 */
export function selectDialogueSlidingWindow(
  messages: readonly MessageDto[],
  options?: {
    excludeMessageId?: string;
    maxTurns?: number;
    maxMessages?: number;
  },
): DialogueSlidingWindowResult {
  const maxTurns = options?.maxTurns ?? ROUTER_DIALOGUE_MAX_TURNS;
  const maxMessages = options?.maxMessages ?? ROUTER_DIALOGUE_MAX_MESSAGES;
  const excludeId = options?.excludeMessageId;

  const dialogueOnly = messages.filter(
    (m) => (m.kind === 'user' || m.kind === 'router') && m.id !== excludeId,
  );
  if (dialogueOnly.length === 0) {
    return { keptMessages: [], omittedTurns: 0 };
  }

  // Walk backwards grouping by user turns
  let turnCount = 0;
  let cutIndex = 0;
  let seenAnyUser = false;

  for (let i = dialogueOnly.length - 1; i >= 0; i -= 1) {
    if (dialogueOnly[i].kind === 'user') {
      seenAnyUser = true;
      turnCount += 1;
      if (turnCount >= maxTurns) {
        cutIndex = i;
        break;
      }
    }
  }

  if (!seenAnyUser) {
    cutIndex = Math.max(0, dialogueOnly.length - maxMessages);
  }

  let kept = dialogueOnly.slice(cutIndex);
  if (kept.length > maxMessages) {
    kept = kept.slice(kept.length - maxMessages);
  }

  const keptStartIdx = dialogueOnly.length - kept.length;
  const omittedTurns = dialogueOnly
    .slice(0, Math.max(0, keptStartIdx))
    .filter((m) => m.kind === 'user').length;

  return { keptMessages: kept, omittedTurns };
}

/**
 * Formats the current session task board for the stateless Router:
 * - Active requirements keep concise single-line operational state;
 * - Completed / stopped requirements fold to a single index line (`#id 标题 [已完成]`),
 *   instructing Router to call `query_session_tasks` only when historical detail is needed.
 */
export function formatSessionTasksBoard(sessionTasks: readonly RequirementCardDto[]): string {
  if (sessionTasks.length === 0) {
    return '';
  }

  const activeLines: string[] = [];
  const foldedLines: string[] = [];

  for (const r of sessionTasks) {
    if (r.status === 'completed') {
      foldedLines.push(`- #${r.id} ${r.title} [已完成]`);
      continue;
    }
    if (r.status === 'stopped') {
      foldedLines.push(`- #${r.id} ${r.title} [已停止]`);
      continue;
    }
    const brief = (r.statusSubInfo || r.lastReportSummary || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, ACTIVE_TASK_SUMMARY_LIMIT);
    activeLines.push(
      `- #${r.id} ${r.title} | status=${r.status} | role=${r.roleName} | nextOwner=${r.nextOwner} | reusable=true${brief ? ` | ${brief}` : ''}`,
    );
  }

  const sections: string[] = ['[当前会话需求看板]'];
  if (activeLines.length > 0) {
    sections.push(activeLines.join('\n'));
  }
  if (foldedLines.length > 0) {
    sections.push(
      `已归档/历史需求索引（如需回溯详情请调用 \`query_session_tasks\` 按需查询）：\n${foldedLines.join('\n')}`,
    );
  }
  return sections.join('\n');
}

export interface BuildRouterContextParams {
  routerSystemPrompt: string;
  project: Pick<ProjectDto, 'name' | 'baseBranch' | 'routerNote'>;
  enabledRoles: readonly RoleDto[];
  memories: readonly MemoryDto[];
  guardrailRuleNames: readonly string[];
  sessionTasks: readonly RequirementCardDto[];
  sessionMessages: readonly MessageDto[];
  excludeMessageId?: string;
  codeMap?: string;
  attachmentsHeader?: string;
  turnHintsHeader?: string;
  maxTurns?: number;
}

/**
 * Assembles the stateless Router context header while preserving the four mandatory blocks:
 * global prompt, project note (D28), decision memories, and `必须先问我` guardrails.
 */
export function buildRouterContextHeader(params: BuildRouterContextParams): string {
  const {
    routerSystemPrompt,
    project,
    enabledRoles,
    memories,
    guardrailRuleNames,
    sessionTasks,
    sessionMessages,
    excludeMessageId,
    codeMap = '',
    attachmentsHeader = '',
    turnHintsHeader = '',
    maxTurns = ROUTER_DIALOGUE_MAX_TURNS,
  } = params;

  const enabledRolesHeader = `[当前项目已启用角色]\n${
    enabledRoles.length > 0
      ? enabledRoles
          .map(
            (r) =>
              `- ${r.id} (${r.name}): [权限:${r.accessMode === 'read-only' ? '只读' : '可写'} | 可单点直派:${r.routable ? '是' : '否'}] ${r.scopeSummary || r.description}${r.notScopeSummary ? ` | 不负责: ${r.notScopeSummary}` : ''}`,
          )
          .join('\n')
      : '（无可用角色）'
  }`;

  const memoriesHeader =
    memories.length > 0
      ? `[已启用决策记忆]\n${memories
          .map((m) => `- [${m.memoryType}] ${m.content}`)
          .join('\n')}`
      : '';

  const guardrailHeader =
    guardrailRuleNames.length > 0
      ? `[必须先问我清单]\n${guardrailRuleNames.map((name) => `- ${name}`).join('\n')}`
      : '';

  const sessionTasksHeader = formatSessionTasksBoard(sessionTasks);

  const { keptMessages, omittedTurns } = selectDialogueSlidingWindow(sessionMessages, {
    excludeMessageId,
    maxTurns,
  });

  const recentDialogueHeader =
    keptMessages.length > 0
      ? [
          `[近期对话记录（最近 ${maxTurns} 轮滑动窗口${omittedTurns > 0 ? `，已折叠更早 ${omittedTurns} 轮` : ''}）]`,
          ...keptMessages.map((m) => {
            const who = m.kind === 'user' ? '开发者' : 'Router';
            return `- [${who}] ${m.contentText.replace(/\s+/g, ' ').trim().slice(0, DIALOGUE_ITEM_CHAR_LIMIT)}`;
          }),
        ].join('\n')
      : '';

  return [
    routerSystemPrompt,
    `[项目] ${project.name} (baseBranch=${project.baseBranch})`,
    project.routerNote ? `[项目说明]\n${project.routerNote}` : '',
    codeMap,
    enabledRolesHeader,
    memoriesHeader,
    guardrailHeader,
    sessionTasksHeader,
    recentDialogueHeader,
    attachmentsHeader,
    turnHintsHeader,
  ]
    .filter(Boolean)
    .join('\n\n');
}
