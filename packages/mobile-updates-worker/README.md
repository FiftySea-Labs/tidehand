# TideHand Updates Worker (`@tidehand/mobile-updates-worker`)

Zero-database, zero-egress-fee, read-only Cloudflare Worker serving TideHand Mobile Expo OTA updates, Mobile cold-update policy, Desktop auto-update feeds/blockmaps/installers, and Android direct APKs from a single private Cloudflare R2 bucket (`tidehand-mobile-updates` at `ota.tidehand.app`).

## Security & Privacy Guarantees

- **No private key on the server**: Mobile OTA manifests/rollbacks are signed offline using RSA-SHA256 (`rsa-v1_5-sha256`); Desktop installers are signed/notarized offline by Developer ID / Authenticode; Android APKs are verified by SHA-256 and signing certificate on device.
- **No write routes**: The Worker only serves `GET`/`HEAD` requests for `/manifest`, `/assets/<sha256>`, `/policy.json`, `/desktop/<file>`, `/android/<file>`, and `/healthz`.
- **Strict prefix & filename isolation**: Desktop artifacts read exclusively from `desktop/<file>` and Android production APKs read exclusively from `android/<file>` (excluding debug/unsigned APKs and traversal paths), keeping existing mobile OTA keys (`pointers/`, `updates/`, `assets/`, `policy.json`) isolated.
- **Zero request-header logging**: `observability.logs.invocation_logs` is disabled in `wrangler.jsonc` so `EAS-Client-ID` and `Expo-Fatal-Error` headers are never persisted.
- **Keep the R2 bucket private**: Do not enable R2 public URLs; serve exclusively through this Worker.

## Routes

| Route                  | R2 Prefix / Source                                                                                                     | Cache TTL                                 |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| `GET /manifest`        | `pointers/*`, `updates/*` — Expo Updates Protocol v1 `multipart/mixed` signed manifest or `rollBackToEmbedded` (`204`) | Pointer 30s, Update 24h                   |
| `GET /assets/<sha256>` | `assets/<sha256>` — Immutable content-addressed JS bundle or static asset                                              | 1 year (`immutable`)                      |
| `GET /policy.json`     | `policy.json` (R2 static override + dynamic GitHub Releases Android APK fallback)                                      | 300s (60s miss)                           |
| `GET /desktop/<file>`  | `desktop/<file>` — Desktop `latest-*.yml`, `releases-notes.json`, `.blockmap`, signed binaries (with HTTP `Range` 206) | 60s (manifests), 1 year `immutable` (bin) |
| `GET /android/<file>`  | `android/<file>` — Production direct-install `.apk` and `.apk.sha256` (with HTTP `Range` 206)                          | 1 year (`immutable`)                      |
| `GET /healthz`         | Health probe                                                                                                           | `no-store`                                |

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
