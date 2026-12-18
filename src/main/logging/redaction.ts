const SENSITIVE_KEY_PATTERN =
  /(password|secret|apikey|api_key|authorization|bearer|credential|private_key)/i;
const SAFE_DIAGNOSTIC_ENV_KEYS = new Set([
  'BEECLAW_EXECUTION_ID',
  'BEECLAW_GUARDRAIL_URL',
  'BEECLAW_MCP_URL',
  'BEECLAW_REQUIREMENT_ID',
  'BEECLAW_STAGE_ID',
  'BEECLAW_USER_DATA_DIR',
  'CODEX_HOME',
  'COMSPEC',
  'HOME',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'LANG',
  'NO_PROXY',
  'NODE_ENV',
  'PATH',
  'PATHEXT',
  'PWD',
  'SHELL',
  'SYSTEMROOT',
  'TEMP',
  'TERM',
  'TMP',
  'TMPDIR',
  'USER',
  'USERPROFILE',
  'http_proxy',
  'https_proxy',
  'no_proxy',
]);

/** Redacts API keys, Bearer tokens, sensitive env vars, and quoted secret JSON properties from text. */
export function redactText(input: string): string {
  return input
    .replace(/(^|[^A-Za-z0-9])sk-[A-Za-z0-9_-]{8,}/g, '$1sk-[REDACTED]')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
    .replace(
      /(OPENAI_API_KEY|CODEX_API_KEY|BEECLAW_MCP_TOKEN|BEECLAW_GUARDRAIL_TOKEN|API_KEY|ACCESS_TOKEN|SECRET_KEY|PASSWORD)=[^\s"'&\\]+/gi,
      '$1=[REDACTED]',
    )
    .replace(
      /"([^"]*(?:password|secret|api[_-]?key|authorization|access[_-]?token|refresh[_-]?token|bearer|token)[^"]*)"\s*:\s*"[^"]*"/gi,
      '"$1":"[REDACTED]"',
    );
}

/** Deep-redacts arbitrary structured values before serializing log payloads. */
export function redactValue(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === 'string') {
    return redactText(value);
  }
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (seen.has(value)) {
    return '[Circular]';
  }
  seen.add(value);

  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactText(value.message),
      ...(value.stack ? { stack: redactText(value.stack) } : {}),
    };
  }

  if (Array.isArray(value)) {
    return value.map((item) => redactValue(item, seen));
  }

  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
    const isSensitiveStringToken =
      /token/i.test(key) && typeof val === 'string' && !/tokens$/i.test(key);
    if (SENSITIVE_KEY_PATTERN.test(key) || isSensitiveStringToken) {
      out[key] = '[REDACTED]';
      continue;
    }
    out[key] = redactValue(val, seen);
  }
  return out;
}

/**
 * Returns only sorted allowlisted environment key names (never values),
 * stripping any credential/secret/token keys.
 */
export function summarizeAllowedEnvKeys(env: NodeJS.ProcessEnv = process.env): string[] {
  return Object.keys(env)
    .filter(
      (key) =>
        env[key] !== undefined &&
        SAFE_DIAGNOSTIC_ENV_KEYS.has(key) &&
        !/KEY|SECRET|TOKEN|PASS|AUTH/i.test(key),
    )
    .sort();
}
