import {
  buildParserUserInput,
  RESPONSE_JSON_SCHEMA,
  SYSTEM_INSTRUCTION,
} from './prompt.ts';
import {
  MAX_OUTPUT_TOKENS,
  type ParseMoneyRequest,
} from './validation.ts';

export const GEMINI_INTERACTIONS_ENDPOINT =
  'https://generativelanguage.googleapis.com/v1beta/interactions';
export const GEMINI_TIMEOUT_MS = 15_000;

export interface GeminiFailureDiagnostics {
  upstreamStatus?: number;
  providerErrorStatus?: string;
  providerErrorCode?: string;
  providerErrorMessage?: string;
  responseKeys?: string[];
  stepTypes?: string[];
  errorName?: string;
  errorMessage?: string;
}

export type GeminiCallResult =
  | { ok: true; text: string; upstreamStatus: number }
  | ({
      ok: false;
      kind: 'timeout' | 'rate_limited' | 'provider_error' | 'invalid_response';
    } & GeminiFailureDiagnostics);

/**
 * Strips control chars, truncates, and redacts explicit secrets and common
 * credential/token patterns so diagnostic logs never leak sensitive values.
 */
export function sanitizeDiagnosticText(
  raw: unknown,
  secretValues: readonly string[] = [],
  maxLength = 240,
): string {
  if (typeof raw !== 'string') return '';
  let text = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!text) return '';

  for (const secret of secretValues) {
    if (typeof secret === 'string' && secret.trim().length >= 4) {
      const trimmed = secret.trim();
      text = text.split(trimmed).join('[REDACTED]');
    }
  }

  text = text
    .replace(/AIza[0-9A-Za-z_-]{10,}/g, '[REDACTED_KEY]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g, '[REDACTED_JWT]')
    .replace(/([?&]key=)[^&\s]+/gi, '$1[REDACTED]')
    .replace(/((?:x-goog-api-key|authorization|apikey)\s*[:=]\s*)[^\s,;]+/gi, '$1[REDACTED]');

  return text.length > maxLength ? text.slice(0, maxLength) : text;
}

function extractSafeProviderError(
  rawBody: string,
  secretValues: readonly string[],
): Pick<
  GeminiFailureDiagnostics,
  'providerErrorStatus' | 'providerErrorCode' | 'providerErrorMessage'
> {
  const trimmed = rawBody.trim();
  if (!trimmed) return {};
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const root = parsed as Record<string, unknown>;
      const nested =
        root.error && typeof root.error === 'object' && !Array.isArray(root.error)
          ? (root.error as Record<string, unknown>)
          : root;
      const status =
        typeof nested.status === 'string'
          ? sanitizeDiagnosticText(nested.status, secretValues, 64)
          : undefined;
      const code =
        typeof nested.code === 'string' || typeof nested.code === 'number'
          ? sanitizeDiagnosticText(String(nested.code), secretValues, 64)
          : undefined;
      const message =
        typeof nested.message === 'string'
          ? sanitizeDiagnosticText(nested.message, secretValues, 240)
          : undefined;
      return {
        ...(status ? { providerErrorStatus: status } : {}),
        ...(code ? { providerErrorCode: code } : {}),
        ...(message ? { providerErrorMessage: message } : {}),
      };
    }
  } catch {
    // Non-JSON error body: fall back to heavily sanitized short snippet.
  }
  const snippet = sanitizeDiagnosticText(trimmed, secretValues, 240);
  return snippet ? { providerErrorMessage: snippet } : {};
}

function extractResponseShapeMetadata(
  payload: unknown,
): Pick<GeminiFailureDiagnostics, 'responseKeys' | 'stepTypes'> {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return {};
  }
  const record = payload as Record<string, unknown>;
  const responseKeys = Object.keys(record).slice(0, 20);
  const stepTypes = Array.isArray(record.steps)
    ? record.steps.slice(0, 20).map((step) => {
        if (step && typeof step === 'object' && !Array.isArray(step)) {
          const typeValue = (step as { type?: unknown }).type;
          if (typeof typeValue === 'string' && typeValue.trim()) {
            return typeValue.trim().slice(0, 48);
          }
        }
        return typeof step;
      })
    : undefined;
  return {
    responseKeys,
    ...(stepTypes ? { stepTypes } : {}),
  };
}

function extractInteractionOutputText(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return null;
  }
  const record = payload as Record<string, unknown>;
  if (typeof record.output_text === 'string' && record.output_text.trim()) {
    return record.output_text.trim();
  }
  if (Array.isArray(record.steps)) {
    const parts: string[] = [];
    for (let i = record.steps.length - 1; i >= 0; i -= 1) {
      const step = record.steps[i] as Record<string, unknown> | undefined;
      if (!step || typeof step !== 'object') continue;
      if (step.type !== 'model_output') break;
      const content = step.content;
      if (typeof content === 'string' && content.trim()) {
        parts.unshift(content);
      } else if (Array.isArray(content)) {
        const textChunks = content
          .filter(
            (block): block is { type: string; text: string } =>
              Boolean(block) &&
              typeof block === 'object' &&
              (block as { type?: unknown }).type === 'text' &&
              typeof (block as { text?: unknown }).text === 'string',
          )
          .map((block) => block.text);
        if (textChunks.length > 0) {
          parts.unshift(textChunks.join(''));
        }
      }
    }
    const joined = parts.join('').trim();
    if (joined) return joined;
  }
  return null;
}

export async function callGeminiParser(params: {
  apiKey: string;
  model: string;
  request: ParseMoneyRequest;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<GeminiCallResult> {
  const fetchFn = params.fetchImpl ?? fetch;
  const timeoutMs = params.timeoutMs ?? GEMINI_TIMEOUT_MS;
  const controller = new AbortController();
  const timeoutHandle = setTimeout(() => controller.abort(), timeoutMs);
  const secrets = [params.apiKey];

  try {
    const response = await fetchFn(GEMINI_INTERACTIONS_ENDPOINT, {
      method: 'POST',
      signal: controller.signal,
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': params.apiKey,
        'User-Agent': 'aistudio-build',
      },
      body: JSON.stringify({
        model: params.model,
        system_instruction: SYSTEM_INSTRUCTION,
        input: buildParserUserInput(params.request),
        store: false,
        generation_config: {
          max_output_tokens: MAX_OUTPUT_TOKENS,
        },
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: RESPONSE_JSON_SCHEMA,
        },
      }),
    });

    if (response.status === 429) {
      let providerMeta: ReturnType<typeof extractSafeProviderError> = {};
      try {
        providerMeta = extractSafeProviderError(await response.text(), secrets);
      } catch {
        // Ignore body read failures on rate limit.
      }
      return {
        ok: false,
        kind: 'rate_limited',
        upstreamStatus: response.status,
        ...providerMeta,
      };
    }
    if (!response.ok) {
      let providerMeta: ReturnType<typeof extractSafeProviderError> = {};
      try {
        providerMeta = extractSafeProviderError(await response.text(), secrets);
      } catch {
        // Ignore body read failures on upstream errors.
      }
      return {
        ok: false,
        kind: 'provider_error',
        upstreamStatus: response.status,
        ...providerMeta,
      };
    }

    let data: unknown;
    try {
      data = await response.json();
    } catch (error) {
      return {
        ok: false,
        kind: 'invalid_response',
        upstreamStatus: response.status,
        errorName: error instanceof Error ? error.name : 'ParseError',
        providerErrorMessage: 'Malformed JSON body from upstream.',
      };
    }

    const outputText = extractInteractionOutputText(data);
    if (!outputText) {
      return {
        ok: false,
        kind: 'invalid_response',
        upstreamStatus: response.status,
        providerErrorMessage: 'Unable to extract output text from upstream response.',
        ...extractResponseShapeMetadata(data),
      };
    }

    return { ok: true, text: outputText, upstreamStatus: response.status };
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      return { ok: false, kind: 'timeout', errorName: 'AbortError' };
    }
    return {
      ok: false,
      kind: 'provider_error',
      errorName: error instanceof Error ? error.name : 'UnknownError',
      errorMessage: sanitizeDiagnosticText(
        error instanceof Error ? error.message : String(error),
        secrets,
        240,
      ),
    };
  } finally {
    clearTimeout(timeoutHandle);
  }
}
