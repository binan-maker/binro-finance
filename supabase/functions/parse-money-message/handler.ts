import { callGeminiParser, GEMINI_TIMEOUT_MS, sanitizeDiagnosticText } from './gemini.ts';
import {
  isValidModelId,
  MAX_OUTPUT_TOKENS,
  MAX_REQUEST_BODY_BYTES,
  validateAndNormalizeModelOutput,
  validateParseRequest,
} from './validation.ts';

export const AUTH_TIMEOUT_MS = 5_000;

export interface DiagnosticLogEntry {
  scope: 'parse-money-message';
  level: 'info' | 'warn' | 'error';
  stage:
    | 'request_received'
    | 'auth_completed'
    | 'body_parsed'
    | 'validation_completed'
    | 'gemini_request_started'
    | 'gemini_response_received'
    | 'response_parsed'
    | 'unhandled_exception';
  requestId: string;
  [key: string]: unknown;
}

export interface ParseHandlerDeps {
  env: (key: string) => string | undefined;
  fetchImpl?: typeof fetch;
  geminiTimeoutMs?: number;
  authTimeoutMs?: number;
  logger?: (entry: DiagnosticLogEntry) => void;
}

function defaultLogger(entry: DiagnosticLogEntry): void {
  const line = JSON.stringify(entry);
  if (entry.level === 'error') {
    console.error(line);
  } else if (entry.level === 'warn') {
    console.warn(line);
  } else {
    console.log(line);
  }
}

export function resolveRequestId(req: Request): string {
  const headerId =
    req.headers.get('x-sb-request-id')?.trim() ||
    req.headers.get('sb-request-id')?.trim() ||
    '';
  if (headerId && /^[a-zA-Z0-9._-]{4,128}$/.test(headerId)) {
    return headerId;
  }
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return `req-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function buildSecurityHeaders(
  req: Request,
  allowedOriginsRaw?: string,
  requestId?: string,
): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    Vary: 'Origin',
  };

  if (requestId) {
    headers['X-Request-Id'] = requestId;
  }

  const origin = req.headers.get('origin')?.trim();
  if (origin && allowedOriginsRaw) {
    const allowedOrigins = allowedOriginsRaw
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean);
    if (allowedOrigins.includes(origin)) {
      headers['Access-Control-Allow-Origin'] = origin;
      headers['Access-Control-Allow-Methods'] = 'POST, OPTIONS';
      headers['Access-Control-Allow-Headers'] = 'authorization, apikey, content-type, x-client-info';
      headers['Access-Control-Max-Age'] = '600';
    }
  }

  return headers;
}

function jsonResponse(
  status: number,
  body: Record<string, unknown>,
  headers: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), { status, headers });
}

function errorResponse(
  status: number,
  code: string,
  error: string,
  requestId: string,
  headers: Record<string, string>,
  extra?: { upstreamStatus?: number },
): Response {
  return jsonResponse(
    status,
    {
      error,
      code,
      requestId,
      ...(typeof extra?.upstreamStatus === 'number'
        ? { upstreamStatus: extra.upstreamStatus }
        : {}),
    },
    headers,
  );
}

function normalizeSupabaseUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    const isHttps = parsed.protocol === 'https:';
    const isLocalHttp =
      parsed.protocol === 'http:' &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');
    if (!isHttps && !isLocalHttp) {
      return null;
    }
    return parsed.origin + (parsed.pathname === '/' ? '' : parsed.pathname);
  } catch {
    return null;
  }
}

function extractBearerToken(req: Request): string | null {
  const header = req.headers.get('authorization');
  if (!header) return null;
  const parts = header.trim().split(/\s+/);
  if (parts.length !== 2) return null;
  if (parts[0].toLowerCase() !== 'bearer') return null;
  const token = parts[1].trim();
  if (!token || /\s/.test(token)) return null;
  return token;
}

interface AuthVerifyResult {
  userId: string | null;
  reason: 'verified' | 'rejected' | 'timeout' | 'network_error' | 'invalid_response';
  upstreamStatus?: number;
}

async function verifySupabaseJwt(params: {
  supabaseUrl: string;
  anonKey: string;
  token: string;
  fetchImpl: typeof fetch;
  timeoutMs: number;
}): Promise<AuthVerifyResult> {
  const controller = new AbortController();
  const timeoutHandle = setTimeout(() => controller.abort(), params.timeoutMs);

  try {
    const response = await params.fetchImpl(`${params.supabaseUrl}/auth/v1/user`, {
      method: 'GET',
      signal: controller.signal,
      headers: {
        apikey: params.anonKey,
        Authorization: `Bearer ${params.token}`,
      },
    });
    if (!response.ok) {
      return { userId: null, reason: 'rejected', upstreamStatus: response.status };
    }
    const payload = (await response.json()) as Record<string, unknown> | null;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return { userId: null, reason: 'invalid_response', upstreamStatus: response.status };
    }
    if (typeof payload.id !== 'string' || !payload.id.trim()) {
      return { userId: null, reason: 'invalid_response', upstreamStatus: response.status };
    }
    return { userId: payload.id.trim(), reason: 'verified', upstreamStatus: response.status };
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      return { userId: null, reason: 'timeout' };
    }
    return { userId: null, reason: 'network_error' };
  } finally {
    clearTimeout(timeoutHandle);
  }
}

type ReadBodyResult =
  | { ok: true; text: string; byteLength: number }
  | { ok: false; reason: 'too_large' | 'read_error'; byteLength: number };

async function readBodyWithByteLimit(req: Request, maxBytes: number): Promise<ReadBodyResult> {
  const contentLengthHeader = req.headers.get('content-length');
  if (contentLengthHeader !== null) {
    const parsedLength = Number(contentLengthHeader.trim());
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      return { ok: false, reason: 'too_large', byteLength: parsedLength };
    }
  }

  if (!req.body) {
    return { ok: true, text: '', byteLength: 0 };
  }

  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    const reader = req.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          try {
            await reader.cancel();
          } catch {
            // Ignore stream cancellation errors after limit breach.
          }
          return { ok: false, reason: 'too_large', byteLength: totalBytes };
        }
        chunks.push(value);
      }
    }
  } catch {
    return { ok: false, reason: 'read_error', byteLength: totalBytes };
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  const decoder = new TextDecoder('utf-8', { fatal: false });
  return { ok: true, text: decoder.decode(combined), byteLength: totalBytes };
}

export async function handleParseMoneyMessage(
  req: Request,
  deps: ParseHandlerDeps,
): Promise<Response> {
  const startedAt = Date.now();
  const requestId = resolveRequestId(req);
  const log = deps.logger ?? defaultLogger;
  const headers = buildSecurityHeaders(req, deps.env('ALLOWED_ORIGINS'), requestId);

  const emit = (
    level: DiagnosticLogEntry['level'],
    stage: DiagnosticLogEntry['stage'],
    fields: Record<string, unknown> = {},
  ) => {
    try {
      log({
        scope: 'parse-money-message',
        level,
        stage,
        requestId,
        ...fields,
      });
    } catch {
      // Never allow diagnostic logging failures to interrupt request handling.
    }
  };

  let sensitiveValues: string[] = [];
  let lastStage: DiagnosticLogEntry['stage'] = 'request_received';

  try {
    emit('info', 'request_received', {
      method: req.method,
      hasAuthHeader: Boolean(req.headers.get('authorization')),
      contentType: sanitizeDiagnosticText(req.headers.get('content-type') ?? '', [], 80),
      contentLength: req.headers.get('content-length') ?? null,
    });

    if (req.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers });
    }

    if (req.method !== 'POST') {
      return errorResponse(
        405,
        'method_not_allowed',
        'Method not allowed.',
        requestId,
        { ...headers, Allow: 'POST, OPTIONS' },
      );
    }

    lastStage = 'auth_completed';
    const supabaseUrl = normalizeSupabaseUrl(deps.env('SUPABASE_URL'));
    const anonKey = (
      deps.env('SUPABASE_ANON_KEY') ??
      deps.env('SUPABASE_PUBLISHABLE_KEY') ??
      ''
    ).trim();
    const geminiApiKey = (deps.env('GEMINI_API_KEY') ?? '').trim();
    const geminiModel = (deps.env('GEMINI_MODEL') ?? '').trim();

    sensitiveValues = [anonKey, geminiApiKey].filter(Boolean);

    if (!supabaseUrl || !anonKey || !geminiApiKey || !geminiModel || !isValidModelId(geminiModel)) {
      emit('error', 'auth_completed', {
        ok: false,
        reason: 'service_not_configured',
        hasSupabaseUrl: Boolean(supabaseUrl),
        hasAnonKey: Boolean(anonKey),
        hasGeminiApiKey: Boolean(geminiApiKey),
        hasValidGeminiModel: Boolean(geminiModel && isValidModelId(geminiModel)),
      });
      return errorResponse(
        503,
        'service_not_configured',
        'AI parsing service is not configured.',
        requestId,
        headers,
      );
    }

    const authStartedAt = Date.now();
    const token = extractBearerToken(req);
    if (!token) {
      emit('warn', 'auth_completed', {
        ok: false,
        reason: 'missing_token',
        durationMs: Date.now() - authStartedAt,
      });
      return errorResponse(401, 'auth_required', 'Authentication required.', requestId, headers);
    }

    sensitiveValues.push(token);

    const fetchImpl = deps.fetchImpl ?? fetch;
    const authResult = await verifySupabaseJwt({
      supabaseUrl,
      anonKey,
      token,
      fetchImpl,
      timeoutMs: deps.authTimeoutMs ?? AUTH_TIMEOUT_MS,
    });
    if (!authResult.userId) {
      emit('warn', 'auth_completed', {
        ok: false,
        reason: authResult.reason,
        upstreamStatus: authResult.upstreamStatus ?? null,
        durationMs: Date.now() - authStartedAt,
      });
      return errorResponse(
        401,
        'auth_invalid',
        'Invalid or expired authentication token.',
        requestId,
        headers,
      );
    }

    emit('info', 'auth_completed', {
      ok: true,
      reason: 'verified',
      upstreamStatus: authResult.upstreamStatus ?? null,
      durationMs: Date.now() - authStartedAt,
    });

    lastStage = 'body_parsed';
    const contentType = req.headers.get('content-type')?.toLowerCase() ?? '';
    if (!contentType.includes('application/json')) {
      emit('warn', 'body_parsed', {
        ok: false,
        reason: 'unsupported_media_type',
      });
      return errorResponse(
        415,
        'unsupported_media_type',
        'Content-Type must be application/json.',
        requestId,
        headers,
      );
    }

    const bodyStartedAt = Date.now();
    const bodyResult = await readBodyWithByteLimit(req, MAX_REQUEST_BODY_BYTES);
    if (!bodyResult.ok) {
      emit('warn', 'body_parsed', {
        ok: false,
        reason: bodyResult.reason,
        byteLength: bodyResult.byteLength,
        durationMs: Date.now() - bodyStartedAt,
      });
      if (bodyResult.reason === 'too_large') {
        return errorResponse(
          413,
          'payload_too_large',
          'Request payload is too large.',
          requestId,
          headers,
        );
      }
      return errorResponse(
        400,
        'body_read_error',
        'Unable to read request body.',
        requestId,
        headers,
      );
    }

    if (!bodyResult.text.trim()) {
      emit('warn', 'body_parsed', {
        ok: false,
        reason: 'empty_body',
        byteLength: bodyResult.byteLength,
        durationMs: Date.now() - bodyStartedAt,
      });
      return errorResponse(
        400,
        'invalid_json',
        'Request body must be valid JSON.',
        requestId,
        headers,
      );
    }

    let parsedBody: unknown;
    try {
      parsedBody = JSON.parse(bodyResult.text);
    } catch {
      emit('warn', 'body_parsed', {
        ok: false,
        reason: 'invalid_json',
        byteLength: bodyResult.byteLength,
        durationMs: Date.now() - bodyStartedAt,
      });
      return errorResponse(400, 'invalid_json', 'Invalid JSON request body.', requestId, headers);
    }

    emit('info', 'body_parsed', {
      ok: true,
      byteLength: bodyResult.byteLength,
      durationMs: Date.now() - bodyStartedAt,
    });

    lastStage = 'validation_completed';
    const validationStartedAt = Date.now();
    const validatedRequest = validateParseRequest(parsedBody);
    if (!validatedRequest.ok) {
      emit('warn', 'validation_completed', {
        ok: false,
        durationMs: Date.now() - validationStartedAt,
        error: sanitizeDiagnosticText(validatedRequest.error, sensitiveValues, 200),
      });
      return errorResponse(400, 'invalid_request', validatedRequest.error, requestId, headers);
    }

    emit('info', 'validation_completed', {
      ok: true,
      durationMs: Date.now() - validationStartedAt,
      counts: {
        messageLength: validatedRequest.value.message.length,
        hasCurrencyCode: Boolean(validatedRequest.value.currencyCode),
        accounts: validatedRequest.value.catalog.accounts.length,
        categories: validatedRequest.value.catalog.categories.length,
        paymentMethods: validatedRequest.value.catalog.paymentMethods.length,
        savingsPots: validatedRequest.value.catalog.savingsPots.length,
      },
    });

    lastStage = 'gemini_request_started';
    const geminiTimeoutMs = deps.geminiTimeoutMs ?? GEMINI_TIMEOUT_MS;
    const geminiStartedAt = Date.now();
    emit('info', 'gemini_request_started', {
      model: geminiModel,
      timeoutMs: geminiTimeoutMs,
      maxOutputTokens: MAX_OUTPUT_TOKENS,
    });

    const geminiResult = await callGeminiParser({
      apiKey: geminiApiKey,
      model: geminiModel,
      request: validatedRequest.value,
      fetchImpl,
      timeoutMs: geminiTimeoutMs,
    });
    const geminiDurationMs = Date.now() - geminiStartedAt;

    if (!geminiResult.ok) {
      emit(geminiResult.kind === 'rate_limited' ? 'warn' : 'error', 'gemini_response_received', {
        ok: false,
        kind: geminiResult.kind,
        upstreamStatus: geminiResult.upstreamStatus ?? null,
        providerErrorStatus: geminiResult.providerErrorStatus ?? null,
        providerErrorCode: geminiResult.providerErrorCode ?? null,
        providerErrorMessage: geminiResult.providerErrorMessage ?? null,
        responseKeys: geminiResult.responseKeys ?? null,
        stepTypes: geminiResult.stepTypes ?? null,
        errorName: geminiResult.errorName ?? null,
        errorMessage: geminiResult.errorMessage ?? null,
        durationMs: geminiDurationMs,
        totalDurationMs: Date.now() - startedAt,
      });

      if (geminiResult.kind === 'timeout') {
        return errorResponse(
          504,
          'gemini_timeout',
          'Parsing service timed out. Please try again.',
          requestId,
          headers,
        );
      }
      if (geminiResult.kind === 'rate_limited') {
        return errorResponse(
          429,
          'gemini_rate_limited',
          'Parsing service is temporarily rate limited. Please retry shortly.',
          requestId,
          headers,
          { upstreamStatus: geminiResult.upstreamStatus },
        );
      }
      if (geminiResult.kind === 'invalid_response') {
        return errorResponse(
          502,
          'gemini_invalid_response',
          'Parsing service returned an invalid response format.',
          requestId,
          headers,
          { upstreamStatus: geminiResult.upstreamStatus },
        );
      }
      return errorResponse(
        502,
        'gemini_provider_error',
        'Unable to parse message right now.',
        requestId,
        headers,
        { upstreamStatus: geminiResult.upstreamStatus },
      );
    }

    lastStage = 'gemini_response_received';
    emit('info', 'gemini_response_received', {
      ok: true,
      upstreamStatus: geminiResult.upstreamStatus,
      outputTextLength: geminiResult.text.length,
      durationMs: geminiDurationMs,
    });

    lastStage = 'response_parsed';
    const parseOutputStartedAt = Date.now();
    const normalizedOutput = validateAndNormalizeModelOutput(
      geminiResult.text,
      validatedRequest.value,
    );
    if (!normalizedOutput.ok) {
      emit('error', 'response_parsed', {
        ok: false,
        validationError: sanitizeDiagnosticText(normalizedOutput.error, sensitiveValues, 200),
        durationMs: Date.now() - parseOutputStartedAt,
        totalDurationMs: Date.now() - startedAt,
      });
      return errorResponse(
        502,
        'model_output_invalid',
        'Parsing service returned an invalid response.',
        requestId,
        headers,
      );
    }

    emit('info', 'response_parsed', {
      ok: true,
      status: normalizedOutput.value.status,
      itemCount: normalizedOutput.value.items.length,
      clarificationCount: normalizedOutput.value.clarificationQuestions.length,
      durationMs: Date.now() - parseOutputStartedAt,
      totalDurationMs: Date.now() - startedAt,
    });

    return jsonResponse(
      200,
      normalizedOutput.value as unknown as Record<string, unknown>,
      headers,
    );
  } catch (error) {
    emit('error', 'unhandled_exception', {
      failedStage: lastStage,
      errorName: error instanceof Error ? error.name : 'UnknownError',
      totalDurationMs: Date.now() - startedAt,
    });
    return errorResponse(
      500,
      'internal_error',
      'Unexpected error while parsing message.',
      requestId,
      headers,
    );
  }
}
