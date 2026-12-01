# TideHand Official Relay (Cloudflare Workers + Durable Objects)

Zero-knowledge WebSocket relay and pairing exchange running on Cloudflare Workers + Durable Objects (WebSocket Hibernation + DO SQLite). Wire-protocol 100% isomorphic with the open-source self-hostable Node/Docker kernel in `packages/remote-relay`.

## Key Properties

- **Zero external database**: Per-host sharded Durable Object SQLite stores only anonymous peer IDs, SHA-256 token hashes, and ephemeral (<= 5 min) pairing rows.
- **True WebSocket Hibernation**: Static keepalive `{"v":1,"kind":"ping"}` -> `{"v":1,"kind":"pong"}` is answered directly by Cloudflare's edge (`setWebSocketAutoResponse`) with zero DO wakeups and zero GB-s duration charges while idle.
- **Zero-lookup sharding**: Self-routing tokens (`th_h1.<b64u(hostId)>.<rand>`, `th_d1.<b64u(hostId)>.<rand>`) and pairing request IDs (`r1_<hex(hostId)>_<rand>`) route straight to `DO(hostId)` without KV/D1.

## Local Development & Verification

```bash
cd services/relay-cf
pnpm install
pnpm typecheck
pnpm test
pnpm dev
```

## Staging & Production Deployment

```bash
# 1. Authenticate Wrangler once (requires Cloudflare Workers Paid account)
pnpm wrangler login

# 2. Deploy staging and run hibernation smoke verification
pnpm deploy:staging

# 3. Gradual production rollout (10% -> 100%)
pnpm versions:upload
pnpm wrangler versions deploy <OLD_ID>@90 <NEW_ID>@10 --yes
pnpm deploy:prod

# 4. Instant rollback if needed
pnpm rollback
```
