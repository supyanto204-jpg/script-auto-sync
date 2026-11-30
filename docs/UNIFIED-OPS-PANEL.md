# Unified AsyrofOTP Operations Panel

## Current branch scope
- Auto-sync remains the root worker; it is not duplicated.
- `panel/server.js` and `panel/index.html` provide an authenticated, allowlisted control plane.
- Panel actions are limited to fixed process start/stop/restart operations. It does not accept arbitrary shell commands or expose environment values.
- Panel binds to loopback by default and requires a bearer token of at least 32 characters.
- Recent child logs are held in memory; admin actions are appended to `logs/ops-audit.jsonl`.

## WhatsApp JPM integration
The uploaded ResBot JPM source was inspected and a patch was prepared to preserve its plugins while changing group exclusion to blacklist, setting a default minimum group size of 100, loading `config.json`, and allowing a configurable 15-second default delay. However, the archive has not yet been transferred into this branch. Do not treat WhatsApp runtime import as complete.

## Deployment safety
Keep configs, sessions, credentials, and logs out of Git. Run WhatsApp in development mode first. Stop old standalone processes before starting managed copies. No account rotation or parallel broadcast is implemented.
