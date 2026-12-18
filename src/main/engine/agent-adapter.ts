import type {
  AccessMode,
  EngineModelCatalogDto,
  EngineType,
  ReasoningEffort,
  TokenUsageSnapshot,
} from '@shared/domain';

export interface EngineAvailability {
  available: boolean;
  loggedIn: boolean;
  version: string | null;
  executablePath: string | null;
  errorCode: string | null;
  message: string;
}

export type AgentMode = 'router' | 'worker';

export interface AgentLaunchConfig {
  mode: AgentMode;
  workingDirectory: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  accessMode: AccessMode;
  networkAccessEnabled: boolean;
  /** Runs stateless turn without persisting Codex rollout history. */
  ephemeral?: boolean;
  writableRoots?: string[];
  scratchTempDir?: string;
  disabledMcpServers?: string[];
  repoReadOnlyTarget?: string;
  mcpServerUrl?: string;
  guardrailSocketUrl?: string;
  envTags?: Record<string, string>;
  /** Internal context metadata passed cleanly to adapters/MCP. */
  meta?: {
    projectId?: string;
    sessionId?: string;
    requirementId?: number;
    stageId?: string;
    executionId?: string;
    roleId?: string;
    roleName?: string;
    flowMode?: 'auto' | 'review';
    allowWorkerNetwork?: boolean;
  };
}

export interface AgentTurnInput {
  text: string;
  images?: string[];
  resumeThreadId?: string;
}

export type AgentEvent =
  | { type: 'thread.started'; threadId: string }
  | { type: 'thinking.delta'; text: string }
  | { type: 'message.completed'; text: string }
  | { type: 'command.started'; itemId: string; command: string }
  | { type: 'command.completed'; itemId: string; command: string; exitCode: number; output: string }
  | { type: 'file.changed'; changes: Array<{ path: string; kind: 'add' | 'update' | 'delete' }> }
  | {
      type: 'mcp.called';
      server: string;
      tool: string;
      status: 'in_progress' | 'completed' | 'failed';
      error?: string;
    }
  | { type: 'usage.reported'; usage: TokenUsageSnapshot }
  | { type: 'turn.failed'; message: string };

export interface AgentTurnHandle {
  abort(reason: 'pause' | 'stop' | 'timeout' | 'user_interrupt'): Promise<void>;
  completion: Promise<{
    threadId: string | null;
    finalResponse: string;
    usage: TokenUsageSnapshot | null;
    aborted?: boolean;
    errorMessage?: string;
    suspendedForDecision?: boolean;
  }>;
}

export interface AgentAdapter {
  readonly id: EngineType;
  detectAvailability(): Promise<EngineAvailability>;
  listModels(): Promise<EngineModelCatalogDto>;
  runTurn(
    config: AgentLaunchConfig,
    input: AgentTurnInput,
    onEvent: (ev: AgentEvent) => void,
  ): AgentTurnHandle;
}
