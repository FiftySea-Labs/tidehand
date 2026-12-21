# 2026-12-21 — Wave 1C All-Engine Streaming Vault Secret Redaction (`ReplyMask`)

## Changes

- Added an in-memory, revision-stamped `SecretRedactionRegistry` (`src/main/domains/vault-redaction-registry.ts`) hydrated from Vault (including SSH keys) and MCP secrets on startup and updated live on `vault.set`, `vault.delete`, `vault.resolveForExecution`, and MCP save/delete mutations.
- Added a zero-dependency Aho-Corasick prefix-depth automaton (`src/main/policy/secret-automaton.ts`) and streaming `ReplyMaskLane` (`src/main/policy/reply-mask.ts`) providing 0-character hold-back lag on normal CJK/Latin prose while holding back partial secret prefixes, spaced secrets, static token prefixes, and PEM private key blocks up to 20,000 chars.
- Wired `ReplyMask` into `src/main/runtime/runs.ts` across all engines (`text`, `reasoning`, `stepNotes`, and settled `result.text`) and propagated retroactive `replace: true` snapshots across `event-bus.ts`, Desktop `createRemoteRunOverlay.ts`, and Mobile `run-event-reducer.ts`.
