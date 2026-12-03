# TideHand Telemetry & Crash Reporting Policy

TideHand is a local-first, open-source workspace for BOTs and Flows. This document is the public contract describing what official TideHand builds may send, what is strictly forbidden, and how you control or disable it completely.

---

## 1. Zero Telemetry on Community & Source Builds

- **Building TideHand from source (`git clone && pnpm build`) disables all remote telemetry and crash reporting by default.** No endpoint URLs, DSNs, or keys exist in the public repository. Unconfigured builds emit **0 outbound telemetry bytes** and hide remote-sharing controls in Settings.
- **Self-hosted Node Relay (`packages/remote-relay`)** never phones home or sends telemetry to TideHand servers.
- **Global environment kill-switches**: setting `DO_NOT_TRACK=1` or `TIDEHAND_TELEMETRY_DISABLED=1` immediately disables all remote reporting across all build types.

---

## 2. Two Independent Channels & Default Settings (Official Builds Only)

Official signed Desktop and Mobile builds separate reporting into two independent toggles under **Settings → Diagnostics & logs → Privacy & diagnostics sharing**:

| Channel                                 | Default Outside EEA / UK / CH       | Default Inside EEA / UK / CH | What It Covers                                                                                                                               |
| --------------------------------------- | ----------------------------------- | ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| **Share anonymous diagnostics & usage** | Enabled (can be turned off anytime) | **Disabled** (opt-in)        | Allowlisted reliability metrics (startup timing, connection route/latency, model/Flow/tool stability, coarse version & daily feature flags). |
| **Send crash reports**                  | **Disabled** (opt-in)               | **Disabled** (opt-in)        | Scrubbed JS/native crash stack traces and Crashpad minidumps sent only if you explicitly enable this toggle.                                 |

- Region defaults are detected **100% offline** using the device timezone and locale — no geolocation or IP lookup is performed.
- Turning either toggle **off** takes effect immediately: in-flight requests are aborted, local pending queues are purged from disk, and no further events are emitted.
- Manual diagnostic actions (**Export diagnostics ZIP** on Desktop, **Copy diagnostics** on Mobile) are local user-initiated tools and remain unaffected by automatic reporting toggles.

---

## 3. What TideHand NEVER Collects

The following data **never** leaves your device under any telemetry or crash-reporting setting:

- Conversation messages, prompts, assistant replies, reasoning traces, or attachments
- Local workspace file contents, filenames, directory names, OS usernames, or hostnames
- API keys, OAuth tokens, cookies, PEM private keys, `relayToken`, `pushSealSecret`, or webhook secrets
- Custom BOT names, Flow names, MCP server names/URLs, or custom model endpoint URLs
- Client public IP addresses (our edge ingest endpoint `telemetry.tidehand.app` strips the client IP in memory after extracting only a 2-letter ISO country code and never logs or stores raw IPs)
- Hardware identifiers (MAC address, serial number, IDFV) or cross-device identity links

---

## 4. Technical Safeguards

1. **Closed Allowlist Schema (`packages/telemetry/src/schema.ts`)**: Diagnostics and usage events accept only closed enums, bounded numbers, and validated `domain/CODE` error references. Unknown properties are dropped at construction time.
2. **Unified Redaction Engine (`packages/telemetry/src/redact.ts`)**: Crash stack traces, exception messages, and breadcrumbs pass through 13 ordered redline redaction rules plus dynamic secret masking, replacing OS home paths (`/Users/<name>/`) and stripping query strings before leaving the device.
3. **Anonymous Rotating Install ID**: Diagnostics use a random UUIDv4 unrelated to hardware or pairing keys. It rotates automatically every 180 days and can be reset manually anytime in Settings (**Reset anonymous ID**).
4. **Transparency Preview**: Desktop and Mobile Settings provide a **View recent reports** dialog showing the exact JSON payloads dispatched during the current session.

---

## 5. Event Allowlist Reference

Every diagnostics/usage event includes only low-cardinality metadata (`surface`, `appVersion`, `gitCommit`, `buildChannel`, `os`, `osVersionMajor`, `arch`, `localeLang`, optional `otaUpdateId`, and the anonymous rotating `installId`):

- `health_startup` — cold/warm start kind, coarse startup stage durations, Rosetta translation flag
- `health_unclean_exit` — unclean exit classification (`abnormal-crash-or-hang` / `shutdown-incomplete`), count of new local crash dumps, previous version
- `health_remote_connect` — route (`lan` / `overlay` / `relay`), outcome, reconnect flag, stage latencies, failure stage enum, safe error ref, network type
- `health_turn_outcome` — provider category enum, outcome, TTFT & total latency, tool call count, safe error ref
- `health_flow_run` — trigger type (`manual` / `schedule` / `webhook`), outcome, step count, duration, failed step kind enum, safe error ref
- `health_tool_execution` — tool category (`builtin` / `mcp` / `browser` / `skill`), failed/slow outcome, duration, safe error ref
- `health_daily_runtime` — daily aggregated event loop P95, RSS MB P95, slow IPC count, IPC error rate, run count
- `app_active` — triggered on launch and throttled to at most once per 30 minutes during real interaction or active runs (never on overnight idle)
- `app_upgraded` — `fromVersion`, `toVersion`, native vs OTA source
- `onboarding_step` — coarse milestone (`opened` / `model_configured` / `first_turn_sent` / `mobile_paired`)
- `feature_used_daily` — at most once per local day: boolean usage flags (`usedBot`, `usedFlow`, `usedGroupChat`, `usedMcp`, `usedSkill`, `usedLibrary`, `usedRemoteMobile`, `usedProactiveTrigger`), theme mode/preset, UI language
- `pairing_outcome` — route (`lan` / `relay`), method (`qr` / `manual`), outcome, safe error ref
- `telemetry_preference_changed` — recorded once when toggling preferences (`diagnostics` / `crash`, `on` / `off`)
