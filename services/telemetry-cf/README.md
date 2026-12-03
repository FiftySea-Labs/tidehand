# TideHand Edge Telemetry Ingest (`services/telemetry-cf`)

Stateless Cloudflare Worker deployed at `telemetry.tidehand.app` (`telemetry-staging.tidehand.app` in staging) that receives strictly allowlisted anonymous telemetry batches from official TideHand Desktop and Mobile builds and writes them to Cloudflare Workers Analytics Engine.

## Privacy Guarantees

1. **Zero IP retention**: `cf-connecting-ip` is used solely in memory for Cloudflare rate limiting (`60 req / 60s`) and is never logged, forwarded, or written to Analytics Engine. Only the coarse 2-letter ISO country code (`request.cf?.country`, fallback `'XX'`) is retained.
2. **Invocation logs disabled**: `wrangler.jsonc` explicitly sets `observability.logs.invocation_logs: false`.
3. **Closed allowlist validation**: Every batch is rebuilt with `sanitizeTelemetryEnvelope()` from `@tidehand/telemetry`, enforcing `<= 64 KB` payload size, `<= 20` events per batch, closed enums, bounded numbers, and safe `domain/CODE` error references.

## Commands

```sh
npm test
npm run typecheck
npm run deploy:staging
npm run deploy:prod
```
