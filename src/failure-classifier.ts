import type { ProviderFailure } from '@archon/provider-contract';

export interface JsonRpcErrorLike {
  code?: number;
  message?: string;
  data?: unknown;
}

/** Redact bearer tokens, API keys, and long secret-like strings from diagnostic evidence. */
export function sanitizeEvidence(raw: string, maxLen = 400): string {
  const scrubbed = raw
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/AIza[0-9A-Za-z_-]{16,}/g, '[REDACTED_API_KEY]')
    .replace(/ya29\.[0-9A-Za-z._-]+/g, '[REDACTED_OAUTH_TOKEN]')
    .replace(/\s+/g, ' ')
    .trim();
  if (scrubbed.length === 0) return 'Antigravity provider failure';
  return scrubbed.length > maxLen ? `${scrubbed.slice(0, maxLen - 1)}…` : scrubbed;
}

function extractNumericStatus(data: unknown): number | undefined {
  if (!data || typeof data !== 'object') return undefined;
  const obj = data as Record<string, unknown>;
  for (const key of ['status', 'statusCode', 'httpStatus', 'http_status', 'code']) {
    const val = obj[key];
    if (typeof val === 'number' && Number.isFinite(val)) return val;
  }
  return undefined;
}

function extractRetryAfterMs(data: unknown): number | undefined {
  if (!data || typeof data !== 'object') return undefined;
  const obj = data as Record<string, unknown>;
  const ms = obj.retryAfterMs ?? obj.retry_after_ms;
  if (typeof ms === 'number' && Number.isFinite(ms) && ms >= 0) return Math.round(ms);
  const sec = obj.retryAfterSeconds ?? obj.retry_after_seconds;
  if (typeof sec === 'number' && Number.isFinite(sec) && sec >= 0) return Math.round(sec * 1000);
  return undefined;
}

function extractResetAt(data: unknown): string | undefined {
  if (!data || typeof data !== 'object') return undefined;
  const obj = data as Record<string, unknown>;
  const raw = obj.resetAt ?? obj.reset_at;
  if (typeof raw === 'string' && !Number.isNaN(Date.parse(raw))) {
    return new Date(raw).toISOString();
  }
  return undefined;
}

function extractReasonCode(data: unknown): string | undefined {
  if (!data || typeof data !== 'object') return undefined;
  const obj = data as Record<string, unknown>;
  for (const key of ['reason', 'errorCode', 'error_code', 'grpcStatus', 'grpc_status']) {
    const val = obj[key];
    if (typeof val === 'string' && val.length > 0) return val.toUpperCase();
  }
  return undefined;
}

/**
 * Classify a structured ACP JSON-RPC error strictly from error codes and structured metadata
 * (never fragile free-prose regexes).
 */
export function classifyAcpError(err: JsonRpcErrorLike): ProviderFailure {
  const code = typeof err.code === 'number' ? err.code : undefined;
  const status = extractNumericStatus(err.data);
  const reason = extractReasonCode(err.data);
  const retryAfterMs = extractRetryAfterMs(err.data);
  const resetAt = extractResetAt(err.data);
  const evidence = sanitizeEvidence(
    `${code !== undefined ? `[JSON-RPC ${code}] ` : ''}${err.message ?? 'ACP request failed'}`
  );

  // ACP authentication required (-32000) or HTTP 401/403 or gRPC UNAUTHENTICATED/PERMISSION_DENIED
  if (
    code === -32000 ||
    status === 401 ||
    status === 403 ||
    reason === 'UNAUTHENTICATED' ||
    reason === 'PERMISSION_DENIED'
  ) {
    return { class: 'auth', evidence };
  }

  // Quota exhaustion vs rate limit via structured reason/status
  if (reason === 'QUOTA_EXCEEDED' || reason === 'QUOTA_EXHAUSTED') {
    return { class: 'quota_exhausted', ...(resetAt ? { resetAt } : {}), evidence };
  }
  if (status === 429 || reason === 'RESOURCE_EXHAUSTED' || reason === 'RATE_LIMITED') {
    return {
      class: 'rate_limited',
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      ...(resetAt ? { resetAt } : {}),
      evidence,
    };
  }

  // Overloaded / unavailable upstream
  if (status === 503 || status === 529 || reason === 'UNAVAILABLE' || reason === 'OVERLOADED') {
    return {
      class: 'overloaded',
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      evidence,
    };
  }

  // Transient transport / timeout / 5xx
  if (
    (status !== undefined && status >= 500 && status < 600) ||
    reason === 'DEADLINE_EXCEEDED' ||
    reason === 'INTERNAL' ||
    reason === 'ABORTED'
  ) {
    return { class: 'transient', evidence };
  }

  // Invalid params / bad config / model not found
  if (
    code === -32602 ||
    code === -32601 ||
    status === 400 ||
    status === 404 ||
    reason === 'INVALID_ARGUMENT' ||
    reason === 'NOT_FOUND'
  ) {
    return { class: 'misconfigured', evidence };
  }

  return { class: 'unknown', evidence };
}

export function classifySpawnError(err: unknown): ProviderFailure {
  const code =
    err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : '';
  const message = err instanceof Error ? err.message : String(err);
  const evidence = sanitizeEvidence(code ? `[${code}] ${message}` : message);

  if (code === 'ENOENT' || code === 'EACCES' || code === 'EISDIR') {
    return { class: 'misconfigured', evidence };
  }
  if (code === 'ECONNRESET' || code === 'EPIPE' || code === 'ETIMEDOUT') {
    return { class: 'transient', evidence };
  }
  return { class: 'unknown', evidence };
}

export function classifyProcessExit(exitCode: number | null, stderrTail: string): ProviderFailure {
  const detail = stderrTail.trim()
    ? `agy acp exited with code ${String(exitCode)}: ${stderrTail.trim()}`
    : `agy acp exited unexpectedly with code ${String(exitCode)}`;
  return {
    class: exitCode === 127 || exitCode === 126 ? 'misconfigured' : 'transient',
    evidence: sanitizeEvidence(detail),
  };
}
