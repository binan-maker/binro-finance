import type { CurrencyConfig } from '@/constants/currencies';
import type {
  SyncConflictReasonCode,
  TaxType,
  TransactionTaxComponent,
  TransactionTaxInput,
  TransactionTaxSyncRecord,
  TaxConflictSnapshot,
} from '@/types/models';

import { parseMajorToMinor } from './money';

export const MAX_TAX_CUSTOM_NAME_LENGTH = 40;
export const MAX_TAX_CUSTOM_NAME_KEY_LENGTH = 80;

export const STANDARD_TAX_TYPES: readonly Exclude<TaxType, 'other'>[] = [
  'cgst',
  'sgst',
  'igst',
];

export const TAX_TYPE_OPTIONS: readonly { value: TaxType; label: string }[] = [
  { value: 'cgst', label: 'CGST' },
  { value: 'sgst', label: 'SGST' },
  { value: 'igst', label: 'IGST' },
  { value: 'other', label: 'Other' },
];

export const RESERVED_TAX_TYPE_KEYS: ReadonlySet<string> = new Set([
  'cgst',
  'sgst',
  'igst',
]);

export const TAX_TYPE_DISPLAY_LABELS: Readonly<Record<TaxType, string>> = {
  cgst: 'CGST',
  sgst: 'SGST',
  igst: 'IGST',
  other: 'Other',
};

/**
 * Canonical normalization for custom tax names ("Other").
 *
 * SQLite Unicode limitation:
 *   SQLite's built-in LOWER() only folds ASCII letters (A-Z -> a-z) and SQLite
 *   provides no built-in Unicode NFC normalization. Therefore this JS helper
 *   is the single canonical normalization boundary used before EVERY persistence
 *   path (repository writes, sync pull/push reconciliation, and backup restores).
 *   Unique indexes in SQLite and Postgres index the stored `custom_name_key`
 *   column directly with NO LOWER() expression so both engines agree.
 *   Direct SQL writes outside the application/sync layer bypass JS normalization.
 */
export function normalizeTaxCustomName(raw: string): string {
  return raw.normalize('NFC').replace(/\s+/g, ' ').trim();
}

/**
 * Builds the canonical locale-independent comparison key for a custom tax name.
 * Must always be recomputed before persistence — never trust incoming keys.
 */
export function buildTaxCustomNameKey(raw: string): string {
  return normalizeTaxCustomName(raw).toLowerCase();
}

export function getTaxComponentLabel(component: {
  taxType: TaxType;
  customName: string | null;
}): string {
  if (component.taxType === 'other') {
    const cleaned = component.customName ? normalizeTaxCustomName(component.customName) : '';
    return cleaned || 'Other';
  }
  return TAX_TYPE_DISPLAY_LABELS[component.taxType];
}

export interface NormalizedTaxComponentInput {
  id?: string;
  taxType: TaxType;
  customName: string | null;
  customNameKey: string | null;
  amountMinor: number;
  sortOrder: number;
}

export interface TaxValidationError {
  field?: 'type' | 'customName' | 'amount' | 'sum' | 'duplicate';
  rowIndex?: number;
  message: string;
}

export interface ValidateTaxComponentsResult {
  valid: boolean;
  error?: TaxValidationError;
  components: NormalizedTaxComponentInput[];
  totalTaxMinor: number;
}

export interface TaxFormDraftRow {
  localKey: string;
  id?: string;
  taxType: TaxType;
  customName: string;
  amountText: string;
}

/**
 * Validates and normalizes persisted/DTO tax component inputs against the
 * parent transaction total and type. Never adds tax to `totalMinor`.
 */
export function validateTaxComponents(params: {
  transactionType: string;
  totalMinor: number;
  components: readonly TransactionTaxInput[];
}): ValidateTaxComponentsResult {
  const { transactionType, totalMinor, components } = params;

  if (components.length === 0) {
    return { valid: true, components: [], totalTaxMinor: 0 };
  }

  if (transactionType !== 'income' && transactionType !== 'expense') {
    return {
      valid: false,
      error: {
        field: 'type',
        message: 'Tax details are only supported on income and expense transactions.',
      },
      components: [],
      totalTaxMinor: 0,
    };
  }

  if (!Number.isSafeInteger(totalMinor) || totalMinor <= 0) {
    return {
      valid: false,
      error: {
        field: 'sum',
        message: 'Enter a valid transaction total before adding tax details.',
      },
      components: [],
      totalTaxMinor: 0,
    };
  }

  const seenStandardTypes = new Set<string>();
  const seenCustomKeys = new Set<string>();
  const normalized: NormalizedTaxComponentInput[] = [];
  let totalTaxMinor = 0;

  for (let i = 0; i < components.length; i += 1) {
    const raw = components[i];
    const taxType = raw.taxType;
    if (
      taxType !== 'cgst' &&
      taxType !== 'sgst' &&
      taxType !== 'igst' &&
      taxType !== 'other'
    ) {
      return {
        valid: false,
        error: {
          field: 'type',
          rowIndex: i,
          message: 'Select a valid tax type (CGST, SGST, IGST, or Other).',
        },
        components: [],
        totalTaxMinor: 0,
      };
    }

    if (
      typeof raw.amountMinor !== 'number' ||
      !Number.isSafeInteger(raw.amountMinor) ||
      raw.amountMinor < 0
    ) {
      return {
        valid: false,
        error: {
          field: 'amount',
          rowIndex: i,
          message: 'Tax amounts must be valid non-negative values.',
        },
        components: [],
        totalTaxMinor: 0,
      };
    }

    let customName: string | null = null;
    let customNameKey: string | null = null;

    if (taxType === 'other') {
      const cleanedName = normalizeTaxCustomName(raw.customName ?? '');
      if (!cleanedName) {
        return {
          valid: false,
          error: {
            field: 'customName',
            rowIndex: i,
            message: 'Enter a name for the custom tax component.',
          },
          components: [],
          totalTaxMinor: 0,
        };
      }
      if (cleanedName.length > MAX_TAX_CUSTOM_NAME_LENGTH) {
        return {
          valid: false,
          error: {
            field: 'customName',
            rowIndex: i,
            message: `Custom tax name must be ${MAX_TAX_CUSTOM_NAME_LENGTH} characters or fewer.`,
          },
          components: [],
          totalTaxMinor: 0,
        };
      }
      const key = buildTaxCustomNameKey(cleanedName);
      if (key.length > MAX_TAX_CUSTOM_NAME_KEY_LENGTH) {
        return {
          valid: false,
          error: {
            field: 'customName',
            rowIndex: i,
            message: 'Custom tax name is too long after normalization.',
          },
          components: [],
          totalTaxMinor: 0,
        };
      }
      if (RESERVED_TAX_TYPE_KEYS.has(key)) {
        return {
          valid: false,
          error: {
            field: 'customName',
            rowIndex: i,
            message: `Use the "${cleanedName.toUpperCase()}" tax type option instead of Other.`,
          },
          components: [],
          totalTaxMinor: 0,
        };
      }
      if (seenCustomKeys.has(key)) {
        return {
          valid: false,
          error: {
            field: 'duplicate',
            rowIndex: i,
            message: `Duplicate custom tax name "${cleanedName}".`,
          },
          components: [],
          totalTaxMinor: 0,
        };
      }
      seenCustomKeys.add(key);
      customName = cleanedName;
      customNameKey = key;
    } else {
      if (seenStandardTypes.has(taxType)) {
        return {
          valid: false,
          error: {
            field: 'duplicate',
            rowIndex: i,
            message: `${TAX_TYPE_DISPLAY_LABELS[taxType]} is already added. Edit the existing row instead.`,
          },
          components: [],
          totalTaxMinor: 0,
        };
      }
      seenStandardTypes.add(taxType);
    }

    totalTaxMinor += raw.amountMinor;
    if (!Number.isSafeInteger(totalTaxMinor)) {
      return {
        valid: false,
        error: {
          field: 'sum',
          message: 'Combined tax amount exceeds safe numeric limits.',
        },
        components: [],
        totalTaxMinor: 0,
      };
    }

    normalized.push({
      id: raw.id,
      taxType,
      customName,
      customNameKey,
      amountMinor: raw.amountMinor,
      sortOrder: Number.isInteger(raw.sortOrder) && (raw.sortOrder ?? 0) >= 0
        ? (raw.sortOrder as number)
        : i,
    });
  }

  if (totalTaxMinor > totalMinor) {
    return {
      valid: false,
      error: {
        field: 'sum',
        message: 'Combined tax amount cannot exceed the transaction total.',
      },
      components: [],
      totalTaxMinor,
    };
  }

  return {
    valid: true,
    components: normalized,
    totalTaxMinor,
  };
}

/**
 * Parses and validates TransactionForm tax draft rows.
 * Blank rows (empty amount AND, for 'other', empty custom name) are omitted cleanly.
 */
export function parseAndValidateTaxDraftRows(params: {
  transactionType: string;
  totalMinor: number;
  currencyCode: string;
  rows: readonly TaxFormDraftRow[];
  catalog?: readonly CurrencyConfig[];
}): ValidateTaxComponentsResult {
  const parsed: TransactionTaxInput[] = [];

  for (let i = 0; i < params.rows.length; i += 1) {
    const row = params.rows[i];
    const trimmedAmount = row.amountText.trim();
    const trimmedName = row.customName.trim();

    // Omit completely blank rows (no amount entered, and for 'other' no name entered)
    if (!trimmedAmount && (row.taxType !== 'other' || !trimmedName)) {
      continue;
    }

    if (!trimmedAmount) {
      return {
        valid: false,
        error: {
          field: 'amount',
          rowIndex: i,
          message: `Enter a tax amount for ${row.taxType === 'other' ? trimmedName || 'custom tax' : TAX_TYPE_DISPLAY_LABELS[row.taxType]}.`,
        },
        components: [],
        totalTaxMinor: 0,
      };
    }

    const minor = parseMajorToMinor(trimmedAmount, params.currencyCode, params.catalog);
    if (minor === null || minor < 0) {
      return {
        valid: false,
        error: {
          field: 'amount',
          rowIndex: i,
          message: 'Enter a valid non-negative tax amount.',
        },
        components: [],
        totalTaxMinor: 0,
      };
    }

    parsed.push({
      id: row.id,
      taxType: row.taxType,
      customName: row.taxType === 'other' ? row.customName : null,
      amountMinor: minor,
      sortOrder: parsed.length,
    });
  }

  return validateTaxComponents({
    transactionType: params.transactionType,
    totalMinor: params.totalMinor,
    components: parsed,
  });
}

export interface TaxBreakdown {
  totalMinor: number;
  totalTaxMinor: number;
  baseAmountMinor: number;
  exceedsTotal: boolean;
}

/**
 * Computes the informational base + tax = total breakdown without changing `totalMinor`.
 */
export function computeTaxBreakdown(
  totalMinor: number,
  components: readonly Pick<TransactionTaxComponent, 'amountMinor'>[],
): TaxBreakdown {
  const totalTaxMinor = components.reduce(
    (sum, item) => sum + (Number.isSafeInteger(item.amountMinor) && item.amountMinor > 0 ? item.amountMinor : 0),
    0,
  );
  return {
    totalMinor,
    totalTaxMinor,
    baseAmountMinor: totalMinor - totalTaxMinor,
    exceedsTotal: totalTaxMinor > totalMinor,
  };
}

/**
 * Canonical JSON serialization with sorted object keys for deterministic hashing.
 */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${stableStringify(obj[key])}`)
    .join(',')}}`;
}

// Pure-TS FIPS 180-4 SHA-256 constants (works identically on Hermes, Web, Bun, and Node
// without importing native expo-crypto into pure database/util modules).
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

function utf8Bytes(input: string): Uint8Array {
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(input);
  }
  const out: number[] = [];
  for (let i = 0; i < input.length; i += 1) {
    let code = input.charCodeAt(i);
    if (code < 0x80) {
      out.push(code);
    } else if (code < 0x800) {
      out.push(0xc0 | (code >> 6), 0x80 | (code & 0x3f));
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < input.length) {
      const next = input.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + (((code & 0x3ff) << 10) | (next & 0x3ff));
        i += 1;
        out.push(
          0xf0 | (code >> 18),
          0x80 | ((code >> 12) & 0x3f),
          0x80 | ((code >> 6) & 0x3f),
          0x80 | (code & 0x3f),
        );
      } else {
        out.push(0xef, 0xbf, 0xbd);
      }
    } else {
      out.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 0x3f), 0x80 | (code & 0x3f));
    }
  }
  return Uint8Array.from(out);
}

/**
 * Collision-resistant SHA-256 hex digest (64 lowercase hex chars).
 * Works synchronously across React Native Hermes, Expo Web, Bun, and Node.
 */
export function sha256Hex(input: string): string {
  const bytes = utf8Bytes(input);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;

  const view = new DataView(padded.buffer);
  const highBits = Math.floor(bitLen / 0x100000000);
  const lowBits = bitLen >>> 0;
  view.setUint32(paddedLen - 8, highBits, false);
  view.setUint32(paddedLen - 4, lowBits, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i += 1) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return [h0, h1, h2, h3, h4, h5, h6, h7]
    .map((word) => word.toString(16).padStart(8, '0'))
    .join('');
}

export function computeConflictPayloadHash(snapshot: TaxConflictSnapshot): string {
  return sha256Hex(stableStringify(snapshot));
}

export function buildSyncConflictId(params: {
  direction: 'push_rejected' | 'pull_blocked';
  entityType: 'transaction_tax' | 'transaction';
  entityId: string;
  reasonCode: SyncConflictReasonCode;
  payloadHash: string;
}): string {
  return `${params.direction}:${params.entityType}:${params.entityId}:${params.reasonCode}:${params.payloadHash}`;
}

export function sortTaxComponentsForSnapshot(
  components: readonly TransactionTaxSyncRecord[],
): TransactionTaxSyncRecord[] {
  return [...components].sort((a, b) => {
    if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
    return a.id.localeCompare(b.id);
  });
}

export type TaxSyncErrorClassification =
  | { kind: 'missing_table' }
  | { kind: 'snapshot_mismatch' }
  | { kind: 'transient' }
  | { kind: 'permanent_conflict'; reasonCode: SyncConflictReasonCode };

export function classifyTaxSyncError(error: {
  code?: string | null;
  status?: number | null;
  message?: string | null;
}): TaxSyncErrorClassification {
  const code = (error.code ?? '').trim().toUpperCase();
  const message = (error.message ?? '').trim();
  const lower = message.toLowerCase();
  const status = typeof error.status === 'number' ? error.status : null;

  // Missing remote table or RPC function (Supabase migration 012 not deployed yet) -> defer silently
  if (
    code === '42P01' ||
    code === 'PGRST205' ||
    code === '42883' ||
    code === 'PGRST202' ||
    lower.includes('could not find the table') ||
    lower.includes('could not find the function') ||
    (lower.includes('transaction_taxes') && lower.includes('does not exist')) ||
    (lower.includes('replace_transaction_taxes') && lower.includes('does not exist'))
  ) {
    return { kind: 'missing_table' };
  }

  // Optimistic concurrency snapshot mismatch from replace_transaction_taxes -> pull/merge/reconcile
  if (lower.includes('tax_snapshot_mismatch')) {
    return { kind: 'snapshot_mismatch' };
  }

  // Transient transport / auth / server / lock contention errors -> retry with backoff
  if (
    code === '40001' ||
    code === '40P01' ||
    code === '55P03' ||
    code === 'PGRST301' ||
    status === 401 ||
    status === 408 ||
    status === 429 ||
    (status !== null && status >= 500) ||
    lower.includes('network') ||
    lower.includes('fetch failed') ||
    lower.includes('timeout') ||
    lower.includes('timed out') ||
    lower.includes('offline') ||
    lower.includes('jwt expired') ||
    lower.includes('rate limit')
  ) {
    return { kind: 'transient' };
  }

  // Permanent constraint / domain trigger failures
  if (code === '23505' || lower.includes('duplicate key')) {
    if (lower.includes('custom_name_key') || lower.includes('custom')) {
      return { kind: 'permanent_conflict', reasonCode: 'tax_duplicate_custom_name' };
    }
    return { kind: 'permanent_conflict', reasonCode: 'tax_duplicate_standard' };
  }

  if (code === '23514' || lower.includes('check constraint')) {
    if (lower.includes('custom_name') || lower.includes('reserved')) {
      return { kind: 'permanent_conflict', reasonCode: 'tax_custom_name_invalid' };
    }
    return { kind: 'permanent_conflict', reasonCode: 'tax_parent_inactive_or_invalid_type' };
  }

  if (code === 'P0001' || lower.includes('combined tax') || lower.includes('tax')) {
    if (
      lower.includes('exceed') ||
      lower.includes('cannot reduce transaction total below') ||
      lower.includes('sum')
    ) {
      return { kind: 'permanent_conflict', reasonCode: 'tax_sum_exceeds_total' };
    }
    if (
      lower.includes('custom tax name') ||
      lower.includes('reserved tax type') ||
      lower.includes('custom_name_key')
    ) {
      return { kind: 'permanent_conflict', reasonCode: 'tax_custom_name_invalid' };
    }
    if (
      lower.includes('inactive') ||
      lower.includes('deleted') ||
      lower.includes('unsupported transaction type') ||
      lower.includes('income and expense') ||
      lower.includes('cannot change transaction type')
    ) {
      return {
        kind: 'permanent_conflict',
        reasonCode: 'tax_parent_inactive_or_invalid_type',
      };
    }
  }

  // Default to transient so unknown server glitches never discard/freeze user edits prematurely
  return { kind: 'transient' };
}
