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
3. Enter your HTTPS relay URL (for example `https://relay.example.com`) or bare `<IP>:8443` address, click **Test**, and click **Save**.
4. **Already paired devices migrate automatically (no re-pairing required)**:
   - TideHand pre-warms the new relay (host registration + `/v1/peers/admit-batch` for all active paired devices) before cutting over; if the new relay is unreachable or misconfigured, the switch aborts cleanly without dropping existing connections.
   - Online phones and remote desktops receive an authenticated E2EE `relay.endpointUpdated` update and reconnect to the new relay automatically (devices currently connected over LAN/Tailscale/EasyTier update their stored relay silently without dropping the active session).
   - Offline devices on cellular networks automatically converge via a temporary **15-minute auto-closing migration bridge** on the previous relay (auto-closes as soon as all paired devices sync, can be stopped immediately from **Settings → Remote & Mobile**, and is strictly disabled when switching to **LAN only**), or on their next direct LAN/Tailscale/EasyTier handshake.
   - If an older mobile binary without `tidehand-pinned-transport` receives a self-signed `IP:port` (`spkiPin`) migration, it preserves its working connection and prompts the user to update the mobile app instead of locking itself out.
5. To pair additional devices, click **Connect new phone** and scan the QR code from the official TideHand iOS/Android app.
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

## Optional: Direct Connection Over Tailscale / EasyTier / WireGuard / Public IPv6 (Zero Relay Traffic)

If both your Mac Host and your phone/second computer already belong to the same **Tailscale**, **Headscale**, **EasyTier**, **WireGuard**, or **ZeroTier** virtual LAN, TideHand can connect directly over your overlay network while still enforcing TideHand's inner `X25519 + Ed25519 + AES-256-GCM` end-to-end encryption:

1. On your Mac Host, open **Settings → Remote & Mobile** and ensure **Virtual LAN direct (Tailscale / EasyTier / WireGuard)** is enabled (on by default for owner devices; never shared with non-owner family/guest ACL devices).
2. TideHand automatically detects Tailscale MagicDNS (`*.ts.net`), **EasyTier** virtual RFC 1918 interfaces/CLI (`easytier-cli -o json node`), and virtual LAN interfaces (`100.64.0.0/10`, `wg*`, `zt*`, `easytier*`, Tailscale IPv6). The host direct listener binds dual-stack (`::`, falling back to `0.0.0.0` if IPv6 is disabled) so both IPv4 and IPv6 direct peers work on the same port.
3. **iOS ATS behavior**: Apple App Transport Security treats raw `100.64.0.0/10` and raw public IPv6 addresses as non-local over plaintext `ws://`, whereas RFC 1918 addresses (such as **EasyTier** `10.x.x.x`), Tailscale MagicDNS (`*.ts.net`), Tailscale IPv6 ULA (`fd7a:115c:a1e0::/48`), and any `wss://` domain work cleanly on iOS.
4. **Opt-in Public IPv6 direct**: In **Settings → Remote & Mobile**, owner devices can explicitly opt in to **Public IPv6 direct** if the home router permits inbound IPv6 to the host port. Android and Desktop clients dial public IPv6 directly; on iOS, pair public IPv6 with a `wss://` reverse proxy in **Custom direct endpoints**.
5. When paired in **LAN only** mode alongside Tailscale/EasyTier/WireGuard, off-network owner devices can still reach your Mac directly with **strictly zero relay server requests**.

---

## Low-Latency Regional Self-Hosted Relay (Mainland China / Hong Kong Quick Start)

If you primarily connect from Mainland China and want consistently low latency (15–55 ms) without cross-border jitter or local proxy conflicts:

### Mode 1: Bare `IP:port` Without a Domain (Recommended for Unfiled Domestic VPS)

No domain name, no ICP domain filing, no Caddy, and no port 80/443 required. `--auto-tls` automatically generates and persists a 10-year ECDSA P-256 self-signed TLS 1.3 certificate under `/data`, and TideHand clients authenticate it via strict 256-bit **SPKI SHA-256 pinning** (iOS uses `Network.framework` with zero `NSAllowsArbitraryLoads`, Android uses scoped `OkHttp`, Desktop uses scoped Node TLS):

```bash
docker run -d \
  --name tidehand-relay \
  --restart unless-stopped \
  --read-only \
  --security-opt no-new-privileges:true \
  -p 8443:8443 \
  -v tidehand-relay-data:/data \
  -e TIDEHAND_RELAY_AUTO_TLS=1 \
  tidehand/tidehand-relay:latest
```

Optional **multi-user sharing & anti-freeloading access secret**: multiple friends or team members can safely share the same relay (all traffic is strictly isolated per `hostId` and end-to-end encrypted). Add `-e TIDEHAND_RELAY_REGISTER_SECRET=your-shared-secret` (or `auto` to generate and persist a hashed secret once on first boot) so only hosts who know the secret can register onto your relay (`POST /v1/hosts/register`). Mobile phones never need to enter the secret.

Inspect the startup fingerprint and one-line setup URI:

```bash
docker logs tidehand-relay
```

Then on TideHand Desktop (**Settings → Remote & Mobile → Custom relay**):

- Enter `<YOUR_VPS_IP>:8443` and click **Test** → compare the 16-character verification code (`XXXX-XXXX-XXXX-XXXX`) against `docker logs tidehand-relay` and click **Trust & Save**; OR paste the `th-relay://<IP>:8443#pin=...` setup URI directly.
- If your relay sets `TIDEHAND_RELAY_REGISTER_SECRET`, the optional **Access secret** field appears automatically and is stored strictly in your encrypted OS Keychain / secret vault (never in QR codes or SQLite).
- Scan the Desktop QR code from TideHand Mobile (iOS/Android): the QR code automatically carries `rp=<spki-pin>`, so mobile connects over pinned TLS 1.3 with zero manual setup.
- _Note_: Public inbound third-party webhooks (`POST /v1/wh/:token`) require a publicly trusted domain HTTPS certificate; core chat, approvals, files, and blind push all work natively in bare `IP:port` mode.

### Mode 2: Domain + Automatic HTTPS (Caddy / Let's Encrypt)

1. **Choose a lightweight VPS**:
   - **Hong Kong (China-optimized BGP)**: typically no ICP filing required, ~25–55 ms to Mainland China.
   - **Mainland China BGP**: ~10–30 ms domestic latency; binding a domain requires standard ICP filing for the server's domain (or use Mode 1 bare `IP:port` above).
2. **Deploy in 1 minute with automatic HTTPS (Caddy)**:

   ```bash
   # Optional: set TIDEHAND_RELAY_IMAGE and CADDY_IMAGE to your preferred container registry mirror if Docker Hub is slow.
   # Optional: set TIDEHAND_RELAY_HOST=:: to accept dual-stack IPv4/IPv6 directly when running without a reverse proxy.
   RELAY_DOMAIN=relay.yourdomain.com docker compose --profile tls up -d
   ```
3. **Switch TideHand Desktop to your relay**: open **Settings → Remote & Mobile → Custom self-hosted relay**, enter `https://relay.yourdomain.com`, click **Probe**, and save. New QR codes and 8-character short pairing codes automatically propagate your custom relay URL to mobile devices.
4. _Alternative zero-client-change IP TLS_: On VPS providers where port `80` or `443` is open without ICP blocking, you can also terminate a publicly trusted short-lived IP certificate (such as Let's Encrypt's 6-day `shortlived` IP profile via ACME `HTTP-01`/`TLS-ALPN-01`) on Caddy/Nginx and enter `https://<IP>:8443` without SPKI pinning.

---

## Advanced: Bring-Your-Own Reverse Proxy or Tunnel (`wss://` Custom Direct Endpoint)

If you already operate your own **Cloudflare Tunnel (`cloudflared`)**, **frp**, **Caddy**, or **Nginx** reverse proxy on a personal domain, you do not need any TideHand plugin or sidecar binary:

1. Point your tunnel or HTTPS reverse proxy upstream to your Mac Host's local direct listener (`http://127.0.0.1:49218`, or the port shown in **Settings → Remote & Mobile**).
2. Add `wss://mac.yourdomain.com` under **Settings → Remote & Mobile → Custom direct endpoints**.
3. TideHand automatically normalizes `https://` / `wss://` endpoints to `wss://<your-domain>/v1/lan` and enforces its mandatory inner `X25519 + Ed25519 + AES-256-GCM` handshake end to end.

---

## Support Boundary

- **Officially supported**: Official TideHand Desktop & Mobile binaries paired with either the official relay (`relay.tidehand.app`) or any wire-compatible self-hosted relay (`packages/remote-relay` / `services/relay-cf`).
- **Not officially supported in Phase 1**: Custom app store distribution pipelines, self-hosted APNs/FCM signing infrastructure, or disabling code-signing / RSA OTA signature checks inside official binaries.
