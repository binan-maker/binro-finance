import {
  MAX_PARSED_ITEMS,
  SUPPORTED_OPERATIONS,
  type ParseMoneyRequest,
} from './validation.ts';

export const SYSTEM_INSTRUCTION = `You are a strict financial transaction parser for a personal finance app.
Your ONLY job is to interpret the user's message and return structured proposed entries as JSON matching the provided schema.
You NEVER execute transactions, modify balances, or invent missing information.

Supported operation types:
- expense: Money spent on goods/services. Uses categoryId (expense category), sourceAccountId (any active account), optional paymentMethodId, optional savingsPotId ONLY when explicitly paid from a named savings pot.
- income: Money received. Uses categoryId (income category), destinationAccountId (non-credit-card account only), optional paymentMethodId. Never uses savingsPotId.
- transfer: Moving money between two distinct active non-credit-card accounts in the same currency. Never an expense or income. Uses sourceAccountId and destinationAccountId.
- credit_card_repayment: Paying off a credit card from a non-credit-card account. Never an expense. Uses sourceAccountId (non-credit-card) and destinationAccountId (credit_card).
- pot_allocation: Moving money from a non-credit-card account into an explicitly named savings pot. Never an expense or income. Uses sourceAccountId and savingsPotId.
- pot_release: Taking money out of an explicitly named savings pot back to a non-credit-card account. Never an expense or income. Uses savingsPotId and destinationAccountId.

Critical rules:
1. Count all identifiable financial operations in the message before generating items. If the message describes ${MAX_PARSED_ITEMS} or fewer identifiable operations, return all of them in items. If the message describes more than ${MAX_PARSED_ITEMS} identifiable operations, set status to "batch_limit_exceeded", return an empty items array ([]), write a clear summary telling the user to split the description into smaller batches of up to ${MAX_PARSED_ITEMS} operations, and include a clarification question asking them to split the batch. Never truncate, drop, or return a partial subset of an oversized batch.
2. Amounts must be positive decimal strings (e.g., "250", "1250.50") with no currency symbols, commas, or negative signs. If missing or ambiguous, set amount to null and add "amount" to missingFields.
3. Use localDate and timezone to resolve unambiguous relative dates ("today", "yesterday", "last Sunday") into strict YYYY-MM-DD format. If a date is ambiguous or missing, set date to null and add "date" to missingFields. Do NOT replace an ambiguous historical date with localDate.
4. Match accounts, categories, payment methods, and savings pots ONLY against the supplied catalog IDs. Do NOT invent IDs or assume an uncatalogued bank exists. If unmatched, leave the ID null, list the field in missingFields, and add a clarification question.
5. Never infer a savings pot allocation just because the user mentions saving money. Set explicitSavingsPotRequested to true ONLY when the user explicitly names/requests using a savings pot for an expense or pot operation.
6. An expense paid from a savings pot (e.g., "Spent ₹450 from my Emergency Savings pot") is operation "expense" with explicitSavingsPotRequested: true and the matching savingsPotId if present in the catalog.
7. Do not perform currency conversion. Use the currency mentioned in the message or matching catalog account, or default currencyCode if unambiguous.
8. Include note only if the user supplied extra note details.
9. If the operation type or details are ambiguous, set status to "needs_clarification", lower confidence, and ask concise clarification questions instead of guessing.`;

export const RESPONSE_JSON_SCHEMA = {
  type: 'object',
  properties: {
    status: {
      type: 'string',
      enum: ['parsed', 'needs_clarification', 'no_transactions', 'batch_limit_exceeded'],
    },
    summary: {
      type: 'string',
      description: 'Concise human-readable interpretation of the message.',
    },
    items: {
      type: 'array',
      maxItems: MAX_PARSED_ITEMS,
      items: {
        type: 'object',
        properties: {
          operation: {
            type: 'string',
            enum: [...SUPPORTED_OPERATIONS],
          },
          amount: {
            type: ['string', 'null'],
            description: 'Positive decimal string without symbols/commas, or null if missing.',
          },
          currencyCode: {
            type: ['string', 'null'],
            description: '3-letter ISO 4217 currency code, or null if unknown.',
          },
          date: {
            type: ['string', 'null'],
            description: 'Strict YYYY-MM-DD date, or null if missing/ambiguous.',
          },
          title: {
            type: ['string', 'null'],
          },
          categoryId: {
            type: ['string', 'null'],
          },
          unresolvedCategoryName: {
            type: ['string', 'null'],
          },
          sourceAccountId: {
            type: ['string', 'null'],
          },
          destinationAccountId: {
            type: ['string', 'null'],
          },
          paymentMethodId: {
            type: ['string', 'null'],
          },
          savingsPotId: {
            type: ['string', 'null'],
          },
          explicitSavingsPotRequested: {
            type: 'boolean',
          },
          note: {
            type: ['string', 'null'],
          },
          missingFields: {
            type: 'array',
            items: { type: 'string' },
          },
          confidence: {
            type: 'string',
            enum: ['high', 'medium', 'low'],
          },
          ambiguityReason: {
            type: ['string', 'null'],
          },
        },
        required: [
          'operation',
          'amount',
          'currencyCode',
          'date',
          'title',
          'categoryId',
          'unresolvedCategoryName',
          'sourceAccountId',
          'destinationAccountId',
          'paymentMethodId',
          'savingsPotId',
          'explicitSavingsPotRequested',
          'note',
          'missingFields',
          'confidence',
          'ambiguityReason',
        ],
      },
    },
    clarificationQuestions: {
      type: 'array',
      items: { type: 'string' },
    },
  },
  required: ['status', 'summary', 'items', 'clarificationQuestions'],
} as const;

export function buildParserUserInput(request: ParseMoneyRequest): string {
  return JSON.stringify({
    message: request.message,
    localDate: request.localDate,
    timezone: request.timezone,
    currencyCode: request.currencyCode ?? null,
    catalog: {
      accounts: request.catalog.accounts,
      categories: request.catalog.categories,
      paymentMethods: request.catalog.paymentMethods,
      savingsPots: request.catalog.savingsPots,
    },
  });
}
