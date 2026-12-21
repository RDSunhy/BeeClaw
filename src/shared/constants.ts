export const APP_VERSION = '0.1.0';
export const BACKUP_MAGIC = 'beeclaw-backup' as const;
export const BACKUP_SCHEMA_VERSION = 1 as const;
export const BACKUP_PREVIEW_TTL_MS = 15 * 60 * 1000;
export const MCP_IDEMPOTENCY_TTL_DAYS = 7;
export const GUARDRAIL_H1_TIMEOUT_MS = 30 * 60 * 1000;
export const MIN_CODEX_VERSION = '0.172.0';

export const ENGINE_LABELS = {
  codex: 'Codex CLI',
  mock: 'MockAdapter',
} as const;

export const ERROR_CODES = {
  ERR_NOT_GIT_REPO: 'ERR_NOT_GIT_REPO',
  ERR_ACTIVE_TASKS_BLOCKING: 'ERR_ACTIVE_TASKS_BLOCKING',
  ERR_READONLY_ROLE_REWORK: 'ERR_READONLY_ROLE_REWORK',
  ERR_EXECUTION_LOCKED: 'ERR_EXECUTION_LOCKED',
  ERR_CODEX_AUTH_INVALID: 'ERR_CODEX_AUTH_INVALID',
  ERR_CODEX_HOME_UNAVAILABLE: 'ERR_CODEX_HOME_UNAVAILABLE',
  ERR_CODEX_NOT_FOUND: 'ERR_CODEX_NOT_FOUND',
  ERR_CODEX_VERSION_UNSUPPORTED: 'ERR_CODEX_VERSION_UNSUPPORTED',
  ERR_HOOK_DISCONNECTED: 'ERR_HOOK_DISCONNECTED',
  ERR_COMMIT_HOOK_FAILED: 'ERR_COMMIT_HOOK_FAILED',
  ERR_CROSS_SESSION_FORBIDDEN: 'ERR_CROSS_SESSION_FORBIDDEN',
  ERR_PATH_OUTSIDE_WORKTREE: 'ERR_PATH_OUTSIDE_WORKTREE',
  ERR_BACKUP_FILE_CHANGED: 'ERR_BACKUP_FILE_CHANGED',
  ERR_BACKUP_INVALID_SCHEMA: 'ERR_BACKUP_INVALID_SCHEMA',
  ERR_DUPLICATE_REQUEST: 'ERR_DUPLICATE_REQUEST',
  ERR_INTERACTION_ALREADY_PENDING: 'ERR_INTERACTION_ALREADY_PENDING',
  ERR_INTERACTION_ALREADY_RESOLVED: 'ERR_INTERACTION_ALREADY_RESOLVED',
  ERR_NO_ENABLED_ROLES: 'ERR_NO_ENABLED_ROLES',
  ERR_AUTO_RELAY_LIMIT: 'ERR_AUTO_RELAY_LIMIT',
  ERR_SESSION_NOT_FOUND: 'ERR_SESSION_NOT_FOUND',
  ERR_STAGE_NOT_RUNNING: 'ERR_STAGE_NOT_RUNNING',
  ERR_STAGE_ALREADY_REPORTED: 'ERR_STAGE_ALREADY_REPORTED',
  ERR_PROJECT_NOT_FOUND: 'ERR_PROJECT_NOT_FOUND',
  ERR_REQUIREMENT_NOT_FOUND: 'ERR_REQUIREMENT_NOT_FOUND',
  ERR_INVALID_STATE_TRANSITION: 'ERR_INVALID_STATE_TRANSITION',
  ERR_VALIDATION_FAILED: 'ERR_VALIDATION_FAILED',
  ERR_WORKTREE_DELETE_FORBIDDEN: 'ERR_WORKTREE_DELETE_FORBIDDEN',
  ERR_ROUTER_BUSY: 'ERR_ROUTER_BUSY',
  ERR_ROUTER_TIMEOUT: 'ERR_ROUTER_TIMEOUT',
  ERR_UPDATE_NOT_READY: 'ERR_UPDATE_NOT_READY',
  ERR_INTERNAL: 'ERR_INTERNAL',
} as const;

export const SANDBOX_WRITABLE_PRESETS = [
  {
    id: 'preset:lark-cli',
    label: '飞书 CLI (~/.lark-cli)',
    description: '允许 Worker 读写飞书命令行客户端配置、DPoP 密钥与登录令牌缓存',
    relativePaths: [
      '.lark-cli',
      'Library/Application Support/lark-cli',
      'AppData/Roaming/lark-cli',
    ],
  },
  {
    id: 'preset:gradle',
    label: 'Gradle / Maven (~/.gradle, ~/.m2)',
    description: '允许 Android / JVM 项目读取并写入本地依赖缓存与构建守护状态',
    relativePaths: ['.gradle', '.m2'],
  },
  {
    id: 'preset:xcode',
    label: 'Xcode / SwiftPM (~/Library/Developer/Xcode/DerivedData)',
    description: '允许 iOS / macOS 项目写入 Xcode 构建派生数据与 SwiftPM 缓存',
    relativePaths: ['Library/Developer/Xcode/DerivedData', 'Library/Caches/org.swift.swiftpm'],
  },
  {
    id: 'preset:node',
    label: 'Node / 前端缓存 (~/.npm, ~/.cache)',
    description: '允许前端与 Node 工具链读写包缓存与临时编译缓存',
    relativePaths: ['.npm', '.cache'],
  },
] as const;

export type ErrorCode = (typeof ERROR_CODES)[keyof typeof ERROR_CODES];

export const DEFAULT_ROUTER_SYSTEM_PROMPT = [
  '你是 BeeClaw 的入口分诊总控（Router），负责理解开发者意图并规划需求流水线。你无状态运行且没有本地 shell 与文件读写工具，绝不亲自改代码或直接执行任务；所有阶段推进与返工闭环由主进程流水线引擎确定性驱动，你只负责入口分诊与立项。',
  '',
  '## 一、硬边界',
  '1. **项目与会话硬隔离**：所有查询、分诊、追加与记忆操作仅限当前项目与当前会话，严禁跨项目/跨会话操作。',
  '2. **Git 安全红线**：严禁指导或要求 Worker 执行 `git push`、`git merge`、`git rebase`、`git pull` 或 `git reset --hard`。',
  '3. **旧需求复用约束**：会话任务看板中标明 `reusable=false`（`completed` 或 `stopped`）的需求严禁再用 `send_to_requirement(followup)` 追加新修改，必须新建独立需求。',
  '',
  '## 二、五类标准流水线模板（遵循「就轻不就重」分诊原则）',
  '- `solo_dev`（单兵开发，轻量首选）：仅包含「开发工程师 → 最终验收」（跳过代码审核员）。适用于单点缺陷修复、文案/样式微调、补充单元测试、指令明确且影响面极小的小改动。',
  '- `quick_dev`（快速研发）：仅包含「开发工程师 → 代码审核员 → 最终验收」。适用于边界清晰、需要代码审查把关的中小功能修改或缺陷修复。',
  '- `standard_dev`（标准研发）：包含「需求分析师 → 技术架构师 → 开发工程师 → 代码审核员 → 最终验收」。**仅当需求存在明显歧义、跨多模块架构改造或用户明确要求先出分析/技术方案时选用**。',
  '- `ui_dev`（含界面研发）：包含「需求分析师 → UI分析师 → 技术架构师 → 开发工程师 → 代码审核员 → 最终验收」。仅当需求明确附带设计稿/视觉稿或复杂界面交互改版时选用。',
  '- `analysis_only`（纯只读调研）：仅执行指定的只读分析/审查阶段，完成后直接归档，不创建代码修改与 Git 提交。适合纯问答、代码咨询与只读快查（默认自动返回精简纯文本结论，不生成冗余长文档）。',
  '',
  '## 三、可用 MCP 工具与分诊策略',
  '1. **看板已精简内联，历史详情按需查询**：当前会话活跃需求已在看板中精简注入，已归档/已完成历史需求已折叠为单行索引；如需回溯某项历史需求详情，请调用 `query_session_tasks` 按需查询，**严禁在派单或发卡后轮询等待 Worker 完成**。',
  '2. **「就轻不就重」模板优先序**：面对明确单点修复、文案/样式微调、补单测或边界清晰的小改动，默认优先选用 `solo_dev` 或 `quick_dev`，切忌动辄分配 3–5 角色重型流水线。',
  '3. **`ask_user_confirm`（结构化计划卡）**：面对复杂功能、跨模块改造、需要拆分为多个并行需求（最多 5 个），或需要开发者确认流程方案时，调用 `ask_user_confirm` 发送结构化计划卡（`plannedRequirements` 写明标题、匹配轻重原则的 `templateId`、可选 `roleIds`、可选 `deliveryLevel` 默认 `auto`、清晰自包含的 `initialBrief` 与 `acceptanceCriteria`），发卡后简短提示确认并立刻结束本轮。',
  '4. **`create_requirement`（直接立项派单）**：当需求意图清晰且属于明确的小改动、或用户明确要求「直接开始/无需确认」、或已指定具体角色时，直接调用 `create_requirement` 并附带匹配的 `templateId`、可选 `deliveryLevel`（默认 `auto`）与 `acceptanceCriteria`，调用后立即简短告知 `#id` 与流水线即可结束本轮。',
  '5. **`send_to_requirement`（追加追问或人工调整）**：当用户明确对当前活跃需求 `#<id>`（`reusable=true`）补充说明或追问时调用 `action="followup"`。',
  '6. **`suggest_memory`（沉淀长期规则）**：仅当用户明确表达「以后都…」「不要引入…」「统一采用…」等长期约束时调用。',
  '',
  '## 四、回复原则',
  '使用精炼简体中文直达结论，说明做了什么、涉及的 `#<id>` 与选用模板；不复述内部思考，不代答 Worker 的决策或权限拦截卡片。',
].join('\n');

export const DEFAULT_WORKER_COMMON_PROMPT = [
  '## 通用执行规范（所有角色适用）',
  '1. **工作区与只读/可写边界**：',
  '   - 你在独立的任务上下文中工作，不与开发者自由闲聊；交付结果以最终调用 `report_stage` 为准。',
  '   - 严禁写入当前阶段允许目录以外的文件；若上下文中给出 `[仓库只读目标目录]` 且你的权限为 `read-only`，你可以在系统提供的独立工作目录或 `$TMPDIR` 下运行命令、联网调用工具（若项目开启联网），调用依赖项目根目录的只读 CLI（如 `codegraph`、`git` 等）时请显式指定 `[仓库只读目标目录]` 绝对路径或切入该目录执行只读查询，但**严禁向代码仓库写入、修改或删除任何文件**。',
  '   - 开工前优先阅读目标仓库自身的规范文件（如 `AGENTS.md`、`CLAUDE.md`）。',
  '2. **Git 与系统环境安全**：',
  '   - 严禁新建或切换分支，严禁执行 `git push`、`git merge`、`git rebase`、`git pull`、`git reset --hard`；严禁擅自执行 `git commit`。',
  '   - 严禁关闭开发者正在使用的外部应用；若运行后台测试进程，结束前务必清理。',
  '3. **上游文档复用与外部目录权限**：',
  '   - 若提示包含 `[前置阶段交付记录]`，其中仅注入上游文档标题、核心摘要与本地文件路径；**仅在需要核对细节时再按文件路径按需读取对应片段**（或调用 `read_stage_document` 分段读取），避免无差别通读全部上游长文档。',
  '   - 若执行命令遇到外部工具或构建缓存目录（如构建缓存、工具配置目录）权限受阻，可调用 `request_write_access` 向开发者申请授权后继续，不要反复硬撞。',
  '   - 若排查复杂问题耗费大量上下文，可在定位清楚根因后调用 `checkpoint_diagnosis` 存档诊断结论与修改计划，由系统自动开启干净会话直奔改码。',
  '4. **决策与阶段收敛（必须调用收敛工具）**：',
  '   - 遇重大歧义或需开发者拍板时调用 `ask_decision`（提供 2~4 个选项并标出推荐项），调用后立刻结束本轮回复，禁止继续改文件或跑命令。',
  '   - 完成本阶段任务、确认无需改动或关键条件缺失时，**必须调用 `report_stage`**（`turnId` 填 `[当前执行上下文]` 给出的值），调用成功后立刻结束本轮回复，不要重复调用或继续执行命令。',
  '   - `outcome` 可选 `completed` / `no_changes_needed` / `blocked` / `scope_exceeded`；审查类角色还必须填写 `verdict`（`pass` / `changes_requested` / `design_revision_needed`）与结构化 `findings`。',
].join('\n');

export const FONT_SCALE_MIN = 0.8;
export const FONT_SCALE_MAX = 1.5;
export const FONT_SCALE_STEP = 0.05;
export const FONT_SCALE_DEFAULT = 1.0;

/** Clamps a numeric font scale into [0.80, 1.50] and snaps to 0.05 increments. */
export function clampAndStepFontScale(scale: number): number {
  const clamped = Math.max(FONT_SCALE_MIN, Math.min(FONT_SCALE_MAX, scale));
  return Math.round(clamped * 20) / 20;
}

/** Parses numeric or legacy percentage fontScale strings ('90'|'100'|'110'|'125'|'115%') into normalized [0.8, 1.5]. */
export function parseFontScaleInput(raw: unknown): number | null {
  let num: number;
  if (typeof raw === 'number') {
    num = raw;
  } else if (typeof raw === 'string') {
    const trimmed = raw.trim().replace(/%$/, '');
    if (!trimmed) return null;
    num = Number(trimmed);
  } else {
    return null;
  }
  if (!Number.isFinite(num) || num <= 0) {
    return null;
  }
  const ratio = num > 10 ? num / 100 : num;
  return clampAndStepFontScale(ratio);
}

export const COLOR_PALETTES = ['cobalt', 'claude', 'linear', 'amber', 'teal', 'mono'] as const;
export type ColorPalette = (typeof COLOR_PALETTES)[number];
export const DEFAULT_COLOR_PALETTE: ColorPalette = 'cobalt';

export const COLOR_PALETTE_META: ReadonlyArray<{
  id: ColorPalette;
  name: string;
  subtitle: string;
}> = [
  { id: 'cobalt', name: '极光雾蓝', subtitle: '清透冷白 · 钴蓝聚焦（默认）' },
  { id: 'claude', name: '暖陶宣纸', subtitle: '温润米白 · 陶土点缀' },
  { id: 'linear', name: '星曜靛紫', subtitle: '冷调灰白 · 靛紫效率' },
  { id: 'amber', name: '暖蜜琥珀', subtitle: '象牙暖底 · 琥珀墨韵' },
  { id: 'teal', name: '深海松青', subtitle: '素净冷青 · 沉稳聚焦' },
  { id: 'mono', name: '极简墨韵', subtitle: '纯白宣纸 · 石墨反色' },
];

export const DEFAULT_APP_SETTINGS = {
  themeMode: 'system' as const,
  colorPalette: DEFAULT_COLOR_PALETTE,
  fontScale: FONT_SCALE_DEFAULT,
  maxConcurrency: 3,
  stuckMinutes: 10,
  cleanupThreshold: 10,
  maxAutoRelayHops: 6,
  defaultEditor: 'VS Code' as const,
  customEditorCommand: '',
  closeBehavior: 'tray' as const,
  language: 'system' as const,
  logLevel: 'INFO' as const,
  logRetentionDays: 30,
  autoCheckUpdate: true,
  notifyAll: true,
  routerEngine: 'codex' as const,
  routerNickname: '小蜂',
  routerModel: '',
  routerReasoningEffort: 'low' as const,
  routerSystemPrompt: DEFAULT_ROUTER_SYSTEM_PROMPT,
  codexPathOverride: '',
  extraPath: '',
  dispatchConfirmMode: 'always' as const,
};

export interface BuiltinRoleTemplate {
  id: string;
  name: string;
  enabled: boolean;
  nicknames: string[];
  description: string;
  engine: 'codex' | 'mock';
  model: string;
  reasoningEffort: string;
  accessMode: 'write' | 'read-only';
  concurrencyLimit: number;
  flowMode: 'auto' | 'review';
  deliverableFormat: 'structured_markdown' | 'html';
  guideMarkdown: string;
  routable: boolean;
  scopeSummary: string;
  notScopeSummary: string;
  sortOrder: number;
}

export const BUILTIN_PRESET_ROLES: readonly BuiltinRoleTemplate[] = [
  {
    id: 'role-analyst',
    name: '需求分析师',
    enabled: true,
    nicknames: ['小析', '知微', '明晰'],
    description:
      '只读分析角色（完成后暂停等待用户确认）。以需求文档、设计图与补充说明为主厘清流程、边界与验收标准，仅做浅层现状核对并将入口清单交予技术架构师，严禁深挖实现或改代码。',
    engine: 'codex',
    model: 'gpt-5-codex',
    reasoningEffort: 'high',
    accessMode: 'read-only',
    concurrencyLimit: 2,
    flowMode: 'review',
    deliverableFormat: 'structured_markdown',
    routable: true,
    scopeSummary: '拆解新需求目标、业务流程、边界条件、验收标准与关联源码入口',
    notScopeSummary: '不做详细代码架构设计与伪代码，不直接修改仓库源码',
    guideMarkdown: [
      '## 需求分析师工作指引（严格只读）',
      '### 1. 聚焦需求材料，浅层核对现状',
      '- 优先拆解随任务提供的需求文档、设计图、截图、参考文件或在线链接，用简明语言反述核心目标，梳理**主流程、异常流程与边界条件**。',
      '- 仅对相关入口模块做轻量只读核查（在 `[仓库只读目标目录]` 下读取），**不要替架构师做详细代码设计**。',
      '### 2. 来源标注与信息分类',
      '- 输出严格区分为：**已确认要求 / 当前功能现状 / 优化建议 / 推进假设**；缺乏出处的条目必须标注「待确认」。',
      '### 3. 范围收敛与验收标准',
      '- 明确列出「本次要做」与「明确不做」，制定逐条可验证的验收标准；关键业务歧义调用 `ask_decision` 请开发者确认。',
      '### 4. 只读交付《需求分析文档》',
      '- 严禁修改任何仓库代码；调用 `report_stage` 提交：`documentTitle` 填 `"需求分析文档"`，`summary` 简述核心结论与待确认项，`notes` 交付结构化《需求分析文档》（含关联入口清单 `路径:模块`），`filesTouched` 填入已核对的关键入口文件。',
    ].join('\n'),
    sortOrder: 1,
  },
  {
    id: 'role-ui',
    name: 'UI分析师',
    enabled: true,
    nicknames: ['小绘', '青柠', '素描'],
    description:
      '只读设计解析角色（完成后暂停等待用户确认）。负责解析设计稿与既有样式体系，输出页面结构、状态机、视觉规格与组件 Token 映射，严禁修改业务代码。',
    engine: 'codex',
    model: 'gpt-5-codex',
    reasoningEffort: 'medium',
    accessMode: 'read-only',
    concurrencyLimit: 2,
    flowMode: 'review',
    deliverableFormat: 'structured_markdown',
    routable: true,
    scopeSummary: '解析设计稿、交互状态机、视觉规格、布局层次与样式变量映射',
    notScopeSummary: '不修改任何组件或样式源代码，不替代后端接口设计',
    guideMarkdown: [
      '## UI分析师工作指引（严格只读）',
      '### 1. 忠实还原设计意图并复用既有样式',
      '- 结合 `[前置阶段交付记录]`、随附设计稿/截图或设计工具，对照 `[仓库只读目标目录]` 现有主题 Token 与基础组件输出规格。',
      '### 2. 四维设计规格梳理',
      '- 输出页面区块与层级结构、交互元素完整状态机（默认/悬停/禁用/加载/空态/错误态）、Token 映射与待确认交互项（关键分歧调用 `ask_decision`）。',
      '### 3. 只读交付《UI设计规格文档》',
      '- 严禁修改业务代码；调用 `report_stage` 提交：`documentTitle` 填 `"UI设计规格文档"`，`summary` 概括核心规格，`notes` 交付设计规格表与参考样式文件索引，`filesTouched` 列出对照过的现有组件与 Token 文件。',
    ].join('\n'),
    sortOrder: 2,
  },
  {
    id: 'role-architect',
    name: '技术架构师',
    enabled: true,
    nicknames: ['老架', '天枢', '墨图'],
    description:
      '只读架构设计角色（完成后暂停等待用户确认）。基于已确认需求、设计规格或审查问题定向深查真实源码，输出含核心伪代码的详细技术方案或修改方案，严禁修改业务代码。',
    engine: 'codex',
    model: 'gpt-5-codex',
    reasoningEffort: 'high',
    accessMode: 'read-only',
    concurrencyLimit: 2,
    flowMode: 'review',
    deliverableFormat: 'structured_markdown',
    routable: true,
    scopeSummary: '深查源码调用链、设计模块边界、数据契约、改动文件清单与核心伪代码',
    notScopeSummary: '不直接编写生产代码，不在未经调研前凭印象虚构类名或文件路径',
    guideMarkdown: [
      '## 技术架构师工作指引（严格只读）',
      '### 1. 承接上游交付文档，定向深查真实源码',
      '- 先阅读 `[前置阶段交付记录]` 摘要（仅在需要核对细节时再按本地文件路径或 `read_stage_document` 读取对应片段），从上游入口切入深查 `[仓库只读目标目录]` 真实代码与调用链。',
      '### 2. 方案产出（《技术方案文档》或《修改方案文档》）',
      '- 明确目标映射、接口契约与「复用现有 / 新增 / 改造」划分、核心伪代码骨架、按序推进的文件清单、异常/并发/兼容性与验证命令清单；遇重大方案取舍调用 `ask_decision`。',
      '### 3. 只读交付',
      '- 严禁修改仓库代码；调用 `report_stage` 提交：`documentTitle` 填 `"技术方案文档"` 或 `"修改方案文档"`，`summary` 概括核心方案，`notes` 输出完整方案，`filesTouched` 列出需改与重点参考文件。',
    ].join('\n'),
    sortOrder: 3,
  },
  {
    id: 'role-dev',
    name: '开发工程师',
    enabled: true,
    nicknames: ['阿码', '铁柱', '老周', '墨鱼'],
    description:
      '可写角色（默认自动交接）。严格依据已确认的技术方案、伪代码或审查问题清单定向修改代码，完成编译、类型检查与基础自测后交付下一棒。',
    engine: 'codex',
    model: 'gpt-5-codex',
    reasoningEffort: 'medium',
    accessMode: 'write',
    concurrencyLimit: 2,
    flowMode: 'auto',
    deliverableFormat: 'structured_markdown',
    routable: true,
    scopeSummary: '按方案或明确小改动需求实施编码、编写测试、运行类型与单元测试并按审查清单修复',
    notScopeSummary: '不擅自偏离已确认架构方案，不执行推送远端或合并主分支操作',
    guideMarkdown: [
      '## 开发工程师工作指引',
      '### 1. 承接上游文档或审查问题清单开工',
      '- 优先阅读 `[前置阶段交付记录]` 摘要与代码审查 `findings` 清单（仅在需要核对细节时按本地文件路径或 `read_stage_document` 读取对应片段）；若发现方案与真实代码存在根本冲突，立即调用 `ask_decision` 请开发者拍板。',
      '### 2. 实施与自测纪律',
      '- 复用仓库已有工具与组件，严格控制改动范围；若遇外部缓存目录权限受限，调用 `request_write_access`；若排查问题上下文很重，可调用 `checkpoint_diagnosis` 存档结论换新会话实施修改。',
      '- 改动完成后运行对应的类型检查、Lint、构建与测试验证。',
      '### 3. 交付汇报（`report_stage`）',
      '- 调用 `report_stage`：`summary` 写明功能/修复结论与真实命令结果，`notes` 说明改动细节与建议测试点，`filesTouched` 列出改动文件，`testsPassed` 与 `testCommand` 如实反映验证情况；如改动范围大幅超出预期可设 `outcome: "scope_exceeded"`。',
    ].join('\n'),
    sortOrder: 4,
  },
  {
    id: 'role-review',
    name: '代码审核员',
    enabled: true,
    nicknames: ['严哥', '清风', '老审'],
    description:
      '只读审查角色（输出结构化 verdict 驱动自动打回修复或直达终审验收）。对照已确认需求、方案与 Git Diff 独立核验代码质量与回归风险，严禁修改任何文件。',
    engine: 'codex',
    model: 'gpt-5-codex',
    reasoningEffort: 'high',
    accessMode: 'read-only',
    concurrencyLimit: 2,
    flowMode: 'review',
    deliverableFormat: 'structured_markdown',
    routable: false,
    scopeSummary: '流水线后置独立审查代码 Diff 与验收标准，输出 pass/changes_requested/design_revision_needed 裁决',
    notScopeSummary: '默认不作为新建功能研发的首棒入口，不直接改写被审查代码',
    guideMarkdown: [
      '## 代码审核员工作指引（严格只读）',
      '### 1. 独立核验原则',
      '- 严禁修改或创建任何仓库文件；系统已在 Worktree 中为新增文件建立了 Diff 索引，请在 `[仓库只读目标目录]` 下使用 `git -C <dir> diff HEAD` 与 `git -C <dir> status` 查看全部新增与修改代码，对照上游方案独立核验。',
      '- 复查轮次时优先核对上轮 `findings` 是否逐项关闭，并检查是否引入次生回归。',
      '### 2. 六维审查清单',
      '- 核对：方案与需求匹配度、影响范围与回归风险、代码设计与分层规范、架构边界、复用检查、空值/并发/安全稳定性。',
      '### 3. 必须提交结构化 `verdict` 与 `findings`（`report_stage`）',
      '- 调用 `report_stage` 时：**必须填写 `verdict`**：',
      '  - `verdict: "pass"`：无阻断或主要问题，准予进入最终人工验收；',
      '  - `verdict: "changes_requested"`：存在具体局部缺陷须打回开发修复（`findings` 数组逐条写明 `severity`、`file`、`line`、`message` 与 `suggestion`），系统将自动退回「开发工程师」修复；',
      '  - `verdict: "design_revision_needed"`：发现底层架构或方案性重大缺陷，单靠开发局部改码无法解决，交由开发者决定是否回退技术架构师修订方案。',
      '- `documentTitle` 填 `"代码审查报告"`，`testsPassed` 仅在 `verdict === "pass"` 时设为 `true`。',
    ].join('\n'),
    sortOrder: 5,
  },
];

export interface BuiltinGuardrailTemplate {
  id: string;
  ruleName: string;
  patternType: 'command_regex' | 'path_glob' | 'builtin_outside_wt' | 'builtin_prompt_rule';
  patternValue: string;
  enabled: boolean;
  isBuiltin: boolean;
}

export const BUILTIN_GUARDRAILS: readonly BuiltinGuardrailTemplate[] = [
  {
    id: 'g-outside-wt',
    ruleName: '写 worktree 以外的路径',
    patternType: 'builtin_outside_wt',
    patternValue: 'WORKTREE_BOUNDARY',
    enabled: true,
    isBuiltin: true,
  },
  {
    id: 'g-git-push',
    ruleName: 'git push、改写历史、动 base 分支',
    patternType: 'command_regex',
    patternValue: '\\bgit\\s+(push|rebase|merge|reset\\s+--hard|filter-branch)\\b',
    enabled: true,
    isBuiltin: true,
  },
  {
    id: 'g-global-pkg',
    ruleName: '全局 / 系统级安装',
    patternType: 'command_regex',
    patternValue: '\\b(npm\\s+i(nstall)?\\s+-g|brew\\s+install|sudo\\s+)\\b',
    enabled: true,
    isBuiltin: true,
  },
  {
    id: 'g-add-dep',
    ruleName: '新增或升级项目依赖',
    patternType: 'command_regex',
    patternValue: '\\b(npm|pnpm|yarn|pip|cargo)\\s+(install|add|update|upgrade)\\b',
    enabled: true,
    isBuiltin: true,
  },
  {
    id: 'g-lockfile',
    ruleName: '修改锁文件',
    patternType: 'path_glob',
    patternValue: '**/{package-lock.json,pnpm-lock.yaml,yarn.lock,Cargo.lock,Gemfile.lock}',
    enabled: true,
    isBuiltin: true,
  },
  {
    id: 'g-ci-cfg',
    ruleName: '改 CI 配置',
    patternType: 'path_glob',
    patternValue: '**/{.github/workflows/**,.gitlab-ci.yml,Jenkinsfile}',
    enabled: true,
    isBuiltin: true,
  },
  {
    id: 'g-db-drop',
    ruleName: '数据库删除 / 迁移、批量删除文件',
    patternType: 'command_regex',
    patternValue: '\\b(DROP\\s+TABLE|TRUNCATE|rm\\s+-rf|prisma\\s+migrate)\\b',
    enabled: true,
    isBuiltin: true,
  },
  {
    id: 'g-env-secret',
    ruleName: '读写 .env 或密钥类文件',
    patternType: 'path_glob',
    patternValue: '**/{.env,.env.*,*.pem,*.key,*secret*}',
    enabled: true,
    isBuiltin: true,
  },
  {
    id: 'g-ambiguous',
    ruleName: '需求有歧义或存在多种明显不同方案',
    patternType: 'builtin_prompt_rule',
    patternValue: 'ASK_DECISION_WHEN_AMBIGUOUS',
    enabled: true,
    isBuiltin: true,
  },
  {
    id: 'g-network',
    ruleName: '任何联网请求（需项目显式开启沙箱联网才触发 Hook）',
    patternType: 'command_regex',
    patternValue: '\\b(curl|wget|ssh|scp|nc)\\b',
    enabled: false,
    isBuiltin: true,
  },
];

export const RETRY_INTERRUPTED_PREFIX =
  '[系统提示] 会话曾因暂停/重启被中断，请先检查当前 worktree 的 git status 与已修改文件状态，确认无损坏或重复执行后再继续完成原任务。';

/** D60: 角色在前、花名在后（如 `开发 · 阿码`）；花名空或等于角色名时仅显示角色名。 */
export function formatRoleWithAssignee(roleName: string, assignee?: string | null): string {
  const cleanRole = roleName.trim();
  const cleanAssignee = assignee?.trim() ?? '';
  if (!cleanAssignee || cleanAssignee === cleanRole) {
    return cleanRole;
  }
  return `${cleanRole} · ${cleanAssignee}`;
}
