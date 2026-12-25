# `parse-money-message` Edge Function

Isolated backend parser for BinRo Finance's optional AI Money Assistant.

This endpoint interprets a natural-language money instruction against a minimal catalog of the caller's available financial options and returns structured proposed entries. It **never** creates, edits, or deletes transactions, transfers, balances, accounts, categories, or savings pots.

## Required Environment Secrets

Set these server-side only via Supabase CLI (never prefix with `EXPO_PUBLIC_`):

- `GEMINI_API_KEY` — Google Gemini API key.
- `GEMINI_MODEL` — Gemini model identifier (for example, `gemini-2.5-flash` or another supported model ID).

Optional server-side setting:

- `ALLOWED_ORIGINS` — Comma-separated list of allowed browser origins for CORS (omitted/empty means no `Access-Control-Allow-Origin` header is emitted).

Supabase automatically injects these runtime variables into Edge Functions:

- `SUPABASE_URL`
- `SUPABASE_ANON_KEY` (or `SUPABASE_PUBLISHABLE_KEY`)

## Authentication

Callers must pass a valid Supabase Auth user JWT in the `Authorization: Bearer <access_token>` header.

- Gateway verification is enabled in `supabase/config.toml` (`verify_jwt = true`).
- The handler also verifies the token server-side against `${SUPABASE_URL}/auth/v1/user` before calling Gemini.

## Request Example

```json
POST /functions/v1/parse-money-message
Authorization: Bearer <supabase-user-jwt>
Content-Type: application/json

{
  "message": "Spent 450 on groceries from HDFC Bank using UPI today",
  "localDate": "2026-12-24",
  "timezone": "Asia/Kolkata",
  "currencyCode": "INR",
  "catalog": {
    "accounts": [
      { "id": "acc-hdfc", "name": "HDFC Bank", "type": "bank", "currencyCode": "INR" }
    ],
    "categories": [
      { "id": "cat-food", "name": "Groceries", "type": "expense" }
    ],
    "paymentMethods": [
      { "id": "pm-upi", "name": "UPI" }
    ],
    "savingsPots": []
  }
}
```

Extra unexpected fields (balances, emails, history, execute flags) are rejected with HTTP `400`. Payloads over 64 KB are rejected with HTTP `413`.

## Response Example

```json
{
  "status": "parsed",
  "summary": "Parsed 1 proposed expense of 450 INR for Groceries.",
  "items": [
    {
      "operation": "expense",
      "amount": "450",
      "currencyCode": "INR",
      "date": "2026-12-24",
      "title": "Groceries",
      "categoryId": "cat-food",
      "unresolvedCategoryName": null,
      "sourceAccountId": "acc-hdfc",
      "destinationAccountId": null,
      "paymentMethodId": "pm-upi",
      "savingsPotId": null,
      "note": null,
      "missingFields": [],
      "confidence": "high",
      "ambiguityReason": null
    }
  ],
  "clarificationQuestions": []
}
```

Supported `operation` values: `expense`, `income`, `transfer`, `credit_card_repayment`, `pot_allocation`, `pot_release`.

## Manual Deployment & Secret Configuration

Do not commit secrets or pass them through `EXPO_PUBLIC_*` variables. Run manually when ready to deploy:

```bash
supabase secrets set GEMINI_API_KEY="your-gemini-api-key" GEMINI_MODEL="your-gemini-model-id"
supabase functions deploy parse-money-message
```

Optional CORS allow-list (only needed if calling from browser origins):

```bash
supabase secrets set ALLOWED_ORIGINS="https://your-app-origin.example"
```

## Limitations

- **Rate limiting:** This function does not enforce persistent per-user rate limiting across Edge Function isolates. No database table or migration was added in this stage. Configure upstream Gemini API quotas and add a shared-store rate limiter (such as a dedicated quota table or Redis/KV store) before wide production rollout.
- **No persistence or execution:** Responses are strictly proposals that must be reviewed and confirmed by the user in a future stage before saving via BinRo's existing financial repositories.
- **No currency conversion:** Account and savings pot currencies must match the item currency; mismatches are downgraded to `needs_clarification`.
