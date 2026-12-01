# Self-Hosted TideHand Server (VPS / Headless Linux) Guide

Run TideHand's BOT & Flow engine 24/7 on a Linux VPS or home server with **zero Electron / Xvfb overhead** and connect your official TideHand Mobile and Desktop apps **directly over HTTPS/WSS with zero relay server**.

> **Security invariant**: Even over a TLS reverse proxy, TideHand enforces its mandatory inner `X25519 + Ed25519 + AES-256-GCM` end-to-end encrypted handshake on every session, encrypts all stored API keys and identity keys at rest with AES-256-GCM (`master.key` `0600` or `TIDEHAND_MASTER_KEY`), and keeps its admin control plane strictly on an owner-only Unix socket (`control.sock`, `0600`).

---

## Option 1: Docker Compose + Caddy Automatic HTTPS (Recommended for Public VPS)

Requires a Linux VPS with Docker and a domain (`tidehand.example.com`) whose DNS A/AAAA record points to your server, with ports `80` and `443` open.

1. Start TideHand Server + Caddy:

```sh
cd deploy/server
TIDEHAND_DOMAIN=tidehand.example.com \
TIDEHAND_PUBLIC_URL=https://tidehand.example.com \
TIDEHAND_HOST_NAME="My VPS" \
docker compose --profile caddy up -d --build
```

2. Verify server health:

```sh
curl -fsS https://tidehand.example.com/v1/health
docker compose exec tidehand-server tidehand-server status
```

3. Pair your phone (displays a terminal QR code and prompts to verify the 6-digit code):

```sh
docker compose exec -it tidehand-server tidehand-server pair
```

Scan the QR code in TideHand Mobile (or paste the printed `tidehand://pair?...` link). Your phone pairs directly over `https://tidehand.example.com` and connects over `wss://tidehand.example.com/v1/lan` with **zero relay traffic** — including on 4G/5G cellular networks.

4. Add an AI model API key securely (passed via environment variable or stdin, never CLI argv):

```sh
OPENAI_API_KEY=sk-... docker compose exec -e OPENAI_API_KEY tidehand-server \
  tidehand-server models add-key --provider openai --api-key-env OPENAI_API_KEY
```

---

## Option 2: Bare Node.js 24 (systemd / Existing Nginx / Tailscale Serve)

1. Build the standalone headless bundle:

```sh
pnpm install --frozen-lockfile
pnpm run build:server
```

2. Start bound to loopback behind your existing Caddy, Nginx, or `tailscale serve`:

```sh
node out/server/cli.cjs start \
  --data-dir /var/lib/tidehand \
  --host 127.0.0.1 \
  --port 49218 \
  --public-url https://tidehand.example.com \
  --relay-mode lan_only \
  --trust-proxy
```

3. Pair a phone or desktop client from another shell:

```sh
node out/server/cli.cjs pair --data-dir /var/lib/tidehand
```

---

## Public IP Without a Domain (iOS ATS Note)

Apple iOS App Transport Security (ATS) blocks cleartext `http://` and `ws://` requests to public IP addresses. If your VPS has only a public IPv4 and no domain:

- **Option A (Recommended)**: Point a free subdomain or personal domain to the VPS and let Caddy obtain a Let's Encrypt TLS certificate automatically.
- **Option B (Tailscale)**: Install Tailscale on both your VPS and phone and set `--public-url https://<vps>.<tailnet>.ts.net` (via `tailscale serve 49218`).
- **Option C (IP Certificate)**: Configure Caddy/ACME with Let's Encrypt's short-lived IP certificate (`http-01` on port 80) and set `--public-url https://<your-public-ip>`.

---

## Offline Push Notifications vs Strict Zero Official Traffic

- **Default (`--push-mode disabled`)**: Strictly **zero requests** to any `*.tidehand.app` domain. Use Feishu/Telegram channels for offline notifications if desired.
- **Optional Sealed Offline Push (`--push-mode official_blind_proxy`)**: 100% of chat, RPC, and file traffic still goes directly between your phone and your VPS (zero relay); only end-to-end encrypted (`AES-256-GCM`) wakeup envelopes signed by your VPS Ed25519 key are dispatched through `https://push.tidehand.app/v1/push/blind-dispatch` so the official iOS/Android app can display lock-screen alerts.

---

## Useful CLI Commands

```sh
tidehand-server status                         # Health, direct URLs, active peers
tidehand-server pair                           # Print QR + interactive 6-digit approval
tidehand-server devices list                   # List paired phones/desktops
tidehand-server devices revoke <deviceId>      # Revoke a device immediately (4410)
tidehand-server models list                    # List configured model connections
tidehand-server direct set https://...         # Update direct URL / relay / push mode
```
