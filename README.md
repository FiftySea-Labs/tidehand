<p align="center">
  <a href="https://tidehand.app">
    <picture>
      <source media="(prefers-color-scheme: dark)" srcset="design/brand/tidehand-lockup-en-dark.svg" />
      <source media="(prefers-color-scheme: light)" srcset="design/brand/tidehand-lockup-en-light.svg" />
      <img src="design/brand/tidehand-lockup-en-light.svg" width="280" alt="TideHand" />
    </picture>
  </a>
</p>

<h3 align="center">Chat with BOTs. Organize in Folder Projects. Automate with Visual Flows.<br />Keep everything yours.</h3>

<p align="center">
  <strong>English</strong> · <a href="docs/README.zh.md">简体中文</a>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-E35A42?style=flat-square" alt="Apache-2.0 License" /></a>
  <a href="https://github.com/FiftySea-Labs/tidehand/releases/latest"><img src="https://img.shields.io/github/v/release/FiftySea-Labs/tidehand?style=flat-square&color=2E6F40&label=release" alt="Latest Release" /></a>
  <img src="https://img.shields.io/badge/platforms-macOS%20%C2%B7%20Windows%20%C2%B7%20Linux%20%C2%B7%20iOS%20%C2%B7%20Android-1C1B1A?style=flat-square" alt="Supported Platforms" />
  <a href="https://tidehand.app"><img src="https://img.shields.io/badge/website-tidehand.app-57534E?style=flat-square" alt="Website" /></a>
</p>

<p align="center">
  <strong><a href="https://tidehand.app/#download">Download</a></strong> &nbsp;·&nbsp;
  <a href="https://github.com/FiftySea-Labs/tidehand/releases/latest">GitHub Releases</a> &nbsp;·&nbsp;
  <a href="https://testflight.apple.com/join/YjJfxQmq">iOS / iPadOS TestFlight</a> &nbsp;·&nbsp;
  <a href="docs/self-hosted-relay.md">Self-Host Relay</a> &nbsp;·&nbsp;
  <a href="docs/CONTRIBUTING.md">Contributing</a>
</p>

<br />

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="design/readme/hero-desktop-dark.webp" />
    <source media="(prefers-color-scheme: light)" srcset="design/readme/hero-desktop-light.webp" />
    <img src="design/readme/hero-desktop-light.webp" width="100%" alt="TideHand Desktop BOT Workspace — editorial prose, collapsible tool steps, Markdown tables, KaTeX math, memory read receipts, and elevated command dock" />
  </picture>
</p>

**TideHand** (_搭把手_) is a calm, **local-first, full-stack open-source (Apache-2.0) AI workspace** for macOS, Windows, Linux, iOS, iPadOS, and Android. Your conversations, local folders, memories, and encrypted credentials live on your own machine — connected directly to the AI models and subscriptions you choose.

- **Three modes of work in one calm workspace.** Chat with persistent **BOTs** (or spawn ephemeral **Dynamic Subagents**), bind any local directory as a zero-intrusion **Folder Project**, and turn repeatable routines into auditable **Visual DAG Flows** and schedules.
- **Model freedom without surprise bills.** Bring ChatGPT/Codex, Claude Code, DeepSeek, local Ollama/LM Studio, or any OpenAI/Anthropic/ACP runtime. Protect subscriptions with **Quota Reserve Floors**, transient 5xx retries, **Pi Step-Relay Failover**, and per-chat `/model` switching.
- **Every device & chat app — zero cloud accounts.** Pair phones, tablets, and other desktops over **mDNS LAN**, Tailscale/EasyTier, or **X25519 + AES-256-GCM E2EE relay**. Follow runs on **iOS Dynamic Island & Android Live Updates**, share dedicated BOTs with family via 4-layer Host ACL, or chat through **Personal WeChat, Feishu, Slack, Telegram, Discord, WeCom, and DingTalk**.

---

## At a Glance

| Capability                       | What TideHand Ships Today                                                                                                                                                                                                                                                                                                    |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **BOTs & Dynamic Subagents**     | Editorial document-first chat with collapsible reasoning/tool rails, wide GFM tables, offline KaTeX math & Mermaid diagrams, local/cloud Read Aloud, 2× long-image sharing, flat multi-BOT Group Chats, and 1–6 ephemeral subagents with least-privilege tool profiles.                                                      |
| **Folder-Backed Projects**       | Bind any local folder with zero intrusion (`.tidehand/` manifests + single-writer shared memory; SQLite FTS5 stays in host `dataRoot`). Obsidian-style Markdown Live Preview, YAML properties, PDF.js deep reading with `[p.N]` citations, `immutableDirs` source locks, scenario packs, and E2EE mobile/iPad light editing. |
| **Visual DAG Flows & Schedules** | Full-bleed DAG canvas with parallel branches, loop back-edges, zero-token `conditionExpr` gates, approval checkpoints, AI Flow Builder drawer with step diffs & one-click version rollback, and `checkScript` pre-run guards that skip empty ticks without waking a model.                                                   |
| **Unified Inbox & Calm Shell**   | Prioritized Pending queue (`⌘⇧I`) uniting _Your call_ approvals, _Needs a fix_, _Suggestions_ (auto-learned Skill & Memory refinements), and _Unread replies_ with batch actions and 5s `⌘Z` Undo — plus a Warm Glass Top Status Island, `⌘⇧Space` Mini Dock, and bilingual/Pinyin `⌘K` search.                              |
| **Built-in Workbench**           | Resizable main-window **Split Browser Dock** (persistent Chromium profiles, seamless detach, human takeover), isolated user **PTY Terminal** (`⌘\``), background dev-server capsules, **A2UI** interactive cards, **MCP Apps**, and opt-in macOS **Computer Use**.                                                           |
| **Models & Smart Routing**       | Built-in **Codex** and **Pi** runtimes, OAuth/API key/local service discovery, **Minimum Quota Reserve** floors (skip before paid overage), automatic cross-provider failover, 500K extended-context soft cap, and SVG Usage & Quota analytics.                                                                              |
| **Outbound MCP Server**          | Expose authorized TideHand BOTs, memories, Projects, and Flows to external local agents (**Claude Code, Cursor, Codex, Antigravity**) over loopback Streamable HTTP or the zero-dependency `tidehand-mcp.mjs` stdio shim (disabled by default, zero Vault exposure).                                                         |
| **Mobile, Tablet & Family**      | Native iOS, iPadOS (split-view + keyboard shortcuts), and Android apps with **Lock Screen Live Activities**, 50 MiB chunked E2EE media uploads + on-demand H.264 transcoding, **Owner remote host updates**, Offline Demo Mode, and **Household Sharing** (per-member BOTs, isolated chats, budgets).                        |
| **7 Full-Duplex IM Channels**    | **Personal WeChat** (inline QR connect), **Feishu/Lark**, **WeCom AI Bot**, **DingTalk Stream**, **Telegram**, **Slack Socket Mode**, and **Discord Gateway** — no public IP required, with bidirectional files/images and streaming progress cards with Stop buttons.                                                       |
| **Security & Zero-Touch Vault**  | 3-tier per-BOT permissions (`Ask` / `Workspace Auto` offline sandbox / `Full Access` with zero-floor host protections), **Encrypted Vault** handoff (never paste secrets in chat), and all-engine `[REDACTED]` streaming secret masking.                                                                                     |

---

## Product Tour

### Folder-Backed Projects — Files, Docs & Split Chat Side by Side

Bind any existing local folder (`~/Research`, a Git repo, or an Obsidian vault) into a Project without moving files or polluting cloud sync. Protect primary sources via `immutableDirs` so AI writes sibling `*.notes.md`, inspect PDFs with clickable `[p.N]` citations, edit YAML frontmatter properties, and chat in Split or Floating mode with project-scoped `@` citations.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="design/readme/projects-desktop-dark.webp" />
    <source media="(prefers-color-scheme: light)" srcset="design/readme/projects-desktop-light.webp" />
    <img src="design/readme/projects-desktop-light.webp" width="100%" alt="TideHand Folder-Backed Project — Files tree with immutableDirs lock, YAML Frontmatter Properties, Markdown preview, and Split Chat with PDF citation" />
  </picture>
</p>

### Visual DAG Flows — Auditable Automation with Zero-Token Gates

Promote repeatable work from chat into parameterized multi-step DAGs with parallel branches, loop-back refinement, deterministic zero-token `conditionExpr` checks, explicit human approval gates, and durable step checkpoints. Edit steps conversationally beside the canvas with the **AI Flow Builder** drawer and roll back any version in one click.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="design/readme/flow-desktop-dark.webp" />
    <source media="(prefers-color-scheme: light)" srcset="design/readme/flow-desktop-light.webp" />
    <img src="design/readme/flow-desktop-light.webp" width="100%" alt="TideHand Visual DAG Flow Canvas — 5-step Morning Release Digest with zero-token Quality Gate, Approval branch, Loop back-edge, and Inspector" />
  </picture>
</p>

### Unified Inbox — Approvals, Suggestions & Unread Replies in One Calm Queue

Instead of chasing popups across tabs, **Unified Inbox** (`⌘⇧I`) ranks every pending item by urgency: _Your call_ (semantic L3 approval cards with exact command/risk context), _Needs a fix_, _Suggestions & follow-ups_ (auto-learned Skill refinements and memory proposals), and _Unread replies_ — keeping high-risk actions single-review while batching routine items with 5-second Undo.

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="design/readme/inbox-desktop-dark.webp" />
    <source media="(prefers-color-scheme: light)" srcset="design/readme/inbox-desktop-light.webp" />
    <img src="design/readme/inbox-desktop-light.webp" width="100%" alt="TideHand Unified Inbox — prioritized Your call terminal approval card, auto-learned Skill refinement suggestion, and unread scheduled digest" />
  </picture>
</p>

---

## Architecture

TideHand treats **your computer as the private host**. Mobile apps, tablets, and secondary desktops connect directly over LAN (`mDNS`) or virtual LAN (Tailscale/EasyTier) whenever possible, and fall back seamlessly to an end-to-end encrypted (`X25519 + Ed25519 + AES-256-GCM`) zero-knowledge relay — official or self-hosted.

```mermaid
flowchart LR
  subgraph Clients["Your Devices & Entry Points"]
    D["Desktop Client (macOS / Win / Linux)"]
    M["Mobile & Tablet (iOS / iPadOS / Android)"]
    IM["7 IM Channels (WeChat, Feishu, Slack, Telegram...)"]
    EXT["External Local Agents (Claude Code, Cursor, Codex)"]
  end

  subgraph Transport["Encrypted Transport (Zero Cloud Account)"]
    LAN["Direct LAN mDNS / Tailscale / IPv6"]
    RELAY["Zero-Knowledge E2EE Relay (Official or Self-Hosted)"]
    MCP["Loopback Outbound MCP (127.0.0.1, Bearer Auth)"]
  end

  subgraph Host["Local TideHand Host (Your Machine or VPS)"]
    CORE["BOTs · Subagents · Folder Projects · DAG Flows"]
    WORK["Split Browser · PTY Terminal · Skills · MCP Apps"]
    SEC["Encrypted Vault · 4-Layer Host ACL · SQLite + FTS5"]
  end

  MODELS["Your Model Providers (Codex, Claude, DeepSeek, Ollama, ACP)"]

  D --> CORE
  M --> LAN --> CORE
  M --> RELAY --> CORE
  IM --> CORE
  EXT --> MCP --> CORE
  CORE --> WORK
  CORE --> SEC
  CORE -->|"Direct API / OAuth (No Proxy Markup)"| MODELS
```

---

## Quick Start

### 1. Download Prebuilt Releases

Desktop includes an **offline first-launch sample** so you can explore immediately before connecting a model; Mobile includes an **Offline Demo Mode** to try BOTs, Flows, and approvals before pairing.

| Platform                  | Download                                                                     | Notes                                            |
| ------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------ |
| **macOS (Apple Silicon)** | [Download `.dmg`](https://tidehand.app/download/mac-arm64)                   | Signed & Apple notarized (macOS 13+)             |
| **macOS (Intel)**         | [Download `.dmg`](https://tidehand.app/download/mac-x64)                     | Signed & Apple notarized (macOS 13+)             |
| **Windows (x64)**         | [Download `.exe`](https://tidehand.app/download/win-x64)                     | NSIS installer (Windows 10+)                     |
| **Linux (x64 / arm64)**   | [GitHub Releases](https://github.com/FiftySea-Labs/tidehand/releases/latest) | `.AppImage` builds                               |
| **iOS & iPadOS**          | [Join TestFlight](https://testflight.apple.com/join/YjJfxQmq)                | Includes Live Activities & iPad split-view       |
| **Android**               | [Download `.apk`](https://tidehand.app/download/android)                     | Signed APK with Live Updates (zero GMS required) |
| **Checksums**             | [`SHA256SUMS.txt`](https://tidehand.app/download/sha256)                     | Verify release artifact integrity                |

### 2. Run from Source

Requires **Node.js 24+** and **pnpm 10**.

```sh
git clone https://github.com/FiftySea-Labs/tidehand.git
cd tidehand
pnpm install --frozen-lockfile
pnpm dev
```

In **Settings → Models & providers**, connect with an existing local Codex/Claude sign-in, OpenAI browser sign-in, an API key, or a local service (Ollama, LM Studio, or compatible endpoints). API keys are stored in OS protected storage (macOS Keychain / Windows DPAPI / Linux Secret Service).

---

## Practical Examples

<details open>
<summary><strong>1. Expose TideHand BOTs, Projects & Flows to Claude Code / Cursor via Outbound MCP</strong></summary>

Enable **Settings → Remote Access → Outbound MCP Server** (disabled by default, strictly `127.0.0.1` loopback), create a scoped grant with the exact BOTs, Projects, or Flows you want to share, and copy the generated token. External agents never see your Vault secrets or unapproved tools.

```json
{
  "mcpServers": {
    "tidehand": {
      "command": "node",
      "args": ["/Applications/TideHand.app/Contents/Resources/cli/tidehand-mcp.mjs"],
      "env": {
        "TIDEHAND_MCP_TOKEN": "th_mcp_your_scoped_grant_token"
      }
    }
  }
}
```

Authorized agents immediately gain scoped access to `list_bots`, `ask_bot`, `get_run_status`, `search_bot_memory`, `list_projects`, `search_project`, `list_flows`, and `run_flow`.

</details>

<details>
<summary><strong>2. Create a Reusable Workspace Skill (<code>SKILL.md</code>)</strong></summary>

Drop a folder with `SKILL.md` into `.agents/skills/` (or author one directly via chat in TideHand). Skills appear as a compact catalog index and load progressively on demand via `read_skill` without bloating your prompt context:

```text
---
name: release-audit
description: Verify checksums, changelog entries, and test suites before tagging a release.
---

# Release Audit Checklist

1. Run `pnpm check` and confirm zero lint, typecheck, or unit test failures.
2. Verify every binary listed in `dist/` matches its SHA-256 entry in `SHA256SUMS.txt`.
3. Summarize user-facing changes in concise English and Chinese release notes.
```

</details>

<details>
<summary><strong>3. Self-Host the Zero-Knowledge E2EE Relay in 30 Seconds (Docker)</strong></summary>

`packages/remote-relay` is a single-process, zero-database relay (`linux/amd64` + `linux/arm64`). Even if compromised, it only forwards `X25519 + AES-256-GCM` ciphertext and can never read chats or push unsigned updates.

```sh
docker run -d \
  --name tidehand-relay \
  --restart unless-stopped \
  --read-only \
  --security-opt no-new-privileges:true \
  -p 127.0.0.1:8443:8443 \
  -v tidehand-relay-data:/data \
  tidehand/tidehand-relay:latest
```

Put it behind Caddy/Nginx with HTTPS, deploy on Cloudflare Workers (`services/relay-cf`), or run domainless bare-IP Auto-TLS with SPKI pinning — then point **Settings → Remote & Mobile → Custom relay** to your endpoint. See the full [Self-Hosted Relay Guide](docs/self-hosted-relay.md).

</details>

<details>
<summary><strong>4. Run a 24/7 Headless Linux VPS Host (Zero Electron / Xvfb)</strong></summary>

Run the full TideHand BOT & Flow engine on a Linux VPS or home NAS and pair official Mobile/Desktop clients directly over `wss://` with zero relay:

```sh
cd deploy/server
TIDEHAND_DOMAIN=tidehand.example.com \
TIDEHAND_PUBLIC_URL=https://tidehand.example.com \
TIDEHAND_HOST_NAME="Home Server" \
docker compose --profile caddy up -d --build

# Display terminal QR code + interactive 6-digit pairing verification
docker compose exec -it tidehand-server tidehand-server pair
```

See the full [Self-Hosted Headless Server Guide](docs/self-hosted-server.md).

</details>

---

## Security, Privacy & Open-Source Boundaries

TideHand's entire stack — desktop host, mobile app, E2EE remote protocol, and relay server — is licensed under the **[Apache-2.0 License](LICENSE)** (see [NOTICE](NOTICE) for Section 4(d) attributions) so every security claim can be audited in code:

- **Three-tier Permission Policies**: Configure `Ask`, `Workspace Auto` (default, with OS-enforced offline shell sandbox), or `Full Access` per BOT/Flow. Even under `Full Access`, OS Keychains, TideHand's internal SQLite DB, runtime OAuth tokens, `immutableDirs` project sources, and guest/group sessions remain strictly protected.
- **Zero-Touch Encrypted Vault & All-Engine Redaction**: Never paste passwords or API keys into chat. Credentials are stored via dedicated handoff cards and injected in memory only; registered Vault/MCP secrets, Bearer tokens, and private keys are masked as `[REDACTED]` across all model engines during streaming and persistence.
- **Zero-Official-Traffic Mode**: Choosing **Custom relay** (with blind push disabled) or **LAN only** in **Settings → Remote & Mobile** guarantees zero outbound requests to `*.tidehand.app`. Official signed builds enforce OS code signing and offline RSA-SHA256 OTA signature verification.
- **Transparent Telemetry Contract**: Source builds send strictly **0 bytes**. Official signed builds keep crash reporting off by default, strip client IPs at the edge, and expose exact payload inspection in Settings.

Read the full policies: [PRIVACY.md](PRIVACY.md) · [TELEMETRY.md](TELEMETRY.md) · [SECURITY.md](docs/SECURITY.md)

---

## Repository Layout & Development

| Path                       | Description                                                                                                                                                 |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/`                     | Electron Desktop host (`main/`), SolidJS renderer (`renderer/`), headless server CLI, and shared domain contracts (`shared/`).                              |
| `apps/mobile/`             | Expo / React Native mobile & iPadOS client (iOS Live Activities, Android Live Updates, native text selection, E2EE client).                                 |
| `apps/site/`               | Official bilingual landing page (`tidehand.app`, Astro 5 + SolidJS Islands + Cloudflare Workers edge redirector).                                           |
| `packages/*`               | Shared workspace packages (`avatar-kit`, `composer-kit`, `i18n`, `remote-protocol`, `remote-client`, `remote-relay`, `telemetry`, `mobile-updates-worker`). |
| `services/*`               | Cloudflare Workers for optional relay (`relay-cf`), blind push (`push-cf`), and edge telemetry (`telemetry-cf`).                                            |
| `design/`                  | Authoritative Clasp Tide brand artwork, app icon variants, splash screens, installer graphics, and README captures ([design/README.md](design/README.md)).  |
| `resources/system-skills/` | Built-in System Skills and versioned skill records verified by `pnpm check:system-skills`.                                                                  |

### Common Commands

```sh
pnpm dev                  # Launch Electron desktop app with renderer HMR
pnpm dev:web              # Start browser renderer preview
pnpm check                # Run lint, typecheck, theme/asset/i18n/terminology/skills checks & unit tests
pnpm check:all            # Full verification across desktop, mobile, workers, and production builds
pnpm package              # Build an ad-hoc-signed local desktop application under dist/
pnpm sync:assets          # Regenerate derived Desktop/Web/Mobile brand assets from design/
```

Desktop and provider smoke tests run against a packaged build with an isolated data directory (supports `TIDEHAND_PI_EXECUTABLE` for explicit runtime overrides):

```sh
node tests/desktop-smoke.mjs
node tests/provider-desktop-smoke.mjs
```

---

## Community & Contributing

Contributions are welcome — see our guides below before opening a PR:

- [Contributing Guide](docs/CONTRIBUTING.md) ([简体中文](docs/CONTRIBUTING.zh.md))
- [Release & Versioning Guide](docs/RELEASING.md) ([简体中文](docs/RELEASING.zh.md))
- [Code Review Rubric & AI CR Guide](docs/REVIEW.md) ([简体中文](docs/REVIEW.zh.md))
- [Security Policy](docs/SECURITY.md) ([简体中文](docs/SECURITY.zh.md))
- [Code of Conduct](docs/CODE_OF_CONDUCT.md) ([简体中文](docs/CODE_OF_CONDUCT.zh.md))
