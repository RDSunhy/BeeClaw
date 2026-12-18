import { describe, expect, it } from 'vitest';
import {
  BUILTIN_PRESET_ROLES,
  DEFAULT_ROUTER_SYSTEM_PROMPT,
  DEFAULT_WORKER_COMMON_PROMPT,
} from '../../../src/shared/constants';
import { MCP_TOOL_NAMES } from '../../../src/shared/mcp';

const CREWDESK_FORBIDDEN_TOKENS = [
  'dispatch_task',
  'message_worker',
  'ask_developer',
  'recall(',
  'remember',
  'find_owner',
  'assign_bug',
  'work_log',
  'dispatch_bug_queue',
  'bug_triage',
  'report(',
  'deliver(',
  'report_outcome',
  'report_table_update',
  'set_merge_branch',
  'handback',
  'diagnosis_done',
  'quick_lane',
  'use_repo',
  'raise_question',
  'step_done',
  'set_branches',
  'part_check',
  'start_task',
  'redo_step',
  'check_cases',
  'set_deps',
  'self_change',
  'wk_',
  'evt_',
  '【决定 dc_',
  '【产品答复',
  '【流程 ·',
];

const MOCK_SCENARIO_TRIGGER_TOKENS = [
  'router_confirm',
  '拿不准',
  'worker_decision',
  '分隔符',
  'guardrail_block_h1',
  '高危',
  'npm install',
  'commit_hook_fail',
  'pre-commit',
  'stuck_and_crash_resume',
  '卡死',
  '崩溃',
  'full_pipeline',
  '全流程',
  '[你选择了]',
  '[来自你直达（返工）]',
  '[来自你直达（纠偏重试）]',
];

describe('BeeClaw built-in Router and Role prompts', () => {
  it('DEFAULT_ROUTER_SYSTEM_PROMPT references real BeeClaw Router MCP tools and avoids CrewDesk & Mock triggers', () => {
    const routerTools = [
      MCP_TOOL_NAMES.QUERY_SESSION_TASKS,
      MCP_TOOL_NAMES.CREATE_REQUIREMENT,
      MCP_TOOL_NAMES.SEND_TO_REQUIREMENT,
      MCP_TOOL_NAMES.ASK_USER_CONFIRM,
      MCP_TOOL_NAMES.SUGGEST_MEMORY,
    ];
    for (const toolName of routerTools) {
      expect(DEFAULT_ROUTER_SYSTEM_PROMPT).toContain(toolName);
    }

    const lower = DEFAULT_ROUTER_SYSTEM_PROMPT.toLowerCase();
    for (const forbidden of CREWDESK_FORBIDDEN_TOKENS) {
      expect(lower).not.toContain(forbidden.toLowerCase());
    }
    for (const trigger of MOCK_SCENARIO_TRIGGER_TOKENS) {
      expect(lower).not.toContain(trigger.toLowerCase());
    }
  });

  it('DEFAULT_WORKER_COMMON_PROMPT and BUILTIN_PRESET_ROLES match BeeClaw MCP tools and keep MockAdapter triggers clean', () => {
    expect(DEFAULT_WORKER_COMMON_PROMPT).toContain(MCP_TOOL_NAMES.ASK_DECISION);
    expect(DEFAULT_WORKER_COMMON_PROMPT).toContain(MCP_TOOL_NAMES.REPORT_STAGE);

    expect(BUILTIN_PRESET_ROLES.map((r) => r.id)).toEqual([
      'role-analyst',
      'role-ui',
      'role-architect',
      'role-dev',
      'role-review',
    ]);
    expect(BUILTIN_PRESET_ROLES.map((r) => r.name)).toEqual([
      '需求分析师',
      'UI分析师',
      '技术架构师',
      '开发工程师',
      '代码审核员',
    ]);

    const roleDev = BUILTIN_PRESET_ROLES.find((r) => r.id === 'role-dev')!;
    expect(roleDev.accessMode).toBe('write');
    expect(roleDev.flowMode).toBe('auto');

    for (const readonlyId of ['role-analyst', 'role-ui', 'role-architect', 'role-review']) {
      const role = BUILTIN_PRESET_ROLES.find((r) => r.id === readonlyId)!;
      expect(role.accessMode).toBe('read-only');
      expect(role.flowMode).toBe('review');
    }

    const workerTexts = [
      DEFAULT_WORKER_COMMON_PROMPT,
      ...BUILTIN_PRESET_ROLES.flatMap((r) => [r.description, r.guideMarkdown]),
    ];

    for (const role of BUILTIN_PRESET_ROLES) {
      expect(role.guideMarkdown).toContain(MCP_TOOL_NAMES.REPORT_STAGE);
    }

    for (const text of workerTexts) {
      const lower = text.toLowerCase();
      for (const forbidden of CREWDESK_FORBIDDEN_TOKENS) {
        expect(lower).not.toContain(forbidden.toLowerCase());
      }
      for (const trigger of MOCK_SCENARIO_TRIGGER_TOKENS) {
        expect(lower).not.toContain(trigger.toLowerCase());
      }
    }
  });
});
