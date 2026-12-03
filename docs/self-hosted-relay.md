# Self-Hosted Relay Guide

TideHand is open source so anyone can audit the desktop app, mobile app, E2EE protocol, and relay server. In Phase 1, the only server component officially supported for self-hosting is the **zero-knowledge relay** — and any self-hosted relay plugs directly into the official TideHand Desktop and Mobile apps with zero account setup.

> **Security invariant**: Even if a self-hosted relay is compromised, it can never decrypt conversations, tool inputs, or attachments (`X25519 + AES-256-GCM` E2EE), nor can it forge a host identity or swap a pairing public key (out-of-band QR `hostPubKey` + `pairSecret` HMAC verification).

---

## Option A: Self-Host with Official Docker Hub Image (Recommended for VPS / Home NAS / Low-Latency Domestic Node)

`packages/remote-relay` is a single-process Node.js relay with zero external database dependencies. It stores only anonymous IDs and SHA-256 hashes of relay tokens in `/data`. Official multi-architecture (`linux/amd64` + `linux/arm64`) images are published on Docker Hub at [`tidehand/tidehand-relay`](https://hub.docker.com/r/tidehand/tidehand-relay) — deploying on a lightweight domestic or Hong Kong VPS (1 vCPU / 512 MB RAM is sufficient) requires **no source checkout and no build step**.

1. Prepare a domain with HTTPS (official iOS and Android apps require `https://` / `wss://` for any non-loopback relay).
2. Choose either **Docker Compose** (recommended, with optional built-in Caddy automatic HTTPS) or **single-command `docker run`**:

### A1. Docker Compose (Official Docker Hub Image)

Create `/opt/tidehand-relay/docker-compose.yml` (pin a version tag such as `tidehand/tidehand-relay:v0.1.0` in production, or use `:latest`):

```yaml
services:
  tidehand-relay:
    image: "${TIDEHAND_RELAY_IMAGE:-tidehand/tidehand-relay:latest}"
    container_name: tidehand-relay
    restart: unless-stopped
    read_only: true
    security_opt:
      - no-new-privileges:true
    stop_grace_period: 15s
    ports:
      - "${TIDEHAND_RELAY_BIND_ADDR:-127.0.0.1}:${TIDEHAND_RELAY_HOST_PORT:-8443}:8443"
    volumes:
      - relay-data:/data
    environment:
      TIDEHAND_RELAY_HOST: "0.0.0.0"
      TIDEHAND_RELAY_PORT: "8443"
      TIDEHAND_RELAY_DATA_DIR: "/data"

  caddy:
    image: caddy:2-alpine
    profiles: ["tls"]
    container_name: tidehand-relay-caddy
    restart: unless-stopped
    depends_on:
      tidehand-relay:
        condition: service_healthy
    ports:
      - "80:80"
      - "443:443"
    environment:
      RELAY_DOMAIN: "${RELAY_DOMAIN:?Set RELAY_DOMAIN=relay.yourdomain.com}"
    volumes:
      - ./Caddyfile:/etc/caddy/Caddyfile:ro
      - caddy-data:/data
      - caddy-config:/config

volumes:
  relay-data:
  caddy-data:
  caddy-config:
```

- **With built-in Caddy automatic HTTPS** (requires TCP ports `80` and `443`): save `Caddyfile` alongside `docker-compose.yml` and start with `--profile tls`:

```caddyfile
{$RELAY_DOMAIN} {
  encode zstd gzip
  reverse_proxy tidehand-relay:8443 {
    header_up Host {upstream_hostport}
    header_up X-Real-IP {remote_host}
    header_up X-Forwarded-Proto {scheme}
  }
}
```

```sh
RELAY_DOMAIN=relay.example.com docker compose --profile tls pull
RELAY_DOMAIN=relay.example.com docker compose --profile tls up -d
```

- **Behind an existing Caddy or Nginx on the same host** (binds `127.0.0.1:8443` by default):

```sh
docker compose pull
docker compose up -d
```

```caddyfile
relay.example.com {
  reverse_proxy 127.0.0.1:8443
}
```

### A2. Quick One-Command `docker run` (Behind Existing Caddy / Nginx)

```sh
docker run -d \
  --name tidehand-relay \
  --restart unless-stopped \
  --read-only \
  --security-opt no-new-privileges:true \
  --stop-timeout 15 \
  -p 127.0.0.1:8443:8443 \
  -v tidehand-relay-data:/data \
  tidehand/tidehand-relay:latest
```

> **Building locally from source (developers)**: Inside a cloned TideHand repository, run `cd packages/remote-relay && docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build`.

3. Verify health and protocol capabilities:

```sh
curl -fsS http://127.0.0.1:8443/v1/health
curl -fsS https://relay.example.com/v1/info
```

Expected response:

```json
{
  "ok": true,
  "product": "TideHand-Relay",
  "protocolVersion": 1,
  "capabilities": [
    "static-ping-v1",
    "admit-batch-v1",
    "register-proof-v1",
    "push-sealed-v1",
    "desktop-peer-v1",
    "webhook-ingress-v1"
  ],
  "onlinePeers": 0
}
```

4. **Seamless upgrade & rollback**: Paired peer hashes and relay config live in the persistent `/data` volume, so upgrading or rolling back never requires re-scanning QR codes:

```sh
# Pull latest (or update TIDEHAND_RELAY_IMAGE=tidehand/tidehand-relay:v0.1.0 in .env) and recreate:
docker compose pull && docker compose up -d
```

Available Docker Hub tags on [`tidehand/tidehand-relay`](https://hub.docker.com/r/tidehand/tidehand-relay): `latest`, `vX.Y.Z` / `X.Y.Z` (recommended for production pinning), `X.Y`, and `sha-<commit>`.

For full build, Docker Hub release, Cloudflare Workers deployment, backup, migration, and rollback procedures, see [Relay Build, Release & Ops SOP](relay-ops-sop.md).

---

## Option B: Self-Host on Cloudflare Workers + Durable Objects (Hibernation Mode)

You can deploy the exact same wire-compatible relay to your own Cloudflare Workers Paid account (`services/relay-cf`):

```sh
cd services/relay-cf
pnpm install --frozen-lockfile
# Update `routes` in wrangler.jsonc to your own domain
pnpm exec wrangler deploy
```

Because idle keepalive frames use exact static `{"v":1,"kind":"ping"}` / `{"v":1,"kind":"pong"}` auto-responses, Durable Objects hibernate with zero wakeup cost while idle.

---

## Connect the Official TideHand Desktop & Mobile Apps

1. On your Mac Host, open **Settings → Remote & Mobile**.
2. Switch **Connection path** to **Custom relay**.
3. Enter your HTTPS relay URL (for example `https://relay.example.com`), click **Test**, and click **Save**.
4. Click **Connect new phone** and scan the QR code from the official TideHand iOS/Android app.
   - Same-Wi-Fi traffic still connects directly over LAN (`_tidehand._tcp.local`, E2EE) whenever reachable.
   - Off-network traffic routes exclusively through your self-hosted relay and **never falls back** to `relay.tidehand.app`.

---

## Offline Push Notifications & Zero-Official-Traffic Switch

Apple APNs and Google FCM push credentials are cryptographically bound to the official TideHand Mobile App Bundle ID, so a self-hosted relay cannot talk directly to APNs for the official App Store app.

TideHand solves this cleanly in **Settings → Remote & Mobile** (under **Custom relay**):

- **Allow encrypted offline push via TideHand blind proxy (Default: ON)**:
  - 100% of chat messages, RPC calls, and file transfers stay on your self-hosted relay.
  - Only end-to-end encrypted (`HKDF-SHA256 + AES-256-GCM`) sealed wakeup envelopes signed by your Host's Ed25519 key are sent to `https://push.tidehand.app/v1/push/blind-dispatch`.
  - The stateless blind proxy strictly rejects any plaintext fields (`title`, `body`, `text`, `message`, `summary`), stores nothing, and forwards only ciphertext to APNs/FCM for on-device decryption.
- **Turn the toggle OFF (Strict Zero Official Network Requests)**:
  - Your Mac Host and paired phones make **strictly zero requests** to any `*.tidehand.app` domain.
  - For offline alerts, you can configure your own Feishu or Telegram bot channel in **Settings → Channels**, or inspect updates whenever you open the app.

---

## Public Inbound Webhooks (`webhook-ingress-v1`)

Self-hosted relays (`packages/remote-relay` and `services/relay-cf`) support the exact same public inbound webhook ingress protocol as the official relay:

- Public URLs follow `https://<your-relay-domain>/v1/wh/th_wh1_<hexHostId>_<secret>` and never touch `*.tidehand.app`.
- Signing secrets (`whsec_...`, GitHub/Stripe/Linear/Slack/Feishu/Custom HMAC secrets, Bearer/Header tokens) stay strictly in your Mac Host Vault; the relay seals inbound raw bytes and allowlisted headers in memory using your host's X25519 public key (`X25519 + HKDF-SHA256 + AES-256-GCM`) and never persists plaintext payloads to `/data`.
- While your Mac is online, deliveries flow over your existing outbound WSS connection with a short synchronous reply window (`<= 3.5s`), including live online verification challenges (Slack & Feishu `url_verification`). While asleep or offline, sealed ciphertexts are buffered up to 72 hours (`202 Accepted`) and drained automatically on reconnect.
- Host Owners on the mobile app can inspect webhook status, copy public URLs, pause/resume endpoints, or trigger emergency URL rotation (`webhook-remote-v1`); creating webhooks and editing signing secrets stay Desktop-only.

---

## Optional: Direct Connection Over Tailscale / WireGuard / Virtual LAN (Zero Relay Traffic)

If both your Mac Host and your phone/second computer already belong to the same **Tailscale**, **Headscale**, **WireGuard**, or **ZeroTier** virtual LAN, TideHand can connect directly over your overlay network while still enforcing TideHand's inner `X25519 + Ed25519 + AES-256-GCM` end-to-end encryption:

1. On your Mac Host, open **Settings → Remote & Mobile** and ensure **Virtual LAN direct (Tailscale / WireGuard)** is enabled (on by default for the Host Owner; never shared with non-owner family/guest ACL devices).
2. TideHand automatically detects Tailscale MagicDNS (`*.ts.net`) and virtual LAN interfaces (`100.64.0.0/10`, `wg*`, `zt*`). You can also add custom direct endpoints (such as a Tailscale Serve `wss://<host>.ts.net` URL or WireGuard `ip:port`) in **Custom direct endpoints**.
3. On iOS, Apple App Transport Security (ATS) treats raw `100.64.0.0/10` IP addresses as non-local, so TideHand iOS automatically prefers Tailscale MagicDNS (`*.ts.net`) or `wss://` endpoints.
4. When paired in **LAN only** mode alongside Tailscale/WireGuard, off-network owner devices can still reach your Mac directly with **strictly zero relay server requests**.

---

## Support Boundary

- **Officially supported**: Official TideHand Desktop & Mobile binaries paired with either the official relay (`relay.tidehand.app`) or any wire-compatible self-hosted relay (`packages/remote-relay` / `services/relay-cf`).
- **Not officially supported in Phase 1**: Custom app store distribution pipelines, self-hosted APNs/FCM signing infrastructure, or disabling code-signing / RSA OTA signature checks inside official binaries.
