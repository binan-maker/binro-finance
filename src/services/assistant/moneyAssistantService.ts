import { isSupabaseConfigured } from '@/services/supabase/config';
import type {
  Account,
  AccountType,
  Category,
  CategoryType,
  PaymentMethodRecord,
  SavingsPot,
} from '@/types/models';
import { getTodayISODate } from '@/utils/date';

export const PARSE_MONEY_MESSAGE_FUNCTION = 'parse-money-message';
export const PARSE_REQUEST_TIMEOUT_MS = 20_000;
export const MAX_ASSISTANT_MESSAGE_LENGTH = 2000;
export const MAX_ASSISTANT_BATCH_ITEMS = 20;
export const AI_MONEY_ASSISTANT_ENABLED = false;

export const SUPPORTED_ASSISTANT_OPERATIONS = [
  'expense',
  'income',
  'transfer',
  'credit_card_repayment',
  'pot_allocation',
  'pot_release',
] as const;

export type AssistantOperationType = (typeof SUPPORTED_ASSISTANT_OPERATIONS)[number];

export interface AssistantCatalogAccount {
  id: string;
  name: string;
  type: AccountType;
  currencyCode: string;
}

export interface AssistantCatalogCategory {
  id: string;
  name: string;
  type: CategoryType;
}

export interface AssistantCatalogPaymentMethod {
  id: string;
  name: string;
}

export interface AssistantCatalogSavingsPot {
  id: string;
  name: string;
  currencyCode: string;
}

export interface ParseMoneyCatalog {
  accounts: AssistantCatalogAccount[];
  categories: AssistantCatalogCategory[];
  paymentMethods: AssistantCatalogPaymentMethod[];
  savingsPots: AssistantCatalogSavingsPot[];
}

export interface ParseMoneyRequestPayload {
  message: string;
  localDate: string;
  timezone: string;
  currencyCode?: string;
  catalog: ParseMoneyCatalog;
}

export interface ProposedMoneyItemPayload {
  operation: string;
  amount: string | null;
  currencyCode: string | null;
  date: string | null;
  title: string | null;
  categoryId: string | null;
  unresolvedCategoryName: string | null;
  sourceAccountId: string | null;
  destinationAccountId: string | null;
  paymentMethodId: string | null;
  savingsPotId: string | null;
  note: string | null;
  missingFields: string[];
  confidence: 'high' | 'medium' | 'low';
  ambiguityReason: string | null;
}

export interface ParseMoneyResponsePayload {
  status: 'parsed' | 'needs_clarification' | 'no_transactions' | 'batch_limit_exceeded';
  summary: string;
  items: ProposedMoneyItemPayload[];
  clarificationQuestions: string[];
}

export type ParseAssistantErrorCode =
  | 'not_configured'
  | 'unauthenticated'
  | 'empty_message'
  | 'message_too_long'
  | 'batch_limit_exceeded'
  | 'offline'
  | 'network'
  | 'timeout'
  | 'rate_limited'
  | 'invalid_response'
  | 'server_error';

export type ParseMoneyResult =
  | { ok: true; data: ParseMoneyResponsePayload }
  | { ok: false; code: ParseAssistantErrorCode; message: string };

export const ASSISTANT_EXAMPLE_PROMPTS: readonly string[] = [
  'Yesterday I spent ₹250 on food, ₹120 on bus travel and ₹500 on shopping. Today I received ₹2,000 from a client.',
  'Spent ₹450 on groceries using HDFC Bank.',
  'Received ₹15,000 salary in my bank account.',
  'Transferred ₹2,000 from cash to my bank.',
  'Paid ₹1,500 towards my credit card.',
  'Saved ₹500 in my emergency savings pot.',
];

export function isMoneyAssistantBackendConfigured(): boolean {
  return isSupabaseConfigured();
}

export function getDeviceTimezone(): string {
  try {
    const resolved = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (typeof resolved === 'string' && resolved.trim().length > 0) {
      return resolved.trim();
    }
  } catch {
    // Fall back to UTC if platform Intl timezone lookup is unavailable.
  }
  return 'UTC';
}

/**
 * Constructs a privacy-minimal payload for the parse-money-message Edge Function.
 * Deliberately excludes balances, opening balances, credit limits, emails,
 * passwords, transaction history, and existing transaction notes.
 */
export function buildParseMoneyRequestPayload(params: {
  message: string;
  localDate?: string;
  timezone?: string;
  currencyCode?: string | null;
  accounts: readonly Account[];
  categories: readonly Category[];
  paymentMethods: readonly PaymentMethodRecord[];
  savingsPots: readonly SavingsPot[];
}): ParseMoneyRequestPayload {
  const message = params.message.trim();
  const localDate =
    params.localDate && params.localDate.trim() ? params.localDate.trim() : getTodayISODate();
  const timezone =
    params.timezone && params.timezone.trim() ? params.timezone.trim() : getDeviceTimezone();
  const normalizedCurrency =
    typeof params.currencyCode === 'string' && /^[A-Za-z]{3}$/.test(params.currencyCode.trim())
      ? params.currencyCode.trim().toUpperCase()
      : undefined;

  const accounts: AssistantCatalogAccount[] = params.accounts
    .filter((acc) => !acc.isArchived)
    .map((acc) => ({
      id: acc.id,
      name: acc.name,
      type: acc.type,
      currencyCode: acc.currencyCode,
    }));

  const categories: AssistantCatalogCategory[] = params.categories
    .filter((cat) => !cat.isArchived)
    .map((cat) => ({
      id: cat.id,
      name: cat.name,
      type: cat.type,
    }));

  const paymentMethods: AssistantCatalogPaymentMethod[] = params.paymentMethods
    .filter((pm) => !pm.isArchived)
    .map((pm) => ({
      id: pm.id,
      name: pm.name,
    }));

  const savingsPots: AssistantCatalogSavingsPot[] = params.savingsPots
    .filter((pot) => !pot.isArchived)
    .map((pot) => ({
      id: pot.id,
      name: pot.name,
      currencyCode: pot.currencyCode,
    }));

  return {
    message,
    localDate,
    timezone,
    ...(normalizedCurrency ? { currencyCode: normalizedCurrency } : {}),
    catalog: {
      accounts,
      categories,
      paymentMethods,
      savingsPots,
    },
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function asNullableString(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

export function validateEdgeFunctionResponse(
  raw: unknown,
): ParseMoneyResponsePayload | null {
  if (!isPlainObject(raw)) {
    return null;
  }

  const status = raw.status;
  if (
    status !== 'parsed' &&
    status !== 'needs_clarification' &&
    status !== 'no_transactions' &&
    status !== 'batch_limit_exceeded'
  ) {
    return null;
  }

  if (typeof raw.summary !== 'string' || !Array.isArray(raw.items)) {
    return null;
  }

  const clarificationQuestions: string[] = Array.isArray(raw.clarificationQuestions)
    ? raw.clarificationQuestions
        .filter((q): q is string => typeof q === 'string' && q.trim().length > 0)
        .map((q) => q.trim())
    : [];

  if (status === 'batch_limit_exceeded') {
    return {
      status: 'batch_limit_exceeded',
      summary: raw.summary.trim(),
      items: [],
      clarificationQuestions,
    };
  }

  const items: ProposedMoneyItemPayload[] = [];
  for (const entry of raw.items) {
    if (!isPlainObject(entry) || typeof entry.operation !== 'string') {
      return null;
    }
    const confidence =
      entry.confidence === 'high' ||
      entry.confidence === 'medium' ||
      entry.confidence === 'low'
        ? entry.confidence
        : 'low';
    const missingFields = Array.isArray(entry.missingFields)
      ? entry.missingFields
          .filter((f): f is string => typeof f === 'string' && f.trim().length > 0)
          .map((f) => f.trim())
      : [];

    items.push({
      operation: entry.operation,
      amount: asNullableString(entry.amount),
      currencyCode: asNullableString(entry.currencyCode)?.toUpperCase() ?? null,
      date: asNullableString(entry.date),
      title: asNullableString(entry.title),
      categoryId: asNullableString(entry.categoryId),
      unresolvedCategoryName: asNullableString(entry.unresolvedCategoryName),
      sourceAccountId: asNullableString(entry.sourceAccountId),
      destinationAccountId: asNullableString(entry.destinationAccountId),
      paymentMethodId: asNullableString(entry.paymentMethodId),
      savingsPotId: asNullableString(entry.savingsPotId),
      note: asNullableString(entry.note),
      missingFields,
      confidence,
      ambiguityReason: asNullableString(entry.ambiguityReason),
    });
  }

  return {
    status,
    summary: raw.summary.trim(),
    items,
    clarificationQuestions,
  };
}

interface InvokeEdgeError {
  name?: string;
  message?: string;
  context?: {
    status?: number;
  };
}

export interface InvokeParseClient {
  isConfigured: () => boolean;
  isOnline?: () => Promise<boolean>;
  getAccessToken: () => Promise<string | null>;
  invoke: (
    functionName: string,
    options: {
      body: ParseMoneyRequestPayload;
      headers: Record<string, string>;
    },
  ) => Promise<{ data: unknown; error: InvokeEdgeError | null }>;
}

function createDefaultInvokeClient(): InvokeParseClient {
  return {
    isConfigured: isSupabaseConfigured,
    getAccessToken: async () => {
      const { getSupabaseClient } = await import('@/services/supabase/client');
      const supabase = getSupabaseClient();
      if (!supabase) return null;
      const { data, error } = await supabase.auth.getSession();
      if (error) return null;
      return data.session?.access_token ?? null;
    },
    invoke: async (functionName, options) => {
      const { getSupabaseClient } = await import('@/services/supabase/client');
      const supabase = getSupabaseClient();
      if (!supabase) {
        return {
          data: null,
          error: { name: 'NotConfiguredError', message: 'Supabase client unavailable.' },
        };
      }
      const result = await supabase.functions.invoke(functionName, {
        body: options.body,
        headers: options.headers,
      });
      return {
        data: result.data,
        error: result.error as InvokeEdgeError | null,
      };
    },
  };
}

function mapInvokeErrorToResult(error: InvokeEdgeError): ParseMoneyResult {
  const status = error.context?.status;
  const name = error.name ?? '';
  const lowerMessage = (error.message ?? '').toLowerCase();

  if (status === 401 || lowerMessage.includes('jwt') || lowerMessage.includes('unauthorized')) {
    return {
      ok: false,
      code: 'unauthenticated',
      message: 'Your session expired or is invalid. Please sign in again to use AI parsing.',
    };
  }
  if (status === 429 || lowerMessage.includes('rate limit')) {
    return {
      ok: false,
      code: 'rate_limited',
      message: 'AI parsing is temporarily rate limited. Please wait a moment and try again.',
    };
  }
  if (status === 503 || lowerMessage.includes('not configured')) {
    return {
      ok: false,
      code: 'not_configured',
      message: 'AI parsing is currently unavailable because backend configuration is missing.',
    };
  }
  if (status === 504 || name === 'AbortError' || lowerMessage.includes('timeout')) {
    return {
      ok: false,
      code: 'timeout',
      message: 'The parsing request timed out. Please try again or enter the transaction manually.',
    };
  }
  if (status === 502) {
    return {
      ok: false,
      code: 'invalid_response',
      message: 'Could not interpret that message right now. Please try rephrasing or use manual entry.',
    };
  }
  if (
    name === 'FunctionsFetchError' ||
    lowerMessage.includes('failed to fetch') ||
    lowerMessage.includes('network')
  ) {
    return {
      ok: false,
      code: 'network',
      message: 'Unable to reach the parsing service. Check your connection or use manual entry.',
    };
  }

  return {
    ok: false,
    code: 'server_error',
    message: 'Unable to interpret that description right now. You can try again or add it manually.',
  };
}

/**
 * Invokes the authenticated parse-money-message Edge Function exactly once.
 * Never retries silently so requests cannot accidentally duplicate work.
 */
export async function invokeParseMoneyMessage(
  payload: ParseMoneyRequestPayload,
  options?: {
    client?: InvokeParseClient;
    timeoutMs?: number;
  },
): Promise<ParseMoneyResult> {
  // Production kill-switch: keep backend/service intact without sending live Gemini requests.
  if (!AI_MONEY_ASSISTANT_ENABLED && !options?.client) {
    return {
      ok: false,
      code: 'not_configured',
      message: 'AI Money Assistant is coming soon. Please use manual entry for now.',
    };
  }

  const client = options?.client ?? createDefaultInvokeClient();
  const timeoutMs = options?.timeoutMs ?? PARSE_REQUEST_TIMEOUT_MS;

  if (!client.isConfigured()) {
    return {
      ok: false,
      code: 'not_configured',
      message: 'AI parsing is disabled until backend configuration is available.',
    };
  }

  const trimmedMessage = payload.message.trim();
  if (!trimmedMessage) {
    return {
      ok: false,
      code: 'empty_message',
      message: 'Describe your transaction before tapping Interpret.',
    };
  }
  if (trimmedMessage.length > MAX_ASSISTANT_MESSAGE_LENGTH) {
    return {
      ok: false,
      code: 'message_too_long',
      message: `Please keep your description under ${MAX_ASSISTANT_MESSAGE_LENGTH} characters.`,
    };
  }

  if (client.isOnline) {
    const online = await client.isOnline();
    if (!online) {
      return {
        ok: false,
        code: 'offline',
        message: 'You are offline. AI parsing requires a connection, or you can enter it manually.',
      };
    }
  }

  let accessToken: string | null = null;
  try {
    accessToken = await client.getAccessToken();
  } catch {
    accessToken = null;
  }

  if (!accessToken || !accessToken.trim()) {
    return {
      ok: false,
      code: 'unauthenticated',
      message: 'Sign in with your Google account to use the AI Money Assistant.',
    };
  }

  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  try {
    const invokePromise = client.invoke(PARSE_MONEY_MESSAGE_FUNCTION, {
      body: {
        ...payload,
        message: trimmedMessage,
      },
      headers: {
        Authorization: `Bearer ${accessToken.trim()}`,
      },
    });

    const timeoutPromise = new Promise<'__timeout__'>((resolve) => {
      timeoutHandle = setTimeout(() => resolve('__timeout__'), timeoutMs);
    });

    const raceResult = await Promise.race([invokePromise, timeoutPromise]);
    if (raceResult === '__timeout__') {
      return {
        ok: false,
        code: 'timeout',
        message: 'The parsing request timed out. Please try again or enter the transaction manually.',
      };
    }

    if (raceResult.error) {
      return mapInvokeErrorToResult(raceResult.error);
    }

    const validated = validateEdgeFunctionResponse(raceResult.data);
    if (!validated) {
      return {
        ok: false,
        code: 'invalid_response',
        message: 'The parsing service returned an unexpected format. Please use manual entry.',
      };
    }

    if (
      validated.status === 'batch_limit_exceeded' ||
      validated.items.length > MAX_ASSISTANT_BATCH_ITEMS
    ) {
      const defaultMessage = `Your description contains more than ${MAX_ASSISTANT_BATCH_ITEMS} operations. Please split it into smaller batches of up to ${MAX_ASSISTANT_BATCH_ITEMS} operations so nothing is dropped.`;
      const message =
        validated.status === 'batch_limit_exceeded' &&
        validated.summary.toLowerCase().includes('split')
          ? validated.summary
          : defaultMessage;
      return {
        ok: false,
        code: 'batch_limit_exceeded',
        message,
      };
    }

    return { ok: true, data: validated };
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      return {
        ok: false,
        code: 'timeout',
        message: 'The parsing request timed out. Please try again or enter the transaction manually.',
      };
    }
    return {
      ok: false,
      code: 'network',
      message: 'Unable to reach the parsing service. Check your connection or use manual entry.',
    };
  } finally {
    if (timeoutHandle !== undefined) {
      clearTimeout(timeoutHandle);
    }
  }
}
