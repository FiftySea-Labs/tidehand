# 2026-12-13 · Self-Hosted Bare IP:Port Auto-TLS SPKI Pinning & Optional Relay Access Secret

- Added bare `IP:port` domainless self-hosted relay support (`--auto-tls` / `TIDEHAND_RELAY_AUTO_TLS=1`) generating a persistent 10-year ECDSA P-256 self-signed TLS 1.3 certificate in pure Node.js with strict 256-bit SPKI SHA-256 pinning across Desktop (`PinnedTlsAgent`), iOS (`Network.framework` via `tidehand-pinned-transport` with zero `NSAllowsArbitraryLoads`), and Android (`OkHttp` scoped `X509TrustManager`).
- Added optional `--register-secret` / `TIDEHAND_RELAY_REGISTER_SECRET` anti-freeloading host registration gate (`POST /v1/hosts/register`, `x-tidehand-register-secret`, per-IP rate limiting, encrypted desktop `SecretVault` storage, zero impact on existing hosts or mobile QR pairing).
- Updated `resources/system-skills/tidehand-secrets-and-integrations/SKILL.md`, `src/main/capabilities/product-catalog.ts`, and `docs/self-hosted-relay.md` in sync.
