# TideHand Mobile Updates Worker (`@tidehand/mobile-updates-worker`)

Zero-database, zero-egress-fee, read-only Expo Updates Protocol v1 server backed by a private Cloudflare R2 bucket.

## Security & Privacy Guarantees

- **No private key on the server**: Manifests and rollback directives are signed offline in CI (or on a self-hoster's trusted machine) using RSA-SHA256 (`rsa-v1_5-sha256`). Mobile binaries bundle only the public X.509 certificate and reject unsigned or tampered payloads.
- **No write routes**: The Worker only serves `GET`/`HEAD` requests for `/manifest`, `/assets/<sha256>`, and `/policy.json`.
- **Zero request-header logging**: `observability.logs.invocation_logs` is disabled in `wrangler.jsonc` so `EAS-Client-ID` and `Expo-Fatal-Error` headers are never persisted.
- **Keep the R2 bucket private**: Do not enable R2 public URLs; serve exclusively through this Worker.

## Routes

| Route                  | Purpose                                                                                                              | Cache TTL               |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------- | ----------------------- |
| `GET /manifest`        | Expo Updates Protocol v1 `multipart/mixed` signed manifest or `rollBackToEmbedded` directive (`204` when up to date) | Pointer 30s, Update 24h |
| `GET /assets/<sha256>` | Immutable content-addressed JS bundle or static asset                                                                | 1 year (`immutable`)    |
| `GET /policy.json`     | Optional static minimum-version & cold-update policy                                                                 | 30s                     |

## Self-Hosting Quickstart

1. Generate an RSA-2048/3072 signing keypair and X.509 certificate:

   ```bash
   npx tsx scripts/mobile-ota.ts keygen --out-dir ./ota-keys
   ```
2. Put `ota-cert.pem` in your mobile build via `TIDEHAND_MOBILE_OTA_CERT_PATH` and set `TIDEHAND_MOBILE_OTA_URL=https://updates.your-domain.com/manifest`.
3. Create a private R2 bucket (`wrangler r2 bucket create tidehand-mobile-updates`) and deploy:

   ```bash
   cd packages/mobile-updates-worker && npx wrangler deploy
   ```
4. Publish signed OTA updates with `scripts/mobile-ota.ts publish`.
