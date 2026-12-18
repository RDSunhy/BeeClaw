import { randomBytes } from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AccessMode, GuardrailDto } from '@shared/domain';
import type { GuardrailRepository } from '@main/db/repositories/guardrail-repository';
import type { ProjectRepository } from '@main/db/repositories/project-repository';
import type { RequirementRepository } from '@main/db/repositories/requirement-repository';
import type { StageRepository } from '@main/db/repositories/stage-repository';
import { resolveRequirementWorkspaceDir } from '@main/git/worktree-manager';
import {
  MAX_HTTP_BODY_BYTES,
  PayloadTooLargeError,
  readRequestBodyWithLimit,
} from '@main/mcp/local-http-mcp-bridge';
import type {
  GuardrailDecisionResult,
  PendingGuardrailRegistry,
} from './mock-guardrail-handle';
import { resolveApprovedWritableRoots } from './sandbox-roots';
import type { TurnIntentBuffer } from '@main/orchestrator/turn-intent-buffer';

export interface GuardrailEvaluationMatch {
  hit: true;
  ruleId: string;
  ruleName: string;
  commandOrPath: string;
}

export type GuardrailEvaluationResult = { hit: false } | GuardrailEvaluationMatch;

export interface GuardrailHookCallbacks {
  onSuspendForGuardrail(event: {
    requirementId: number;
    stageId: string;
    executionId: string;
    interactionId: string;
    ruleId: string;
    ruleName: string;
    toolName: string;
    commandOrPath: string;
  }): void;
  onResumeFromGuardrail(event: {
    requirementId: number;
    stageId: string;
    executionId: string;
    interactionId: string;
    result: GuardrailDecisionResult;
  }): void;
  onTimeoutOrDisconnect(event: {
    requirementId: number;
    stageId: string;
    executionId: string;
    interactionId: string;
    reason: string;
  }): void;
}

function globToRegex(glob: string): RegExp {
  const expanded = glob.replace(/\{([^}]+)\}/g, (_m, inner: string) => {
    const parts = inner.split(',').map((s) => s.trim());
    return `(?:${parts.join('|')})`;
  });

  let regexStr = '';
  let i = 0;
  while (i < expanded.length) {
    const ch = expanded[i];
    if (ch === '*' && expanded[i + 1] === '*') {
      regexStr += '.*';
      i += 2;
      if (expanded[i] === '/') i += 1;
    } else if (ch === '*') {
      regexStr += '[^/]*';
      i += 1;
    } else if ('.+?^$[]\\'.includes(ch)) {
      regexStr += `\\${ch}`;
      i += 1;
    } else {
      regexStr += ch;
      i += 1;
    }
  }
  return new RegExp(`^${regexStr}$`, 'i');
}

function isPathInsideOrEqual(targetPath: string, baseDir: string): boolean {
  if (!baseDir || !targetPath) return false;
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(resolvedBase, targetPath);
  const relative = path.relative(resolvedBase, resolvedTarget);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function isPathOutsideWorktree(
  targetPath: string,
  worktreePath: string,
  allowedExtraRoots: readonly string[] = [],
): boolean {
  if (!worktreePath || !targetPath) return false;
  if (isPathInsideOrEqual(targetPath, worktreePath)) {
    return false;
  }
  for (const root of allowedExtraRoots) {
    if (isPathInsideOrEqual(targetPath, root)) {
      return false;
    }
  }
  return true;
}

function splitShellSegments(command: string): string[] {
  const segments: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (ch === '\\' && quote !== "'" && i + 1 < command.length) {
      current += ch + command[i + 1];
      i += 1;
      continue;
    }
    if ((ch === '"' || ch === "'") && (!quote || quote === ch)) {
      quote = quote === ch ? null : ch;
      current += ch;
      continue;
    }
    if (!quote) {
      if ((ch === '&' && command[i + 1] === '&') || (ch === '|' && command[i + 1] === '|')) {
        if (current.trim()) segments.push(current.trim());
        current = '';
        i += 1;
        continue;
      }
      if (ch === ';' || ch === '|' || ch === '\n') {
        if (current.trim()) segments.push(current.trim());
        current = '';
        continue;
      }
    }
    current += ch;
  }
  if (current.trim()) segments.push(current.trim());
  return segments;
}

function tokenizeShellSegment(segment: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (ch === '\\' && quote !== "'" && i + 1 < segment.length) {
      current += segment[i + 1];
      i += 1;
      continue;
    }
    if ((ch === '"' || ch === "'") && (!quote || quote === ch)) {
      quote = quote === ch ? null : ch;
      continue;
    }
    if (!quote && /\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current.length > 0) tokens.push(current);
  return tokens;
}

function extractOutputRedirectionTargets(segment: string): string[] {
  const targets: string[] = [];
  const redirectionPattern = /(?:^|[\s])(?:[0-9]*|&)>>?\s*(?:"([^"]+)"|'([^']+)'|([^\s;&|]+))/g;
  for (const match of segment.matchAll(redirectionPattern)) {
    const target = (match[1] ?? match[2] ?? match[3] ?? '').trim();
    if (!target || target === '/dev/null' || /^&[0-9-]+$/.test(target)) {
      continue;
    }
    targets.push(target);
  }
  return targets;
}

function expandCommandPath(target: string, cwd: string | null | undefined): string {
  if (target === '$TMPDIR' || target === '${TMPDIR}') {
    return path.resolve(os.tmpdir());
  }
  if (target.startsWith('$TMPDIR/') || target.startsWith('${TMPDIR}/')) {
    const rest = target.replace(/^\$\{?TMPDIR\}?[/\\]/, '');
    return path.join(os.tmpdir(), rest);
  }
  if (target === '~' || target.startsWith('~/') || target.startsWith('~\\')) {
    return path.join(os.homedir(), target === '~' ? '' : target.slice(2));
  }
  return path.isAbsolute(target) ? path.resolve(target) : path.resolve(cwd || process.cwd(), target);
}

function isSafeReadonlyWriteTarget(
  target: string,
  cwd: string | null | undefined,
  repoPaths: readonly string[],
  safeRoots: readonly string[],
): boolean {
  const resolvedTarget = expandCommandPath(target, cwd);
  if (repoPaths.some((repo) => repo && isPathInsideOrEqual(resolvedTarget, repo))) {
    return false;
  }
  return ['/tmp', os.tmpdir(), ...safeRoots].some((root) => isPathInsideOrEqual(resolvedTarget, root));
}

function stripOutputRedirections(segment: string): string {
  return segment.replace(/(?:^|[\s])(?:[0-9]*|&)>>?\s*(?:"[^"]+"|'[^']+'|[^\s;&|]+)/g, ' ');
}

const MUTATING_FILE_VERBS = new Set([
  'rm',
  'mv',
  'cp',
  'mkdir',
  'rmdir',
  'touch',
  'chmod',
  'chown',
  'truncate',
  'tee',
  'sed',
  'perl',
]);

function isReadonlyMutatingCommandAgainstRepo(
  command: string,
  repoPaths: readonly string[],
  scratchDir?: string | null,
  cwd?: string | null,
  allowedExtraRoots: readonly string[] = [],
): boolean {
  if (!command.trim()) {
    return false;
  }

  const safeRoots = [
    ...(scratchDir ? [scratchDir] : []),
    ...allowedExtraRoots,
  ];
  let currentCwd = cwd ?? scratchDir ?? os.tmpdir();
  const segments = splitShellSegments(command);

  for (const segment of segments) {
    const redirTargets = extractOutputRedirectionTargets(segment);
    for (const target of redirTargets) {
      if (!isSafeReadonlyWriteTarget(target, currentCwd, repoPaths, safeRoots)) {
        return true;
      }
    }

    const tokens = tokenizeShellSegment(stripOutputRedirections(segment));
    while (tokens.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[0])) {
      tokens.shift();
    }
    if (tokens.length === 0) continue;

    const verb = path.basename(tokens[0]).toLowerCase();
    const args = tokens.slice(1);

    if (verb === 'cd') {
      const cdTarget = args.find((a) => a !== '--');
      currentCwd = cdTarget ? expandCommandPath(cdTarget, currentCwd) : os.homedir();
      continue;
    }

    if (verb === 'git') {
      // Skip options like -C <dir> to inspect git subcommand.
      let subcmd = '';
      for (let i = 0; i < args.length; i += 1) {
        const arg = args[i];
        if (arg === '-C' || arg === '-c' || arg === '--git-dir' || arg === '--work-tree') {
          i += 1;
          continue;
        }
        if (arg.startsWith('-')) continue;
        subcmd = arg.toLowerCase();
        break;
      }
      if (
        ['commit', 'push', 'merge', 'rebase', 'pull', 'reset', 'checkout', 'switch', 'clean', 'add', 'rm', 'apply'].includes(
          subcmd,
        )
      ) {
        return true;
      }
      continue;
    }

    if (!MUTATING_FILE_VERBS.has(verb)) {
      continue;
    }

    const hasInlineEditFlag =
      verb === 'sed' || verb === 'perl'
        ? args.some((a) => a === '-i' || a.startsWith('-i') || a === '--in-place')
        : true;
    if (!hasInlineEditFlag) {
      continue;
    }

    const positionalArgs: string[] = [];
    let afterDashDash = false;
    let skipNextScriptArg = false;
    let hasExplicitScriptFlag = false;
    for (const arg of args) {
      if (skipNextScriptArg) {
        skipNextScriptArg = false;
        continue;
      }
      if (!afterDashDash && arg === '--') {
        afterDashDash = true;
        continue;
      }
      if (!afterDashDash && (verb === 'sed' || verb === 'perl') && (arg === '-e' || arg === '-f')) {
        hasExplicitScriptFlag = true;
        skipNextScriptArg = true;
        continue;
      }
      if (!afterDashDash && arg.startsWith('-') && arg !== '-') {
        continue;
      }
      positionalArgs.push(arg);
    }

    let writeTargets: string[] = positionalArgs;
    if (verb === 'cp') {
      writeTargets = positionalArgs.length >= 2 ? [positionalArgs[positionalArgs.length - 1]] : [];
    } else if ((verb === 'sed' || verb === 'perl') && !hasExplicitScriptFlag) {
      writeTargets = positionalArgs.slice(1);
    }

    for (const target of writeTargets) {
      if (!isSafeReadonlyWriteTarget(target, currentCwd, repoPaths, safeRoots)) {
        return true;
      }
    }
  }

  return false;
}

export function evaluateGuardrailRules(params: {
  rules: GuardrailDto[];
  roleAccessMode: AccessMode;
  allowWorkerNetwork: boolean;
  worktreePath: string | null;
  repoRootPath?: string | null;
  allowedExtraRoots?: readonly string[];
  scratchDir?: string | null;
  cwd?: string | null;
  toolName: string;
  command?: string;
  filePath?: string;
}): GuardrailEvaluationResult {
  const command = params.command ?? '';
  const targetPath = params.filePath ?? '';
  const normalizedTarget = targetPath.replace(/\\/g, '/');

  if (params.roleAccessMode === 'read-only') {
    const repoPaths = [params.worktreePath, params.repoRootPath].filter(
      (p): p is string => Boolean(p),
    );
    if (['write_file', 'edit_file', 'apply_patch', 'delete_file'].includes(params.toolName)) {
      if (!targetPath || repoPaths.some((rp) => isPathInsideOrEqual(targetPath, rp))) {
        return {
          hit: true,
          ruleId: 'readonly-role-write',
          ruleName: '只读角色禁止修改仓库文件',
          commandOrPath: targetPath || params.toolName,
        };
      }
    }
    if (
      command &&
      isReadonlyMutatingCommandAgainstRepo(
        command,
        repoPaths,
        params.scratchDir,
        params.cwd,
        params.allowedExtraRoots,
      )
    ) {
      return {
        hit: true,
        ruleId: 'readonly-role-write',
        ruleName: '只读角色禁止修改仓库文件',
        commandOrPath: command,
      };
    }
  }

  for (const rule of params.rules) {
    if (rule.patternType === 'builtin_outside_wt' && targetPath && params.worktreePath) {
      if (isPathOutsideWorktree(targetPath, params.worktreePath, params.allowedExtraRoots)) {
        return {
          hit: true,
          ruleId: rule.id,
          ruleName: rule.ruleName,
          commandOrPath: targetPath,
        };
      }
    }

    if (rule.patternType === 'command_regex' && command) {
      if (rule.id === 'g-network' && !params.allowWorkerNetwork) {
        continue;
      }
      try {
        const regex = new RegExp(rule.patternValue, 'i');
        if (regex.test(command)) {
          return {
            hit: true,
            ruleId: rule.id,
            ruleName: rule.ruleName,
            commandOrPath: command,
          };
        }
      } catch {
        // Ignore malformed user regex rather than crashing hook evaluation.
      }
    }

    if (rule.patternType === 'path_glob' && (normalizedTarget || command)) {
      const regex = globToRegex(rule.patternValue);
      if (normalizedTarget && regex.test(normalizedTarget)) {
        return {
          hit: true,
          ruleId: rule.id,
          ruleName: rule.ruleName,
          commandOrPath: targetPath,
        };
      }
      if (command) {
        const tokens = command.split(/\s+/);
        for (const token of tokens) {
          if (regex.test(token.replace(/\\/g, '/'))) {
            return {
              hit: true,
              ruleId: rule.id,
              ruleName: rule.ruleName,
              commandOrPath: command,
            };
          }
        }
      }
    }
  }

  return { hit: false };
}

export class GuardrailHookServer {
  readonly authToken: string;
  private server: http.Server | null = null;
  private port = 0;
  private turnIntentBuffer: TurnIntentBuffer | null = null;
  private scratchRootResolver: ((reqId: number, stageId: string) => string | null) | null = null;
  private userDataDir: string | null = null;

  constructor(
    private readonly projectRepo: ProjectRepository,
    private readonly reqRepo: RequirementRepository,
    private readonly stageRepo: StageRepository,
    private readonly guardrailRepo: GuardrailRepository,
    readonly registry: PendingGuardrailRegistry,
    private callbacks?: GuardrailHookCallbacks,
  ) {
    this.authToken = randomBytes(32).toString('hex');
  }

  setTurnIntentBuffer(buffer: TurnIntentBuffer): void {
    this.turnIntentBuffer = buffer;
  }

  setScratchRootResolver(resolver: (reqId: number, stageId: string) => string | null): void {
    this.scratchRootResolver = resolver;
  }

  setUserDataDir(userDataDir: string): void {
    this.userDataDir = userDataDir;
  }

  setCallbacks(callbacks: GuardrailHookCallbacks): void {
    this.callbacks = callbacks;
  }

  async start(): Promise<string> {
    if (this.server) {
      return `http://127.0.0.1:${this.port}`;
    }

    this.server = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(0, '127.0.0.1', () => {
        const addr = this.server!.address();
        if (addr && typeof addr === 'object') {
          this.port = addr.port;
        }
        resolve();
      });
    });

    return `http://127.0.0.1:${this.port}`;
  }

  async stop(): Promise<void> {
    this.registry.cancelAll('Guardrail Hook 服务已关闭');
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    this.port = 0;
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
    });
  }

  getUrl(): string | null {
    return this.port > 0 ? `http://127.0.0.1:${this.port}` : null;
  }

  async evaluateAndMaybeSuspend(input: {
    requirementId: number;
    stageId: string;
    executionId: string;
    toolName: string;
    command?: string;
    filePath?: string;
    cwd?: string | null;
    timeoutMs?: number;
    onSuspended?: (interactionId: string) => void;
  }): Promise<GuardrailDecisionResult> {
    if (this.turnIntentBuffer?.hasTerminalIntent(input.executionId)) {
      return {
        decision: 'deny',
        reason: '本轮已调用阶段收敛工具（report_stage / ask_decision / request_write_access），请立即结束回复，禁止继续调用其他工具。',
      };
    }

    const req = this.reqRepo.getByIdUnsafe(input.requirementId);
    const stage = this.stageRepo.getById(input.stageId);
    if (!req || !stage || req.activeExecutionId !== input.executionId) {
      return { decision: 'deny', reason: 'Execution context is no longer active' };
    }

    const project = this.projectRepo.getById(req.projectId);
    if (!project) {
      return { decision: 'deny', reason: 'Project not found' };
    }

    const scratchDir = this.scratchRootResolver?.(req.id, stage.id) ?? null;
    const writeWorkspaceDir =
      stage.roleSnapshot.accessMode === 'write'
        ? resolveRequirementWorkspaceDir(project, req)
        : req.worktreePath;
    const approvedRoots = resolveApprovedWritableRoots({
      accessMode: stage.roleSnapshot.accessMode,
      projectRoots: project.writableRoots,
      stageGrantedRoots: stage.grantedWritableRoots,
      scratchRootDir: scratchDir ?? os.tmpdir(),
      worktreePath: writeWorkspaceDir,
      repoRootPath: project.rootPath,
      userDataDir: this.userDataDir,
    });
    const allowedExtraRoots = Array.from(
      new Set([
        ...approvedRoots,
        ...(writeWorkspaceDir ? [path.join(writeWorkspaceDir, '.beeclaw-inputs')] : []),
      ]),
    );

    const rules = this.guardrailRepo.listEffectiveForProject(
      project.id,
      project.guardrailOverride,
    );
    const match = evaluateGuardrailRules({
      rules,
      roleAccessMode: stage.roleSnapshot.accessMode,
      allowWorkerNetwork: project.allowWorkerNetwork,
      worktreePath: writeWorkspaceDir,
      repoRootPath: project.rootPath,
      allowedExtraRoots,
      scratchDir,
      toolName: input.toolName,
      command: input.command,
      filePath: input.filePath,
      cwd: input.cwd,
    });

    if (!match.hit) {
      return { decision: 'allow' };
    }

    if (match.ruleId === 'readonly-role-write') {
      return {
        decision: 'deny',
        reason: '只读角色严禁修改代码仓库文件；临时文件请写入当前工作目录或 $TMPDIR。',
      };
    }

    const { interactionId, promise } = this.registry.register({
      requirementId: req.id,
      stageId: stage.id,
      executionId: input.executionId,
      ruleId: match.ruleId,
      ruleName: match.ruleName,
      toolName: input.toolName,
      commandOrPath: match.commandOrPath,
      timeoutMs: input.timeoutMs,
      onTimeout: (entry) => {
        this.callbacks?.onTimeoutOrDisconnect({
          requirementId: entry.requirementId,
          stageId: entry.stageId,
          executionId: entry.executionId,
          interactionId: entry.interactionId,
          reason: 'Hook 审批等待超过 30 分钟已自动超时拒绝并中止执行',
        });
      },
    });

    this.callbacks?.onSuspendForGuardrail({
      requirementId: req.id,
      stageId: stage.id,
      executionId: input.executionId,
      interactionId,
      ruleId: match.ruleId,
      ruleName: match.ruleName,
      toolName: input.toolName,
      commandOrPath: match.commandOrPath,
    });
    input.onSuspended?.(interactionId);

    const result = await promise;
    if (!result.timedOut && !result.disconnected && !result.cancelled) {
      this.callbacks?.onResumeFromGuardrail({
        requirementId: req.id,
        stageId: stage.id,
        executionId: input.executionId,
        interactionId,
        result,
      });
    } else if (result.disconnected) {
      this.callbacks?.onTimeoutOrDisconnect({
        requirementId: req.id,
        stageId: stage.id,
        executionId: input.executionId,
        interactionId,
        reason: 'Guardrail Hook 通信连接断开（ERR_HOOK_DISCONNECTED）',
      });
    }
    return result;
  }

  private async handleHttpRequest(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    if (req.method !== 'POST' || req.url !== '/guardrail/pre-tool-use') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found' }));
      return;
    }

    const auth = req.headers.authorization ?? '';
    if (auth !== `Bearer ${this.authToken}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }

    let bodyText = '';
    try {
      bodyText = await readRequestBodyWithLimit(req, MAX_HTTP_BODY_BYTES);
    } catch (error) {
      if (error instanceof PayloadTooLargeError) {
        res.writeHead(413, {
          'Content-Type': 'application/json',
          Connection: 'close',
        });
        res.end(JSON.stringify({ error: 'Payload too large' }));
        return;
      }
      throw error;
    }

    let payload: {
      requirementId?: number;
      stageId?: string;
      executionId?: string;
      tool_name?: string;
      tool_input?: { command?: string; cmd?: string; file_path?: string; path?: string };
      cwd?: string;
    };
    try {
      payload = JSON.parse(bodyText) as typeof payload;
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Invalid JSON' }));
      return;
    }

    const requirementId = Number(payload.requirementId ?? 0);
    const stageId = String(payload.stageId ?? '');
    const executionId = String(payload.executionId ?? '');
    const toolName = String(payload.tool_name ?? 'shell');
    const command = payload.tool_input?.command ?? payload.tool_input?.cmd;
    const filePath = payload.tool_input?.file_path ?? payload.tool_input?.path;
    const cwd = payload.cwd ?? null;

    let activeInteractionId: string | null = null;
    const onPrematureClose = () => {
      if (!res.writableEnded && activeInteractionId) {
        this.registry.simulateDisconnect(activeInteractionId);
      }
    };
    res.once('close', onPrematureClose);

    let result: GuardrailDecisionResult;
    try {
      result = await this.evaluateAndMaybeSuspend({
        requirementId,
        stageId,
        executionId,
        toolName,
        command,
        filePath,
        cwd,
        onSuspended: (interactionId) => {
          activeInteractionId = interactionId;
        },
      });
    } finally {
      res.off('close', onPrematureClose);
    }

    if (res.writableEnded || res.destroyed) {
      return;
    }

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          permissionDecision: result.decision,
          ...(result.reason ? { permissionDecisionReason: result.reason } : {}),
        },
      }),
    );
  }
}
