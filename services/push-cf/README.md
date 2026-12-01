# TideHand Sealed Push Gateway (`@tidehand/push-cf`)

Stateless, zero-knowledge push notification relay on Cloudflare Workers for Apple APNs (HTTP/2 ES256 JWT) and Android FCM (HTTP v1 OAuth2).

## Privacy & Security Invariants

- **Zero plaintext**: Rejects any request containing `title`, `body`, `text`, `message`, or `summary` with `400 PLAINTEXT_PUSH_REJECTED`.
- **Zero persistence**: No database, no KV, no R2, and `invocation_logs: false`.
- **Least privilege**: Linked to `tidehand-relay-cf` via Cloudflare Service Binding (`PUSH_GATEWAY`) so the relay Worker never touches Apple `.p8` or Firebase private keys.
- **Environment isolation**: Routes iOS `development` tokens to `api.sandbox.push.apple.com` and `production` tokens to `api.push.apple.com`, and reports `unregistered: true` on `410` / `BadDeviceToken` / `Unregistered` so the Mac host automatically prunes dead tokens.

## Required Secrets (via `wrangler secret put`, never committed)

```sh
# Staging
npx wrangler secret put APNS_KEY_P8 --env staging < ~/.tidehand-secrets/AuthKey_XXXXXXXXXX.p8
npx wrangler secret put APNS_KEY_ID --env staging
npx wrangler secret put APNS_TEAM_ID --env staging

# Production
npx wrangler secret put APNS_KEY_P8 --env='' < ~/.tidehand-secrets/AuthKey_XXXXXXXXXX.p8
npx wrangler secret put APNS_KEY_ID --env=''
npx wrangler secret put APNS_TEAM_ID --env=''
```

Optional secrets:

- `FCM_SERVICE_ACCOUNT_JSON`: Google Firebase service account JSON for Android FCM HTTP v1.
- `PUSH_GATEWAY_AUTH_TOKEN`: Bearer token required if invoking the custom domain directly (not needed for Cloudflare Service Binding).
