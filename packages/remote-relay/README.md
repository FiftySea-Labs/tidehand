# TideHand Self-Hosted Relay (`@tidehand/remote-relay`)

Zero-knowledge encrypted WebSocket relay and one-shot QR pairing exchange for TideHand.
No external database, no user accounts, and no plaintext visibility: the relay sees only
anonymous `hostId`/`deviceId` hashes and opaque AES-256-GCM ciphertext frames.

## Quick Start (Official Docker Hub Image — No Source Checkout)

Official multi-architecture images (`linux/amd64`, `linux/arm64`) are published on Docker Hub at
[`tidehand/tidehand-relay`](https://hub.docker.com/r/tidehand/tidehand-relay).
Copy `docker-compose.yml`, `.env.example` (as `.env`), and optionally `Caddyfile` to your VPS:

```bash
cp .env.example .env
# Optional: pin a release tag in .env (e.g. TIDEHAND_RELAY_IMAGE=tidehand/tidehand-relay:v0.1.0)
# and set RELAY_DOMAIN=relay.example.com when using --profile tls

# Option 1: Bare IP:port without a domain (auto self-signed TLS 1.3 + SPKI Pinning)
TIDEHAND_RELAY_BIND_ADDR=0.0.0.0 TIDEHAND_RELAY_AUTO_TLS=1 docker compose up -d
# Optional anti-freeloading secret for new Host registrations (or set `auto` to generate once):
# TIDEHAND_RELAY_BIND_ADDR=0.0.0.0 TIDEHAND_RELAY_AUTO_TLS=1 TIDEHAND_RELAY_REGISTER_SECRET=auto docker compose up -d
docker logs tidehand-relay  # copy the 16-char SPKI Verify Code or th-relay:// setup URI

# Option 2: Built-in Caddy automatic Let's Encrypt HTTPS/WSS (requires domain + ports 80 & 443)
docker compose --profile tls pull
docker compose --profile tls up -d

# Option 3: Behind an existing Caddy or Nginx on the same host (binds 127.0.0.1:8443)
docker compose pull
docker compose up -d

# Verify health & capabilities
curl -fsS http://127.0.0.1:8443/v1/health
curl -fsS http://127.0.0.1:8443/v1/info
```

Upgrade or roll back without losing paired devices (all state lives in `/data`):

```bash
# Update TIDEHAND_RELAY_IMAGE in .env if pinned to a version tag, then:
docker compose pull && docker compose up -d
```

Then enter your HTTPS URL (`https://relay.example.com`) in **TideHand Desktop → Settings → Remote & Mobile → Custom relay** and click **Test connection**.

## Local Build From Source (Developers)

From inside a cloned TideHand repository:

```bash
cd packages/remote-relay
docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build
```

## Environment Variables

| Variable                         | Default                          | Description                                                                            |
| -------------------------------- | -------------------------------- | -------------------------------------------------------------------------------------- |
| `TIDEHAND_RELAY_IMAGE`           | `tidehand/tidehand-relay:latest` | Docker Hub image reference (pin a semver tag like `:v0.1.0` in production)             |
| `TIDEHAND_RELAY_BIND_ADDR`       | `127.0.0.1`                      | Host bind address for port `8443` (set `0.0.0.0` only if terminating TLS directly)     |
| `TIDEHAND_RELAY_HOST_PORT`       | `8443`                           | Host port mapped to container port `8443`                                              |
| `TIDEHAND_RELAY_HOST`            | `0.0.0.0`                        | Listen address inside the container                                                    |
| `TIDEHAND_RELAY_PORT`            | `8443`                           | Listen port inside the container                                                       |
| `TIDEHAND_RELAY_DATA_DIR`        | `/data`                          | Persistent state directory (`config.json`, `peers.json`, `auto-tls-*.pem`)             |
| `TIDEHAND_RELAY_AUTO_TLS`        | _(off)_                          | Set `1` to auto-generate and persist a 10-year ECDSA P-256 TLS cert for bare `IP:port` |
| `TIDEHAND_RELAY_AUTO_TLS_SAN`    | _(optional)_                     | Comma-separated public IP/DNS SANs embedded into the auto-TLS certificate              |
| `TIDEHAND_RELAY_REGISTER_SECRET` | _(off)_                          | Optional access secret (`<secret>` or `auto`) guarding new Host registration only      |
| `RELAY_DOMAIN`                   | _(required for `--profile tls`)_ | Public HTTPS domain served by the optional Caddy container                             |

## Standalone Node CLI

```bash
pnpm --filter @tidehand/remote-relay build
node packages/remote-relay/dist/relay.mjs --data ./relay-data --port 8443
```

Optional TLS & access-control flags: `--auto-tls`, `--auto-tls-san <ip>`, `--register-secret <secret|auto>`, `--register-secret-file /path/to/secret`, or `--tls-cert /path/to/fullchain.pem --tls-key /path/to/privkey.pem`.

## More Documentation

- [Self-Hosted Relay Guide](../../docs/self-hosted-relay.md)
- [Relay Build, Release & Ops SOP](../../docs/relay-ops-sop.md)
