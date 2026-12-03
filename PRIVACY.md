# TideHand Privacy Policy

TideHand is designed as a local-first application. Your conversations, workspaces, memories, BOTs, Flows, and model credentials are stored locally on your own devices.

## 1. Local Data & End-to-End Encryption

- **AI Providers**: When you configure a model provider (such as OpenAI, Anthropic, Google, or a local model), requests go directly from your device to the provider you chose under that provider's terms. TideHand does not proxy or store your prompts or responses.
- **Mobile & Remote Access**: Connections between TideHand Desktop and TideHand Mobile are end-to-end encrypted (`X25519` + `Ed25519` + `AES-256-GCM`). When routed through `relay.tidehand.app` or notified via `push.tidehand.app`, relay servers handle only opaque encrypted envelopes and cannot decrypt message content.

## 2. Optional Anonymous Diagnostics & Crash Reporting

Official signed builds of TideHand include optional, strictly allowlisted reliability diagnostics and opt-in crash reporting governed by [TELEMETRY.md](./TELEMETRY.md):

- Community builds compiled from source emit **zero** telemetry or crash reports.
- Crash reporting is **off by default** everywhere and requires explicit opt-in in Settings.
- Anonymous diagnostics default to **off** in EEA, UK, and Switzerland (detected offline) and can be toggled off anytime in Settings or via `DO_NOT_TRACK=1`.
- Client IP addresses are stripped at the edge (`telemetry.tidehand.app`) and never logged or stored.
- Conversation text, prompts, workspace paths, usernames, and credentials are never collected.

## 3. Contact & Audit

Because TideHand is open source (Apache-2.0), all redaction rules, event schemas, and transport gates can be audited directly in `packages/telemetry/`. For privacy questions or security disclosures, open an issue or security advisory in `FiftySea-Labs/tidehand`.
