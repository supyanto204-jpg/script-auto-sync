# Unified AsyrofOTP Operations Panel

## Objective

Evolve this repository into one operations workspace for the AsyrofOTP background worker and the WhatsApp JPM bot.

## Existing auto-sync service

The current repository remains the source of truth for the AsyrofOTP polling worker. Do not duplicate it into another repository. Preserve its existing polling, provider integrations, reconciliation, backups, diagnostics, and deployment configuration.

## Target architecture

- `services/auto-sync`: this repository's existing worker, deployed as a persistent Pterodactyl process.
- `services/whatsapp-jpm`: existing ResBot JPM application, to be imported without deleting or renaming existing commands.
- `panel/`: unified admin interface for service health, logs, configuration validation, and controlled process actions.
- Server-side control adapter: authenticated allowlisted operations between the panel and Pterodactyl/process supervisor.

The panel must not run long-lived workers inside Vercel request handlers. The worker and WhatsApp Web socket remain separate persistent processes.

## Panel control-plane contract

The future adapter should expose only:
- Read service status, uptime, last heartbeat, and recent sanitized logs.
- Start, stop, and restart a named service.
- Validate configuration without returning secret values.
- Record an audit event for each administrative action.

All authorization must be enforced server-side. Do not expose arbitrary shell execution, unrestricted environment-variable reads, raw credentials, session files, or direct browser-to-database access.

## WhatsApp JPM compatibility requirements

- Preserve all existing features and command behavior, including `jpm`, `jpmtag`, `autojpm`, `autoreply`, `pushkontak`, `listgc`, `menu`, `ping`, and `resetdata`, plus any other commands found in the original source.
- Settings belong in `config.json`.
- Group exclusion uses a blacklist; do not introduce a group whitelist.
- Keep conservative send pacing and respect WhatsApp platform limits.
- Do not implement account rotation or concurrent sending as a means to evade limits or multiply broadcast reach.
- Keep WhatsApp authentication/session material out of Git.

## Import status and next step

The original ResBot JPM ZIP is required to import its real source faithfully. It was not available in the current repository-editing session, so no replacement bot implementation has been fabricated. Import the archive into `services/whatsapp-jpm` in a follow-up commit, retaining the original command modules and behavior.

## Merge/deployment caution

This PR establishes the integration plan and module boundary only. It does not claim that a finished panel UI, WhatsApp bot runtime, or process-control adapter is already implemented. Deploy existing auto-sync exactly as before until those components are implemented and tested.
