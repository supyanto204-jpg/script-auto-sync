# AsyrofOTP — Pterodactyl Auto Sync Worker

This is a standalone Node.js process for a Pterodactyl server. It is not a Vercel Function and does not deploy to Vercel. It connects directly to the same PostgreSQL database used by the AsyrofOTP backend.

## Schedules
- Pending OTP orders and pending deposits: poll every 5 seconds.
- Balance reconciliation: every 5 minutes.
- Database snapshot backup: at every local clock-hour boundary (00:00, 01:00, 02:00, ...), timezone defaults to Asia/Jakarta. It is not scheduled one hour after process start.
- PostgreSQL advisory lock prevents two copies from running concurrently.

## Install on Pterodactyl
1. Select Node.js 18 or newer.
2. Upload/clone this repository into the server.
3. Copy `config.example.json` to `config.json`.
4. Fill PostgreSQL and provider credentials/endpoints.
5. Run `npm install`, then `npm run check` and `npm test`.
6. Startup command: `npm start`.
7. Keep the `backups/` directory on persistent storage.

## Provider configuration
- Premium uses the website's `PREMIUM_BASE`, `API_SERVER_PREMIUM`, and GET `/orders/{order_id}` contract.
- EKONOMI uses Ditznesia server 6 internally; the website-facing server label is not changed. API key, status path, and server number are configurable.
- The current website code includes WijayaPay payment creation/webhook normalization but no verified polling-status URL in the checked source. Therefore `providers.wijayaPay.statusPath` must be filled from the merchant's official Cek Status API documentation. The worker intentionally does not guess that endpoint. Until configured, deposit polling logs a clear warning and webhook remains the authoritative path.

## Reconciliation safety
Default mode is `audit`: it reports discrepancies and never modifies balances. Formula is:

`opening balance + successful deposits.amount - non-refunded orders.price`

Set the correct opening balance for every account in `openingBalanceByUserId` before considering `mode: "apply"`. Manual adjustments or historical balance changes not represented in the deposits/orders ledger must be included in that opening balance. Do not enable apply mode until the audit output has been reviewed.

## Data and status compatibility
Order states use the exact backend strings: `pending`, `received`, `success`, `cancelled`, and `expired`. Transaction table status uses `success` or `failed` as in the backend. Deposit settlement credits only `deposits.amount`; an overpayment/QRIS unique amount is not added to user balance. The provider's payment reference is checked and amount must be at least the deposit principal.

## Backup
Backups include all tables in the PostgreSQL `public` schema using a repeatable-read, read-only snapshot. Files use the website-compatible ASYROF01 AES-256-GCM + gzip envelope and configured encryption key. Protect backups and encryption keys as production secrets.
