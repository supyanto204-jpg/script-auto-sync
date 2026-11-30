# WhatsApp JPM module

This is the target location for the existing ResBot JPM bot source.

The original ZIP archive was not available during this repository update. The runtime has therefore not been reconstructed or replaced with guessed code.

## Import requirements

1. Import the original source while preserving every existing plugin and command.
2. Keep current JPM/JPMTag/AutoJPM/AutoReply/PushKontak behavior intact.
3. Add configurable group blacklist support without introducing group whitelist requirements.
4. Put new operational settings in `config.json`.
5. Keep session databases, QR credentials, and secrets outside version control.
6. Use conservative pacing and respect WhatsApp platform limits.

See [the unified panel architecture](../../docs/UNIFIED-OPS-PANEL.md).
