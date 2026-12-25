export const MAX_REQUEST_BODY_BYTES = 64 * 1024;
export const MAX_MESSAGE_LENGTH = 2000;
export const MAX_PARSED_ITEMS = 20;
export const MAX_CLARIFICATION_QUESTIONS = 10;
export const MAX_OUTPUT_TOKENS = 4096;
export const MAX_CATALOG_ACCOUNTS = 100;
export const MAX_CATALOG_CATEGORIES = 150;
export const MAX_CATALOG_PAYMENT_METHODS = 100;
export const MAX_CATALOG_SAVINGS_POTS = 100;
export const MAX_TITLE_LENGTH = 100;
export const MAX_NOTE_LENGTH = 300;
export const MAX_SUMMARY_LENGTH = 400;
export const MAX_LABEL_LENGTH = 80;
export const MAX_ID_LENGTH = 128;

export const SUPPORTED_OPERATIONS = [
  'expense',
  'income',
  'transfer',
  'credit_card_repayment',
  'pot_allocation',
  'pot_release',
] as const;

export type MoneyOperationType = (typeof SUPPORTED_OPERATIONS)[number];

export type AccountType = 'cash' | 'bank' | 'wallet' | 'credit_card';
export type CategoryType = 'income' | 'expense';
export type ParserStatus =
  | 'parsed'
  | 'needs_clarification'
  | 'no_transactions'
  | 'batch_limit_exceeded';

export const BATCH_LIMIT_EXCEEDED_MESSAGE = `Your description contains more than ${MAX_PARSED_ITEMS} operations. Please split it into smaller batches of up to ${MAX_PARSED_ITEMS} operations so nothing is dropped.`;
export const BATCH_LIMIT_EXCEEDED_QUESTION = `Please split your message into smaller batches of up to ${MAX_PARSED_ITEMS} operations and try again.`;
export type ConfidenceLevel = 'high' | 'medium' | 'low';

export interface CatalogAccount {
  id: string;
  name: string;
  type: AccountType;
  currencyCode: string;
}

export interface CatalogCategory {
  id: string;
  name: string;
  type: CategoryType;
}

export interface CatalogPaymentMethod {
  id: string;
  name: string;
}

export interface CatalogSavingsPot {
  id: string;
  name: string;
  currencyCode: string;
}

export interface ParseCatalog {
  accounts: CatalogAccount[];
  categories: CatalogCategory[];
  paymentMethods: CatalogPaymentMethod[];
  savingsPots: CatalogSavingsPot[];
}

export interface ParseMoneyRequest {
  message: string;
  localDate: string;
  timezone: string;
  currencyCode?: string;
  catalog: ParseCatalog;
}

export interface ProposedMoneyItem {
  operation: MoneyOperationType;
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
  confidence: ConfidenceLevel;
  ambiguityReason: string | null;
}

export interface ParseMoneyResponse {
  status: ParserStatus;
  summary: string;
  items: ProposedMoneyItem[];
  clarificationQuestions: string[];
}

export interface ValidationFailure {
  ok: false;
  error: string;
}

export interface ValidationSuccess<T> {
  ok: true;
  value: T;
}

export type ValidationOutcome<T> = ValidationSuccess<T> | ValidationFailure;

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_CURRENCY_RE = /^[A-Z]{3}$/;
const POSITIVE_DECIMAL_STRING_RE = /^\d{1,12}(\.\d{1,6})?$/;
const NON_ZERO_DIGIT_RE = /[1-9]/;
const SAFE_MODEL_ID_RE = /^[a-zA-Z0-9._-]+$/;

const ALLOWED_TOP_LEVEL_KEYS = new Set([
  'message',
  'localDate',
  'timezone',
  'currencyCode',
  'catalog',
]);
const ALLOWED_CATALOG_KEYS = new Set([
  'accounts',
  'categories',
  'paymentMethods',
  'savingsPots',
]);
const ALLOWED_ACCOUNT_KEYS = new Set(['id', 'name', 'type', 'currencyCode']);
const ALLOWED_CATEGORY_KEYS = new Set(['id', 'name', 'type']);
const ALLOWED_PM_KEYS = new Set(['id', 'name']);
const ALLOWED_POT_KEYS = new Set(['id', 'name', 'currencyCode']);
const ALLOWED_ACCOUNT_TYPES = new Set<AccountType>(['cash', 'bank', 'wallet', 'credit_card']);
const ALLOWED_CATEGORY_TYPES = new Set<CategoryType>(['income', 'expense']);
const ALLOWED_OPERATION_SET = new Set<string>(SUPPORTED_OPERATIONS);
const ALLOWED_CONFIDENCE_SET = new Set<string>(['high', 'medium', 'low']);
const ALLOWED_STATUS_SET = new Set<string>([
  'parsed',
  'needs_clarification',
  'no_transactions',
  'batch_limit_exceeded',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function hasOnlyAllowedKeys(
  record: Record<string, unknown>,
  allowed: Set<string>,
): string | null {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      return key;
    }
  }
  return null;
}

export function isValidModelId(model: string): boolean {
  return model.length > 0 && model.length <= 128 && SAFE_MODEL_ID_RE.test(model);
}

export function isValidISODateString(value: unknown): value is string {
  if (typeof value !== 'string' || !ISO_DATE_RE.test(value)) {
    return false;
  }
  const [yearStr, monthStr, dayStr] = value.split('-');
  const year = Number(yearStr);
  const month = Number(monthStr);
  const day = Number(dayStr);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    return false;
  }
  if (year < 1970 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return false;
  }
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

export function isValidTimeZone(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 80) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: trimmed });
    return true;
  } catch {
    return false;
  }
}

export function normalizeIsoCurrency(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toUpperCase();
  return ISO_CURRENCY_RE.test(normalized) ? normalized : null;
}

export function isValidPositiveDecimalAmount(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!POSITIVE_DECIMAL_STRING_RE.test(trimmed)) return false;
  return NON_ZERO_DIGIT_RE.test(trimmed);
}

function readCleanString(value: unknown, maxLength: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength) return null;
  return trimmed;
}

function clampOptionalString(value: unknown, maxLength: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, maxLength);
}

function pushUnique(target: string[], item: string): void {
  if (item && !target.includes(item)) {
    target.push(item);
  }
}

function validateCatalogAccounts(raw: unknown): ValidationOutcome<CatalogAccount[]> {
  if (!Array.isArray(raw)) {
    return { ok: false, error: 'catalog.accounts must be an array.' };
  }
  if (raw.length > MAX_CATALOG_ACCOUNTS) {
    return { ok: false, error: `catalog.accounts exceeds maximum of ${MAX_CATALOG_ACCOUNTS}.` };
  }
  const seen = new Set<string>();
  const result: CatalogAccount[] = [];
  for (const entry of raw) {
    if (!isPlainObject(entry)) {
      return { ok: false, error: 'Each account in catalog.accounts must be an object.' };
    }
    const extraKey = hasOnlyAllowedKeys(entry, ALLOWED_ACCOUNT_KEYS);
    if (extraKey) {
      return { ok: false, error: `Unexpected field in catalog.accounts: ${extraKey}.` };
    }
    const id = readCleanString(entry.id, MAX_ID_LENGTH);
    const name = readCleanString(entry.name, MAX_LABEL_LENGTH);
    const currencyCode = normalizeIsoCurrency(entry.currencyCode);
    const type = entry.type;
    if (
      !id ||
      !name ||
      !currencyCode ||
      typeof type !== 'string' ||
      !ALLOWED_ACCOUNT_TYPES.has(type as AccountType)
    ) {
      return { ok: false, error: 'Invalid account metadata in catalog.accounts.' };
    }
    if (seen.has(id)) {
      return { ok: false, error: 'Duplicate account ID in catalog.accounts.' };
    }
    seen.add(id);
    result.push({ id, name, type: type as AccountType, currencyCode });
  }
  return { ok: true, value: result };
}

function validateCatalogCategories(raw: unknown): ValidationOutcome<CatalogCategory[]> {
  if (!Array.isArray(raw)) {
    return { ok: false, error: 'catalog.categories must be an array.' };
  }
  if (raw.length > MAX_CATALOG_CATEGORIES) {
    return {
      ok: false,
      error: `catalog.categories exceeds maximum of ${MAX_CATALOG_CATEGORIES}.`,
    };
  }
  const seen = new Set<string>();
  const result: CatalogCategory[] = [];
  for (const entry of raw) {
    if (!isPlainObject(entry)) {
      return { ok: false, error: 'Each category in catalog.categories must be an object.' };
    }
    const extraKey = hasOnlyAllowedKeys(entry, ALLOWED_CATEGORY_KEYS);
    if (extraKey) {
      return { ok: false, error: `Unexpected field in catalog.categories: ${extraKey}.` };
    }
    const id = readCleanString(entry.id, MAX_ID_LENGTH);
    const name = readCleanString(entry.name, MAX_LABEL_LENGTH);
    const type = entry.type;
    if (
      !id ||
      !name ||
      typeof type !== 'string' ||
      !ALLOWED_CATEGORY_TYPES.has(type as CategoryType)
    ) {
      return { ok: false, error: 'Invalid category metadata in catalog.categories.' };
    }
    if (seen.has(id)) {
      return { ok: false, error: 'Duplicate category ID in catalog.categories.' };
    }
    seen.add(id);
    result.push({ id, name, type: type as CategoryType });
  }
  return { ok: true, value: result };
}

function validateCatalogPaymentMethods(
  raw: unknown,
): ValidationOutcome<CatalogPaymentMethod[]> {
  if (!Array.isArray(raw)) {
    return { ok: false, error: 'catalog.paymentMethods must be an array.' };
  }
  if (raw.length > MAX_CATALOG_PAYMENT_METHODS) {
    return {
      ok: false,
      error: `catalog.paymentMethods exceeds maximum of ${MAX_CATALOG_PAYMENT_METHODS}.`,
    };
  }
  const seen = new Set<string>();
  const result: CatalogPaymentMethod[] = [];
  for (const entry of raw) {
    if (!isPlainObject(entry)) {
      return { ok: false, error: 'Each payment method in catalog.paymentMethods must be an object.' };
    }
    const extraKey = hasOnlyAllowedKeys(entry, ALLOWED_PM_KEYS);
    if (extraKey) {
      return { ok: false, error: `Unexpected field in catalog.paymentMethods: ${extraKey}.` };
    }
    const id = readCleanString(entry.id, MAX_ID_LENGTH);
    const name = readCleanString(entry.name, MAX_LABEL_LENGTH);
    if (!id || !name) {
      return { ok: false, error: 'Invalid payment method metadata in catalog.paymentMethods.' };
    }
    if (seen.has(id)) {
      return { ok: false, error: 'Duplicate payment method ID in catalog.paymentMethods.' };
    }
    seen.add(id);
    result.push({ id, name });
  }
  return { ok: true, value: result };
}

function validateCatalogSavingsPots(raw: unknown): ValidationOutcome<CatalogSavingsPot[]> {
  if (!Array.isArray(raw)) {
    return { ok: false, error: 'catalog.savingsPots must be an array.' };
  }
  if (raw.length > MAX_CATALOG_SAVINGS_POTS) {
    return {
      ok: false,
      error: `catalog.savingsPots exceeds maximum of ${MAX_CATALOG_SAVINGS_POTS}.`,
    };
  }
  const seen = new Set<string>();
  const result: CatalogSavingsPot[] = [];
  for (const entry of raw) {
    if (!isPlainObject(entry)) {
      return { ok: false, error: 'Each savings pot in catalog.savingsPots must be an object.' };
    }
    const extraKey = hasOnlyAllowedKeys(entry, ALLOWED_POT_KEYS);
    if (extraKey) {
      return { ok: false, error: `Unexpected field in catalog.savingsPots: ${extraKey}.` };
    }
    const id = readCleanString(entry.id, MAX_ID_LENGTH);
    const name = readCleanString(entry.name, MAX_LABEL_LENGTH);
    const currencyCode = normalizeIsoCurrency(entry.currencyCode);
    if (!id || !name || !currencyCode) {
      return { ok: false, error: 'Invalid savings pot metadata in catalog.savingsPots.' };
    }
    if (seen.has(id)) {
      return { ok: false, error: 'Duplicate savings pot ID in catalog.savingsPots.' };
    }
    seen.add(id);
    result.push({ id, name, currencyCode });
  }
  return { ok: true, value: result };
}

/**
 * Validates incoming parse request strictly against an allow-list schema.
 * Rejects extra fields (balances, emails, history, arbitrary execution commands).
 */
export function validateParseRequest(raw: unknown): ValidationOutcome<ParseMoneyRequest> {
  if (!isPlainObject(raw)) {
    return { ok: false, error: 'Request body must be a JSON object.' };
  }
  const extraTopKey = hasOnlyAllowedKeys(raw, ALLOWED_TOP_LEVEL_KEYS);
  if (extraTopKey) {
    return { ok: false, error: `Unexpected request field: ${extraTopKey}.` };
  }

  if (typeof raw.message !== 'string') {
    return { ok: false, error: 'message must be a string.' };
  }
  const message = raw.message.trim();
  if (!message) {
    return { ok: false, error: 'message cannot be empty.' };
  }
  if (message.length > MAX_MESSAGE_LENGTH) {
    return {
      ok: false,
      error: `message exceeds maximum length of ${MAX_MESSAGE_LENGTH} characters.`,
    };
  }

  if (!isValidISODateString(raw.localDate)) {
    return { ok: false, error: 'localDate must be a valid YYYY-MM-DD date.' };
  }

  if (!isValidTimeZone(raw.timezone)) {
    return { ok: false, error: 'timezone must be a valid IANA timezone identifier.' };
  }
  const timezone = raw.timezone.trim();

  let currencyCode: string | undefined;
  if (raw.currencyCode !== undefined && raw.currencyCode !== null) {
    const normalized = normalizeIsoCurrency(raw.currencyCode);
    if (!normalized) {
      return { ok: false, error: 'currencyCode must be a valid 3-letter ISO currency code.' };
    }
    currencyCode = normalized;
  }

  if (!isPlainObject(raw.catalog)) {
    return { ok: false, error: 'catalog must be an object.' };
  }
  const extraCatalogKey = hasOnlyAllowedKeys(raw.catalog, ALLOWED_CATALOG_KEYS);
  if (extraCatalogKey) {
    return { ok: false, error: `Unexpected catalog field: ${extraCatalogKey}.` };
  }

  const accounts = validateCatalogAccounts(raw.catalog.accounts);
  if (!accounts.ok) return accounts;
  const categories = validateCatalogCategories(raw.catalog.categories);
  if (!categories.ok) return categories;
  const paymentMethods = validateCatalogPaymentMethods(raw.catalog.paymentMethods);
  if (!paymentMethods.ok) return paymentMethods;
  const savingsPots = validateCatalogSavingsPots(raw.catalog.savingsPots);
  if (!savingsPots.ok) return savingsPots;

  return {
    ok: true,
    value: {
      message,
      localDate: raw.localDate,
      timezone,
      ...(currencyCode ? { currencyCode } : {}),
      catalog: {
        accounts: accounts.value,
        categories: categories.value,
        paymentMethods: paymentMethods.value,
        savingsPots: savingsPots.value,
      },
    },
  };
}

/**
 * Validates and sanitizes raw JSON text returned by Gemini against schema rules,
 * the caller's catalog, and BinRo's financial rules. Never trusts model IDs blindly.
 */
export function validateAndNormalizeModelOutput(
  rawText: string,
  request: ParseMoneyRequest,
): ValidationOutcome<ParseMoneyResponse> {
  if (typeof rawText !== 'string' || !rawText.trim()) {
    return { ok: false, error: 'Model returned an empty response.' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false, error: 'Model returned malformed JSON.' };
  }

  if (!isPlainObject(parsed)) {
    return { ok: false, error: 'Model response must be a JSON object.' };
  }

  if (typeof parsed.status !== 'string' || !ALLOWED_STATUS_SET.has(parsed.status)) {
    return { ok: false, error: 'Model response contains an invalid status.' };
  }

  if (typeof parsed.summary !== 'string') {
    return { ok: false, error: 'Model response is missing a valid summary.' };
  }

  if (!Array.isArray(parsed.items)) {
    return { ok: false, error: 'Model response items must be an array.' };
  }

  if (!Array.isArray(parsed.clarificationQuestions)) {
    return { ok: false, error: 'Model response clarificationQuestions must be an array.' };
  }

  const clarificationQuestions: string[] = [];
  for (const question of parsed.clarificationQuestions) {
    if (typeof question !== 'string') {
      return { ok: false, error: 'Model clarification questions must be strings.' };
    }
    const clean = clampOptionalString(question, 240);
    if (clean && clarificationQuestions.length < MAX_CLARIFICATION_QUESTIONS) {
      pushUnique(clarificationQuestions, clean);
    }
  }

  const addQuestion = (question: string) => {
    if (clarificationQuestions.length < MAX_CLARIFICATION_QUESTIONS) {
      pushUnique(clarificationQuestions, question);
    }
  };

  // Never silently truncate, discard, or partially accept an oversized batch.
  if (
    parsed.status === 'batch_limit_exceeded' ||
    parsed.items.length > MAX_PARSED_ITEMS
  ) {
    const hasSplitGuidance = clarificationQuestions.some((q) => {
      const lower = q.toLowerCase();
      return lower.includes('split') || lower.includes(String(MAX_PARSED_ITEMS));
    });
    if (!hasSplitGuidance) {
      addQuestion(BATCH_LIMIT_EXCEEDED_QUESTION);
    }
    return {
      ok: true,
      value: {
        status: 'batch_limit_exceeded',
        summary: BATCH_LIMIT_EXCEEDED_MESSAGE,
        items: [],
        clarificationQuestions,
      },
    };
  }

  const accountById = new Map(request.catalog.accounts.map((a) => [a.id, a]));
  const categoryById = new Map(request.catalog.categories.map((c) => [c.id, c]));
  const pmById = new Map(request.catalog.paymentMethods.map((pm) => [pm.id, pm]));
  const potById = new Map(request.catalog.savingsPots.map((pot) => [pot.id, pot]));

  const items: ProposedMoneyItem[] = [];

  for (let i = 0; i < parsed.items.length; i += 1) {
    const rawItem = parsed.items[i];
    if (!isPlainObject(rawItem)) {
      return { ok: false, error: `Model item at index ${i} must be an object.` };
    }

    if (typeof rawItem.operation !== 'string' || !ALLOWED_OPERATION_SET.has(rawItem.operation)) {
      return { ok: false, error: `Unsupported operation type at index ${i}.` };
    }
    const operation = rawItem.operation as MoneyOperationType;

    const missingFields: string[] = [];
    if (Array.isArray(rawItem.missingFields)) {
      for (const field of rawItem.missingFields) {
        if (typeof field === 'string' && field.trim()) {
          pushUnique(missingFields, field.trim().slice(0, 64));
        }
      }
    }

    let confidence: ConfidenceLevel =
      typeof rawItem.confidence === 'string' && ALLOWED_CONFIDENCE_SET.has(rawItem.confidence)
        ? (rawItem.confidence as ConfidenceLevel)
        : 'low';
    const ambiguityReason = clampOptionalString(rawItem.ambiguityReason, 240);
    const title = clampOptionalString(rawItem.title, MAX_TITLE_LENGTH);
    const note = clampOptionalString(rawItem.note, MAX_NOTE_LENGTH);
    const unresolvedCategoryName = clampOptionalString(
      rawItem.unresolvedCategoryName,
      MAX_LABEL_LENGTH,
    );
    const explicitSavingsPotRequested = rawItem.explicitSavingsPotRequested === true;

    const downgrade = (reasonQuestion?: string, field?: string) => {
      confidence = 'low';
      if (field) pushUnique(missingFields, field);
      if (reasonQuestion) addQuestion(reasonQuestion);
    };

    const itemLabel = title ? `"${title}"` : `item ${i + 1}`;

    // Validate amount strictly as a positive decimal string (never float math).
    let amount: string | null = null;
    if (rawItem.amount === null || rawItem.amount === undefined) {
      downgrade(`What is the amount for ${itemLabel}?`, 'amount');
    } else if (isValidPositiveDecimalAmount(rawItem.amount)) {
      amount = rawItem.amount.trim();
    } else {
      downgrade(
        `Could not verify the amount for ${itemLabel}. Please enter a positive amount.`,
        'amount',
      );
    }

    // Validate currency code.
    let currencyCode: string | null = null;
    if (rawItem.currencyCode === null || rawItem.currencyCode === undefined) {
      currencyCode = request.currencyCode ?? null;
    } else {
      const normalized = normalizeIsoCurrency(rawItem.currencyCode);
      if (normalized) {
        currencyCode = normalized;
      } else {
        currencyCode = null;
        downgrade(`Which currency should be used for ${itemLabel}?`, 'currencyCode');
      }
    }

    // Validate strict YYYY-MM-DD date; never silently replace invalid/ambiguous date with localDate.
    let date: string | null = null;
    if (rawItem.date === null || rawItem.date === undefined) {
      downgrade(`What date should be used for ${itemLabel}?`, 'date');
    } else if (isValidISODateString(rawItem.date)) {
      date = rawItem.date;
    } else {
      downgrade(`Please provide a valid YYYY-MM-DD date for ${itemLabel}.`, 'date');
    }

    let categoryId: string | null = null;
    let sourceAccountId: string | null = null;
    let destinationAccountId: string | null = null;
    let paymentMethodId: string | null = null;
    let savingsPotId: string | null = null;

    const rawCategoryId = readCleanString(rawItem.categoryId, MAX_ID_LENGTH);
    const rawSourceId = readCleanString(rawItem.sourceAccountId, MAX_ID_LENGTH);
    const rawDestId = readCleanString(rawItem.destinationAccountId, MAX_ID_LENGTH);
    const rawPmId = readCleanString(rawItem.paymentMethodId, MAX_ID_LENGTH);
    const rawPotId = readCleanString(rawItem.savingsPotId, MAX_ID_LENGTH);

    // Helper checks currency compatibility without performing currency conversion.
    const resolveAccount = (
      id: string | null,
      fieldName: 'sourceAccountId' | 'destinationAccountId',
      opts: { allowCreditCard: boolean; requireCreditCard?: boolean; label: string },
    ): CatalogAccount | null => {
      if (!id) {
        downgrade(`Which ${opts.label} should be used for ${itemLabel}?`, fieldName);
        return null;
      }
      const account = accountById.get(id);
      if (!account) {
        downgrade(
          `The referenced ${opts.label} for ${itemLabel} was not found. Please pick an active account.`,
          fieldName,
        );
        return null;
      }
      if (opts.requireCreditCard && account.type !== 'credit_card') {
        downgrade(
          `Select a credit card account as the ${opts.label} for ${itemLabel}.`,
          fieldName,
        );
        return null;
      }
      if (!opts.allowCreditCard && account.type === 'credit_card') {
        downgrade(
          `A credit card cannot be used as the ${opts.label} for ${itemLabel}. Please choose a cash, bank, or wallet account.`,
          fieldName,
        );
        return null;
      }
      if (currencyCode && account.currencyCode !== currencyCode) {
        downgrade(
          `${opts.label.charAt(0).toUpperCase() + opts.label.slice(1)} currency (${account.currencyCode}) does not match ${currencyCode} for ${itemLabel}.`,
          fieldName,
        );
        return null;
      }
      if (!currencyCode) {
        currencyCode = account.currencyCode;
      }
      return account;
    };

    const resolveCategory = (expectedType: CategoryType) => {
      if (rawCategoryId) {
        const matched = categoryById.get(rawCategoryId);
        if (matched && matched.type === expectedType) {
          categoryId = matched.id;
        } else {
          downgrade(
            `Please choose a valid ${expectedType} category for ${itemLabel}.`,
            'categoryId',
          );
        }
      } else {
        downgrade(`Which ${expectedType} category fits ${itemLabel}?`, 'categoryId');
      }
    };

    const resolvePaymentMethod = () => {
      if (rawPmId) {
        const matched = pmById.get(rawPmId);
        if (matched) {
          paymentMethodId = matched.id;
        } else {
          downgrade(
            `The payment method for ${itemLabel} was not found. Please choose an active payment method.`,
            'paymentMethodId',
          );
        }
      }
    };

    const resolveSavingsPot = (required: boolean, sourceAccount?: CatalogAccount | null) => {
      if (!rawPotId) {
        if (required) {
          downgrade(`Which savings pot should be used for ${itemLabel}?`, 'savingsPotId');
        }
        return;
      }
      if (!required && !explicitSavingsPotRequested) {
        // Never attach a savings pot to an expense unless explicitly requested.
        addQuestion(
          `Confirm whether ${itemLabel} should be paid from a savings pot.`,
        );
        confidence = 'low';
        return;
      }
      if (sourceAccount && sourceAccount.type === 'credit_card') {
        downgrade(
          `Savings pots cannot fund credit card expenses (${itemLabel}). Choose a non-card account or pay without a pot.`,
          'savingsPotId',
        );
        return;
      }
      const pot = potById.get(rawPotId);
      if (!pot) {
        downgrade(
          `The referenced savings pot for ${itemLabel} was not found. Please choose an active pot.`,
          'savingsPotId',
        );
        return;
      }
      if (currencyCode && pot.currencyCode !== currencyCode) {
        downgrade(
          `Savings pot currency (${pot.currencyCode}) does not match ${currencyCode} for ${itemLabel}.`,
          'savingsPotId',
        );
        return;
      }
      if (!currencyCode) {
        currencyCode = pot.currencyCode;
      }
      savingsPotId = pot.id;
    };

    if (operation === 'expense') {
      resolveCategory('expense');
      const src = resolveAccount(rawSourceId, 'sourceAccountId', {
        allowCreditCard: true,
        label: 'account',
      });
      sourceAccountId = src?.id ?? null;
      resolvePaymentMethod();
      resolveSavingsPot(false, src);
    } else if (operation === 'income') {
      resolveCategory('income');
      const dst = resolveAccount(rawDestId, 'destinationAccountId', {
        allowCreditCard: false,
        label: 'destination account',
      });
      destinationAccountId = dst?.id ?? null;
      resolvePaymentMethod();
      if (rawPotId) {
        downgrade(`Income cannot be linked directly to a savings pot (${itemLabel}).`);
      }
    } else if (operation === 'transfer') {
      const src = resolveAccount(rawSourceId, 'sourceAccountId', {
        allowCreditCard: false,
        label: 'source account',
      });
      const dst = resolveAccount(rawDestId, 'destinationAccountId', {
        allowCreditCard: false,
        label: 'destination account',
      });
      if (src && dst && src.id === dst.id) {
        sourceAccountId = src.id;
        destinationAccountId = null;
        downgrade(
          `Source and destination accounts must be different for transfer ${itemLabel}.`,
          'destinationAccountId',
        );
      } else {
        sourceAccountId = src?.id ?? null;
        destinationAccountId = dst?.id ?? null;
      }
    } else if (operation === 'credit_card_repayment') {
      const src = resolveAccount(rawSourceId, 'sourceAccountId', {
        allowCreditCard: false,
        label: 'source account',
      });
      const dst = resolveAccount(rawDestId, 'destinationAccountId', {
        allowCreditCard: true,
        requireCreditCard: true,
        label: 'credit card account',
      });
      sourceAccountId = src?.id ?? null;
      destinationAccountId = dst?.id ?? null;
    } else if (operation === 'pot_allocation') {
      const src = resolveAccount(rawSourceId, 'sourceAccountId', {
        allowCreditCard: false,
        label: 'source account',
      });
      sourceAccountId = src?.id ?? null;
      resolveSavingsPot(true, src);
    } else if (operation === 'pot_release') {
      const dst = resolveAccount(rawDestId, 'destinationAccountId', {
        allowCreditCard: false,
        label: 'destination account',
      });
      destinationAccountId = dst?.id ?? null;
      resolveSavingsPot(true, dst);
    }

    if (!currencyCode) {
      downgrade(`Which currency should be used for ${itemLabel}?`, 'currencyCode');
    }

    if (missingFields.length > 0 && confidence === 'high') {
      confidence = 'medium';
    }

    items.push({
      operation,
      amount,
      currencyCode,
      date,
      title,
      categoryId,
      unresolvedCategoryName,
      sourceAccountId,
      destinationAccountId,
      paymentMethodId,
      savingsPotId,
      note,
      missingFields,
      confidence,
      ambiguityReason,
    });
  }

  let status: ParserStatus = parsed.status as ParserStatus;
  if (items.length === 0 && clarificationQuestions.length === 0) {
    status = 'no_transactions';
  } else if (
    clarificationQuestions.length > 0 ||
    items.some((item) => item.missingFields.length > 0 || item.confidence === 'low')
  ) {
    status = 'needs_clarification';
  }

  const summary =
    clampOptionalString(parsed.summary, MAX_SUMMARY_LENGTH) ??
    (items.length === 0
      ? 'No financial entries could be identified.'
      : `Parsed ${items.length} proposed entr${items.length === 1 ? 'y' : 'ies'}.`);

  return {
    ok: true,
    value: {
      status,
      summary,
      items,
      clarificationQuestions,
    },
  };
}
