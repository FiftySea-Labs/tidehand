<p align="right">
  <strong>English</strong> · <a href="docs/README.zh.md">简体中文</a>
</p>

# TideHand

A local macOS workspace for BOT conversations, reusable Flows, and schedules. TideHand stores the workspace on the Mac and uses the model connection you choose. A browser preview is available for the design examples.

## Run locally

Use Node.js 24 or later and pnpm 10.

```sh
pnpm install --frozen-lockfile
pnpm dev
```

In **Settings → Models & providers**, choose a provider and connect with an existing local Codex sign-in, OpenAI browser sign-in, an API key, or a compatible local service. The Mac package includes Codex and Pi. For an API or local service, continue to discover and choose models. You can also add a model ID directly when the service has no catalogue. The workspace can pick a default after the first connection, and you can set your own defaults and overrides in Smart routing. API keys use macOS protected storage.

Run `pnpm dev:web` to view the browser preview, `pnpm check` (runs `lint`, `typecheck`, `check:theme`, `check:assets`, `check:i18n`, `check:terminology`, and `test`) for local verification, and `pnpm package` to create an ad-hoc-signed macOS application under `dist/`. Authoritative brand masters, icons, splash screens, and store reference materials live in [design/](design/README.md) (regenerate derived platform assets with `pnpm sync:assets`).

The desktop smoke test runs against a packaged app with a fresh data directory. The provider smoke test uses the packaged model runtimes and an isolated loopback server. The original desktop smoke also accepts `TIDEHAND_PI_EXECUTABLE` to exercise an explicit runtime override.

```sh
node tests/desktop-smoke.mjs
node tests/provider-desktop-smoke.mjs
```

## Open-Source & Self-Hosted Relay Boundary

TideHand's full codebase (desktop host, mobile app, E2EE remote protocol, and relay server) is open source under the [Apache-2.0 License](LICENSE) (see [NOTICE](NOTICE) for attribution notices under Section 4(d)) for transparency and auditability:

- **Self-hosted relay**: You can self-host the zero-knowledge relay using Docker (`packages/remote-relay`) or Cloudflare Workers (`services/relay-cf`) and connect it directly to the official TideHand Desktop and Mobile apps. See [the self-hosted relay guide](docs/self-hosted-relay.md).
- **Official binary integrity**: Official Desktop and Mobile builds always enforce OS code signing and offline RSA-SHA256 OTA signature verification; self-hosted relays only forward E2EE traffic and cannot push unsigned updates.
- **Zero-official-traffic option**: In **Settings → Remote & Mobile**, choosing **Custom relay** with the optional encrypted blind push toggle disabled (or choosing **LAN only**) guarantees zero outbound requests to `*.tidehand.app`.

## Community & Contributing

- [Contributing Guide](docs/CONTRIBUTING.md) ([简体中文](docs/CONTRIBUTING.zh.md))
- [Release & Versioning Guide](docs/RELEASING.md) ([简体中文](docs/RELEASING.zh.md))
- [Code Review Rubric & AI CR Guide](docs/REVIEW.md) ([简体中文](docs/REVIEW.zh.md))
- [Security Policy](docs/SECURITY.md) ([简体中文](docs/SECURITY.zh.md))
- [Code of Conduct](docs/CODE_OF_CONDUCT.md) ([简体中文](docs/CODE_OF_CONDUCT.zh.md))
