# Unified operations panel

This directory is reserved for the authenticated operations UI.

The UI should consume a server-side control adapter and display:
- Auto-sync worker status and last successful poll.
- WhatsApp JPM connection and runtime status.
- Sanitized recent logs and structured error report references.
- Configuration validation state (never secret values).
- Allowlisted start, stop, and restart actions with confirmation and audit logging.

No panel controls are active yet. Do not expose a public unauthenticated endpoint or arbitrary command execution. The panel should be implemented only after the server-side authorization and process-supervisor contract is in place.
