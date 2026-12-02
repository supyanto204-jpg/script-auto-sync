# AsyrofOTP — Pterodactyl Auto Sync Worker

This is a standalone Node.js process for a Pterodactyl server. It is not a Vercel Function and does not deploy to Vercel. It connects directly to the same PostgreSQL database used by the AsyrofOTP backend.

## Schedules
- Pending WijayaPay deposits: poll every 5 seconds using the deposit's `DEP...` reference ID.
- OTP polling cycle runs every 5 seconds, but each active OTP order is checked at most once per `orderPollIntervalMs` (default 15 seconds). Both `pending` and `received` orders are eligible; terminal orders are excluded. Failed requests also update the last-check timestamp so a failing provider is not hammered every cycle.
- OTP polling is sequential and oldest-check-first; reduce `batchSize` or increase `orderPollIntervalMs` if provider rate limits are strict.

## Provider connection and rate-limit handling
- Uses a persistent Undici connection pool per provider (keep-alive, low connection count, no request pipelining) and a stable, documented worker User-Agent. This is normal client behavior, not IP spoofing or bot-detection evasion.
- On HTTP 403, 429, 502, 503, or 504, the worker applies a provider-wide cooldown. It honors a valid `Retry-After` header (capped at 15 minutes), otherwise uses exponential backoff (also capped at 15 minutes). Polling for that provider is skipped during cooldown rather than repeatedly retrying every order.
- Optional `networking.localAddress` binds outbound connections to an IPv4 address already assigned to the VPS. Leave it empty unless the hosting provider has actually assigned that address to the server. This does not create or spoof an IP.
- For IP allowlisting, ask the API provider to allowlist the VPS public outbound IPv4. The local bind address and public NAT address may differ; confirm the actual egress IP with the VPS host.
- Do not add fake `X-Forwarded-For`, `X-Real-IP`, or similar headers. They do not change the TCP source IP and may violate provider rules.

## Automatic error reports
When a worker operation fails, the worker writes a separate JSON report to `logs/errors/error-<timestamp>-<id>.json` and appends it to `logs/errors/errors.jsonl`. Reports include the error name/message/stack, event context, and Node runtime metadata. Sensitive values such as credentials, database URLs, bearer tokens, signatures, and passwords are redacted. Reports are generated for OTP polling failures, deposit polling failures, poll-cycle failures, reconciliation failures, startup failures, uncaught exceptions, and unhandled promise rejections. Keep `logs/` on persistent storage and restrict access because reports can contain operational identifiers.

## Provider request logs
Every provider call logs a request record (method, sanitized URL/headers/body, provider, operation, order/reference ID), the complete response (HTTP status, duration, response headers, parsed body and raw body), and errors with stack traces. API keys, tokens, signatures, passwords and similar credential fields are redacted from request logs. Treat provider responses as sensitive because they may contain phone numbers and OTP messages; restrict access to Pterodactyl console logs and retention.
- Balance reconciliation: every 5 minutes.
- PostgreSQL advisory lock prevents two copies from running concurrently.

## Install on Pterodactyl
1. Select Node.js 18 or newer.
2. Upload/clone this repository into the server.
3. Copy `config.example.json` to `config.json`.
4. Fill PostgreSQL, provider, and Telegram notification credentials/endpoints.
5. Run `npm install`, then `npm run check` and `npm test`.
6. Startup command: `npm start`.

## Telegram success notifications
Set `notifications.telegramBotToken`, `notifications.otpChatId`, and `notifications.depositChatId`, or use `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHANNEL_OTP_ID`, and `TELEGRAM_CHANNEL_DEPOSIT_ID`. OTP and successful deposit messages use the rich-message format from the main AsyrofOTP backend. The worker sets `notified_at` only after Telegram confirms delivery and retries unsent notifications on later polling cycles.

## Provider configuration
- PREMIUM (SMSCode) must use `https://api.smscode.gg/v1` — do not use `https://smscode.gg` because that is the website host and may return the HTML login page with HTTP 200. The worker calls GET `/orders/{order_id}` with `Authorization: Bearer <API token>` and validates the JSON `{ success: true, data: ... }` envelope. Generate the API token from SMSCode Account Settings.
- EKONOMI uses Ditznesia server 6 internally; the website-facing server label is not changed. API key, status path, and server number are configurable.
- The current website code includes WijayaPay payment creation/webhook normalization but no verified polling-status URL in the checked source. Therefore `providers.wijayaPay.statusPath` must be filled from the merchant's official Cek Status API documentation. The worker intentionally does not guess that endpoint. Until configured, deposit polling logs a clear warning and webhook remains the authoritative path.

## Reconciliation safety
Default mode is `audit`: it reports discrepancies and never modifies balances. Formula is:

`opening balance + successful deposits.amount - non-refunded orders.price`

Set the correct opening balance for every account in `openingBalanceByUserId` before considering `mode: "apply"`. Manual adjustments or historical balance changes not represented in the deposits/orders ledger must be included in that opening balance. Do not enable apply mode until the audit output has been reviewed.

## Data and status compatibility
Order states use the exact backend strings: `pending`, `received`, `success`, `cancelled`, and `expired`. Transaction table status uses `success` or `failed` as in the backend. Deposit settlement credits only `deposits.amount`; an overpayment/QRIS unique amount is not added to user balance. The provider's payment reference is checked and amount must be at least the deposit principal.

