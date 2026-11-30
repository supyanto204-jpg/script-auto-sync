# Unified operations panel

A Node.js control plane using built-in modules. Run with `npm run panel`.

- Requires `OPS_PANEL_TOKEN` (at least 32 characters).
- Binds to `127.0.0.1` by default; use a protected HTTPS reverse proxy only if remote access is required.
- Exposes fixed start/stop/restart actions for the root worker and WhatsApp JPM process; no arbitrary shell or path execution.
- Shows service status, config-file presence, and recent in-memory logs.
- Writes administrative action records to `logs/ops-audit.jsonl`.

The panel manages only processes it starts itself. Stop existing standalone Pterodactyl processes before starting duplicates through the panel. The WhatsApp source import is not complete until its archive and installer are committed.
