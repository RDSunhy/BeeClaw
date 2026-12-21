import { randomBytes } from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import {
  MCP_TOOL_ANNOTATIONS,
  MCP_TOOL_NAMES,
  type McpToolAnnotation,
  type McpToolName,
} from '@shared/mcp';
import { BeeclawError } from '@shared/result';
import type { RouterToolsService } from './router-tools';
import type { WorkerToolsService } from './worker-tools';

export const MAX_HTTP_BODY_BYTES = 2 * 1024 * 1024;

export class PayloadTooLargeError extends Error {
  constructor(maxBytes: number) {
    super(`Request body exceeded limit of ${maxBytes} bytes`);
    this.name = 'PayloadTooLargeError';
  }
}

export async function readRequestBodyWithLimit(
  req: IncomingMessage,
  maxBytes = MAX_HTTP_BODY_BYTES,
): Promise<string> {
  const contentLengthHeader = req.headers['content-length'];
  const contentLength = contentLengthHeader ? Number(contentLengthHeader) : NaN;
  let exceeded = Number.isFinite(contentLength) && contentLength > maxBytes;

  const chunks: Buffer[] = [];
  let totalBytes = 0;
  const maxDrainBytes = maxBytes * 4;

  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    totalBytes += buf.byteLength;
    if (!exceeded) {
      if (totalBytes > maxBytes) {
        exceeded = true;
        chunks.length = 0;
      } else {
        chunks.push(buf);
      }
    }
    if (exceeded && totalBytes > maxDrainBytes) {
      req.destroy();
      throw new PayloadTooLargeError(maxBytes);
    }
  }

  if (exceeded) {
    throw new PayloadTooLargeError(maxBytes);
  }

  return Buffer.concat(chunks).toString('utf8');
}

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

const ROUTER_TOOL_DEFINITIONS: Array<{
  name: McpToolName;
  description: string;
  inputSchema: Record<string, unknown>;
}> = [
  {
    name: MCP_TOOL_NAMES.QUERY_SESSION_TASKS,
    description:
      'Query requirements in the current session BEFORE dispatching. Never call in a loop after create_requirement/send_to_requirement/ask_user_confirm to wait for workers.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: MCP_TOOL_NAMES.CREATE_REQUIREMENT,
    description:
      'Create an isolated requirement and enqueue it asynchronously for background execution. Reply concisely to the user and end your turn immediately afterwards.',
    inputSchema: {
      type: 'object',
      required: ['requestId', 'title', 'targetRoleId', 'prompt'],
      properties: {
        requestId: { type: 'string' },
        title: { type: 'string' },
        targetRoleId: { type: 'string' },
        prompt: { type: 'string' },
        summary: { type: 'string' },
        attachments: { type: 'array', items: { type: 'string' } },
        templateId: {
          type: 'string',
          enum: ['solo_dev', 'quick_dev', 'standard_dev', 'ui_dev', 'analysis_only', 'custom'],
        },
        roleIds: { type: 'array', items: { type: 'string' } },
        acceptanceCriteria: { type: 'array', items: { type: 'string' } },
        deliveryLevel: { type: 'string', enum: ['auto', 'brief', 'full'] },
      },
    },
  },
  {
    name: MCP_TOOL_NAMES.SEND_TO_REQUIREMENT,
    description:
      'Follow up, hand off to next role (only after current stage finishes), block, or deliver final review. Reply and end your turn after dispatching.',
    inputSchema: {
      type: 'object',
      required: ['requestId', 'requirementId', 'action', 'message'],
      properties: {
        requestId: { type: 'string' },
        requirementId: { type: 'number' },
        action: { type: 'string', enum: ['followup', 'handoff', 'deliver_final', 'block'] },
        targetRoleId: { type: 'string' },
        message: { type: 'string' },
      },
    },
  },
  {
    name: MCP_TOOL_NAMES.ASK_USER_CONFIRM,
    description:
      'Emit structured CARD-02 confirmation plan card (1-5 requirements with pipeline templates), then briefly ask the user to confirm and end your turn immediately.',
    inputSchema: {
      type: 'object',
      required: ['requestId', 'summary', 'plannedRequirements'],
      properties: {
        requestId: { type: 'string' },
        confirmType: { type: 'string', enum: ['intent', 'role_gap', 'scope_split'] },
        summary: { type: 'string' },
        rationale: { type: 'string' },
        plannedRequirements: {
          type: 'array',
          items: {
            type: 'object',
            required: ['title', 'initialBrief'],
            properties: {
              title: { type: 'string' },
              templateId: {
                type: 'string',
                enum: ['solo_dev', 'quick_dev', 'standard_dev', 'ui_dev', 'analysis_only', 'custom'],
              },
              roleIds: { type: 'array', items: { type: 'string' } },
              initialBrief: { type: 'string' },
              acceptanceCriteria: { type: 'array', items: { type: 'string' } },
              targetRequirementId: { type: 'number' },
              deliveryLevel: { type: 'string', enum: ['auto', 'brief', 'full'] },
            },
          },
        },
      },
    },
  },
  {
    name: MCP_TOOL_NAMES.SUGGEST_MEMORY,
    description: 'Suggest persisting a project decision memory via CARD-03.',
    inputSchema: {
      type: 'object',
      required: ['requestId', 'memoryType', 'ruleText'],
      properties: {
        requestId: { type: 'string' },
        memoryType: { type: 'string', enum: ['must_do', 'must_not'] },
        ruleText: { type: 'string' },
      },
    },
  },
];

const WORKER_TOOL_DEFINITIONS: Array<{
  name: McpToolName;
  description: string;
  annotations?: McpToolAnnotation;
  inputSchema: Record<string, unknown>;
}> = [
  {
    name: MCP_TOOL_NAMES.ASK_DECISION,
    description: 'Suspend current turn and emit CARD-05 decision card for user choice.',
    inputSchema: {
      type: 'object',
      required: ['requestId', 'turnId', 'question', 'options'],
      properties: {
        requestId: { type: 'string' },
        turnId: { type: 'string' },
        question: { type: 'string' },
        context: { type: 'string' },
        options: {
          type: 'array',
          items: {
            type: 'object',
            required: ['label'],
            properties: {
              label: { type: 'string' },
              description: { type: 'string' },
              recommended: { type: 'boolean' },
            },
          },
        },
      },
    },
  },
  {
    name: MCP_TOOL_NAMES.REPORT_STAGE,
    description: 'Submit structured stage report (including review verdict & findings when applicable) and end your turn immediately.',
    annotations: MCP_TOOL_ANNOTATIONS.report_stage,
    inputSchema: {
      type: 'object',
      required: ['turnId', 'summary'],
      properties: {
        turnId: { type: 'string' },
        summary: { type: 'string' },
        outcome: {
          type: 'string',
          enum: ['completed', 'no_changes_needed', 'blocked', 'scope_exceeded'],
        },
        verdict: {
          type: 'string',
          enum: ['pass', 'changes_requested', 'design_revision_needed'],
        },
        findings: {
          type: 'array',
          items: {
            type: 'object',
            required: ['severity', 'message'],
            properties: {
              severity: { type: 'string', enum: ['critical', 'major', 'minor'] },
              file: { type: 'string' },
              line: { type: 'number' },
              message: { type: 'string' },
              suggestion: { type: 'string' },
            },
          },
        },
        filesTouched: { type: 'array', items: { type: 'string' } },
        testsPassed: { type: 'boolean' },
        testCommand: { type: 'string' },
        testSuggestion: { type: 'string' },
        blocked: { type: 'boolean' },
        notes: { type: 'string' },
        documentTitle: { type: 'string' },
      },
    },
  },
  {
    name: MCP_TOOL_NAMES.REQUEST_WRITE_ACCESS,
    description: 'Request developer approval to add external tool/cache directories into sandbox writable_roots (read-only roles may not request repo paths).',
    annotations: MCP_TOOL_ANNOTATIONS.request_write_access,
    inputSchema: {
      type: 'object',
      required: ['requestId', 'turnId', 'paths', 'reason'],
      properties: {
        requestId: { type: 'string' },
        turnId: { type: 'string' },
        paths: { type: 'array', items: { type: 'string' } },
        reason: { type: 'string' },
        scope: { type: 'string', enum: ['stage', 'project'] },
      },
    },
  },
  {
    name: MCP_TOOL_NAMES.CHECKPOINT_DIAGNOSIS,
    description: 'Save root-cause diagnosis & fix plan so BeeClaw opens a fresh clean Codex thread to apply the fix.',
    annotations: MCP_TOOL_ANNOTATIONS.checkpoint_diagnosis,
    inputSchema: {
      type: 'object',
      required: ['requestId', 'turnId', 'rootCause', 'fixPlan'],
      properties: {
        requestId: { type: 'string' },
        turnId: { type: 'string' },
        rootCause: { type: 'string' },
        targetFiles: { type: 'array', items: { type: 'string' } },
        fixPlan: { type: 'string' },
      },
    },
  },
  {
    name: MCP_TOOL_NAMES.READ_STAGE_DOCUMENT,
    description:
      'Read-only tool to list or fetch full upstream deliverable documents produced by prior stages of the current requirement.',
    annotations: MCP_TOOL_ANNOTATIONS.read_stage_document,
    inputSchema: {
      type: 'object',
      properties: {
        stageId: { type: 'string' },
        offset: { type: 'number' },
        limit: { type: 'number' },
      },
    },
  },
];

export class LocalHttpMcpBridge {
  readonly authToken: string;
  private server: http.Server | null = null;
  private port = 0;

  constructor(
    readonly routerTools: RouterToolsService,
    readonly workerTools: WorkerToolsService,
  ) {
    this.authToken = randomBytes(32).toString('hex');
  }

  async start(): Promise<number> {
    if (this.server && this.port > 0) return this.port;

    this.server = http.createServer((req, res) => {
      void this.handleRequest(req, res);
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

    return this.port;
  }

  async stop(): Promise<void> {
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    this.port = 0;
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
    });
  }

  getRouterEndpoint(sessionId: string): string {
    return `http://127.0.0.1:${this.port}/mcp/router/${encodeURIComponent(sessionId)}`;
  }

  getWorkerEndpoint(stageId: string): string {
    return `http://127.0.0.1:${this.port}/mcp/worker/${encodeURIComponent(stageId)}`;
  }

  private writeJsonRpc(
    res: ServerResponse,
    statusCode: number,
    payload: Record<string, unknown>,
    extraHeaders?: Record<string, string>,
  ): void {
    res.writeHead(statusCode, {
      'Content-Type': 'application/json',
      ...extraHeaders,
    });
    res.end(JSON.stringify(payload));
  }

  private async handleRequest(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const auth = req.headers.authorization ?? '';
    if (auth !== `Bearer ${this.authToken}`) {
      this.writeJsonRpc(res, 401, { error: 'Unauthorized' });
      return;
    }

    const urlPath = (req.url ?? '').split('?')[0];
    const routerMatch = /^\/mcp\/router\/([^/]+)$/.exec(urlPath);
    const workerMatch = /^\/mcp\/worker\/([^/]+)$/.exec(urlPath);

    if (!routerMatch && !workerMatch) {
      this.writeJsonRpc(res, 404, { error: 'Unknown MCP endpoint' });
      return;
    }

    if (req.method === 'DELETE') {
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method !== 'POST') {
      this.writeJsonRpc(res, 405, { error: 'Method Not Allowed' });
      return;
    }

    let rawBody = '';
    try {
      rawBody = await readRequestBodyWithLimit(req, MAX_HTTP_BODY_BYTES);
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

    let rpc: JsonRpcRequest;
    try {
      rpc = JSON.parse(rawBody) as JsonRpcRequest;
    } catch {
      this.writeJsonRpc(res, 400, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      });
      return;
    }

    const scopeType = routerMatch ? 'router' : 'worker';
    const scopeId = decodeURIComponent((routerMatch ?? workerMatch)![1]);

    if (
      rpc.id === undefined &&
      typeof rpc.method === 'string' &&
      rpc.method.startsWith('notifications/')
    ) {
      res.writeHead(202);
      res.end();
      return;
    }

    if (rpc.method === 'ping') {
      this.writeJsonRpc(res, 200, {
        jsonrpc: '2.0',
        id: rpc.id ?? null,
        result: {},
      });
      return;
    }

    if (rpc.method === 'initialize') {
      const mcpSessionHeader = req.headers['mcp-session-id'];
      const sessionHeader =
        typeof mcpSessionHeader === 'string' && mcpSessionHeader.trim()
          ? mcpSessionHeader.trim()
          : `${scopeType}-${scopeId}`;
      this.writeJsonRpc(
        res,
        200,
        {
          jsonrpc: '2.0',
          id: rpc.id ?? null,
          result: {
            protocolVersion: '2024-11-05',
            serverInfo: { name: `beeclaw-${scopeType}`, version: '0.1.0' },
            capabilities: { tools: {} },
          },
        },
        { 'Mcp-Session-Id': sessionHeader },
      );
      return;
    }

    if (rpc.method === 'tools/list') {
      const defs =
        scopeType === 'router' ? ROUTER_TOOL_DEFINITIONS : WORKER_TOOL_DEFINITIONS;
      this.writeJsonRpc(res, 200, {
        jsonrpc: '2.0',
        id: rpc.id ?? null,
        result: {
          tools: defs.map((d) => ({
            ...d,
            annotations: MCP_TOOL_ANNOTATIONS[d.name],
          })),
        },
      });
      return;
    }

    if (rpc.method === 'resources/list') {
      this.writeJsonRpc(res, 200, {
        jsonrpc: '2.0',
        id: rpc.id ?? null,
        result: { resources: [] },
      });
      return;
    }

    if (rpc.method === 'resources/templates/list') {
      this.writeJsonRpc(res, 200, {
        jsonrpc: '2.0',
        id: rpc.id ?? null,
        result: { resourceTemplates: [] },
      });
      return;
    }

    if (rpc.method === 'prompts/list') {
      this.writeJsonRpc(res, 200, {
        jsonrpc: '2.0',
        id: rpc.id ?? null,
        result: { prompts: [] },
      });
      return;
    }

    if (rpc.method === 'tools/call') {
      const toolName = String(rpc.params?.name ?? '') as McpToolName;
      const args = rpc.params?.arguments ?? {};
      try {
        const resultData = this.invokeScopedTool(scopeType, scopeId, toolName, args);
        this.writeJsonRpc(res, 200, {
          jsonrpc: '2.0',
          id: rpc.id ?? null,
          result: {
            content: [{ type: 'text', text: JSON.stringify(resultData) }],
            structuredContent: resultData,
            isError: false,
          },
        });
      } catch (error) {
        const errorCode =
          error instanceof BeeclawError ? error.code : 'ERR_VALIDATION_FAILED';
        const message = error instanceof Error ? error.message : String(error);
        this.writeJsonRpc(res, 200, {
          jsonrpc: '2.0',
          id: rpc.id ?? null,
          result: {
            content: [
              {
                type: 'text',
                text: JSON.stringify({ errorCode, message }),
              },
            ],
            structuredContent: { errorCode, message },
            isError: true,
          },
        });
      }
      return;
    }

    this.writeJsonRpc(res, 200, {
      jsonrpc: '2.0',
      id: rpc.id ?? null,
      error: { code: -32601, message: `Method not found: ${rpc.method}` },
    });
  }

  invokeScopedTool(
    scopeType: 'router' | 'worker',
    scopeId: string,
    toolName: McpToolName,
    args: unknown,
  ): unknown {
    if (scopeType === 'router') {
      switch (toolName) {
        case MCP_TOOL_NAMES.QUERY_SESSION_TASKS:
          return this.routerTools.querySessionTasks(scopeId, args);
        case MCP_TOOL_NAMES.CREATE_REQUIREMENT:
          return this.routerTools.createRequirement(scopeId, args);
        case MCP_TOOL_NAMES.SEND_TO_REQUIREMENT:
          return this.routerTools.sendToRequirement(scopeId, args);
        case MCP_TOOL_NAMES.ASK_USER_CONFIRM:
          return this.routerTools.askUserConfirm(scopeId, args);
        case MCP_TOOL_NAMES.SUGGEST_MEMORY:
          return this.routerTools.suggestMemory(scopeId, args);
        default:
          throw new BeeclawError(
            'ERR_CROSS_SESSION_FORBIDDEN',
            `Tool ${toolName} is not allowed on router endpoint`,
          );
      }
    }

    switch (toolName) {
      case MCP_TOOL_NAMES.ASK_DECISION:
        return this.workerTools.askDecision(scopeId, args);
      case MCP_TOOL_NAMES.REPORT_STAGE:
        return this.workerTools.reportStage(scopeId, args);
      case MCP_TOOL_NAMES.READ_STAGE_DOCUMENT:
        return this.workerTools.readStageDocument(scopeId, args);
      case MCP_TOOL_NAMES.REQUEST_WRITE_ACCESS:
        return this.workerTools.requestWriteAccess(scopeId, args);
      case MCP_TOOL_NAMES.CHECKPOINT_DIAGNOSIS:
        return this.workerTools.checkpointDiagnosis(scopeId, args);
      default:
        throw new BeeclawError(
          'ERR_CROSS_SESSION_FORBIDDEN',
          `Tool ${toolName} is not allowed on worker endpoint`,
        );
    }
  }
}
