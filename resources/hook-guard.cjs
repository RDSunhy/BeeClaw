'use strict';

const http = require('node:http');
const https = require('node:https');

const HOOK_TIMEOUT_MS = 1810 * 1000;

function writeDecision(decision, reason) {
  const payload = {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: decision,
      ...(reason ? { permissionDecisionReason: reason } : {}),
    },
  };
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function readStdinText() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    process.stdin.on('data', (chunk) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
    });
    process.stdin.on('end', () => {
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    process.stdin.on('error', reject);
  });
}

function postJson(targetUrl, token, bodyString) {
  return new Promise((resolve, reject) => {
    const parsedUrl = new URL(targetUrl);
    const transport = parsedUrl.protocol === 'https:' ? https : http;
    const req = transport.request(
      {
        hostname: parsedUrl.hostname,
        port: parsedUrl.port,
        path: `${parsedUrl.pathname}${parsedUrl.search}`,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(bodyString, 'utf8'),
          Authorization: `Bearer ${token}`,
        },
        timeout: HOOK_TIMEOUT_MS,
      },
      (res) => {
        const resChunks = [];
        res.on('data', (chunk) => {
          resChunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
        });
        res.on('end', () => {
          const text = Buffer.concat(resChunks).toString('utf8');
          resolve({ statusCode: res.statusCode ?? 0, body: text });
        });
      },
    );

    req.on('timeout', () => {
      req.destroy(new Error('Guardrail hook request timed out'));
    });
    req.on('error', reject);
    req.write(bodyString, 'utf8');
    req.end();
  });
}

async function main() {
  const guardrailUrl = (process.env.BEECLAW_GUARDRAIL_URL || '').trim();
  const guardrailToken = (process.env.BEECLAW_GUARDRAIL_TOKEN || '').trim();
  if (!guardrailUrl || !guardrailToken) {
    writeDecision('allow');
    return;
  }

  let stdinJson = {};
  try {
    const raw = (await readStdinText()).trim();
    if (raw) {
      stdinJson = JSON.parse(raw);
    }
  } catch {
    writeDecision('deny', 'ERR_HOOK_DISCONNECTED: Invalid hook stdin JSON');
    return;
  }

  const requirementId = Number(process.env.BEECLAW_REQ_ID || 0);
  const stageId = String(process.env.BEECLAW_STAGE_ID || '');
  const executionId = String(process.env.BEECLAW_EXECUTION_ID || '');

  const requestBody = JSON.stringify({
    requirementId,
    stageId,
    executionId,
    cwd: typeof stdinJson.cwd === 'string' ? stdinJson.cwd : undefined,
    tool_name: typeof stdinJson.tool_name === 'string' ? stdinJson.tool_name : 'shell',
    tool_input:
      stdinJson && typeof stdinJson.tool_input === 'object' && stdinJson.tool_input !== null
        ? stdinJson.tool_input
        : {},
  });

  const endpoint = `${guardrailUrl.replace(/\/+$/, '')}/guardrail/pre-tool-use`;

  try {
    const response = await postJson(endpoint, guardrailToken, requestBody);
    if (response.statusCode !== 200) {
      writeDecision(
        'deny',
        `ERR_HOOK_DISCONNECTED: Guardrail server returned HTTP ${response.statusCode}`,
      );
      return;
    }

    const parsed = JSON.parse(response.body);
    const permission = parsed?.hookSpecificOutput?.permissionDecision;
    if (permission !== 'allow' && permission !== 'deny') {
      writeDecision('deny', 'ERR_HOOK_DISCONNECTED: Invalid decision payload from guardrail server');
      return;
    }
    process.stdout.write(`${JSON.stringify(parsed)}\n`);
  } catch (error) {
    const reason = error && typeof error.message === 'string' ? error.message : 'Connection failed';
    writeDecision('deny', `ERR_HOOK_DISCONNECTED: ${reason}`);
  }
}

void main();
