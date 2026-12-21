# Wave 1C: All-Engine Streaming Vault Secret Redaction (`ReplyMask`)

## Scope & Goals

Prior to this change, TideHand's `redactVaultSecrets` only covered `run_shell` and `http_request` tool outputs, while `src/main/runtime/runs.ts` streamed and persisted assistant `text`, `reasoning`, `stepNotes`, and settled `result.text` without masking saved Vault or MCP secret values. If any model or CLI harness (Pi, Claude Code, Codex, OpenCode, Antigravity, ACP plugins, or Flow DAG) echoed a saved secret, plaintext leaked into live streams, SQLite, mobile notifications, and shared sessions.

This specification introduces a single, engine-agnostic streaming redaction layer:

1. **In-Memory `SecretRedactionRegistry` (`src/main/domains/vault-redaction-registry.ts`)**
   - Hydrated asynchronously on host startup from `DomainSecrets` across all Vault entries (including `ssh`) and MCP server secret maps, and incrementally updated on `vault.set`, `vault.delete`, `mcp.save`, `mcp.delete`, plus lazy registration inside `vault.resolveForExecution`.
   - Zero OS Keychain reads on the streaming hot path; compiles a revision-stamped zero-dependency Aho-Corasick automaton (`src/main/policy/secret-automaton.ts`) once per registry mutation.
   - Registers raw and trimmed values (plus URL-encoded and Base64 variants when `trimmed.length >= 6`), skipping values `< 4` chars and trivial config literals (`true`, `false`, `null`, `none`). Short values (`4..7` chars or short pure lowercase words) enforce whole-token boundaries so passwords like `"mint"` mask `"The mint tea"` without corrupting `"peppermint"`.

2. **Zero-Lag CJK Streaming `ReplyMaskSession` (`src/main/policy/reply-mask.ts`)**
   - Uses Aho-Corasick active prefix depth at the tail of the stream rather than holding back to the last ASCII space — giving **0-character hold-back lag on normal CJK and Latin prose** while guaranteeing zero partial-secret leakage even under 1–3 character chunk splits.
   - Protects multi-word spaced secrets, static provider token prefixes (`sk-`, `ghp_`, `xoxb-`, `AIza`, `Bearer `, etc.), and `-----BEGIN ... PRIVATE KEY-----` PEM blocks up to `20,000` characters.
   - Uniformly replaces every matched secret with `[REDACTED]` (never exposing Vault entry names).
   - Emits `{ text, replace: true }` whenever retroactive masking alters an already-emitted prefix, propagated through `local_run_event`, `src/main/remote/event-bus.ts`, Desktop `createRemoteRunOverlay.ts`, and Mobile `run-event-reducer.ts` (which also fixes `mergeHydratedActiveRunStream` to prefer `snapshot.lastSeq > existing.lastSeq` so shorter redacted snapshots overwrite unmasked text).

3. **Single Chokepoint Wiring (`src/main/runtime/runs.ts`)**
   - Independent `text` and `reasoning` `ReplyMaskSession` lanes per Run flush before SQLite checkpoints, `local_run_event`, `event-bus.ts`, `stepNotes` archival, and terminal `finish()` / `catch` settlement (including non-streaming `result.text`).

## Acceptance Criteria

1. 1–3 character chunk splits across any engine never emit partial secret characters in intermediate deltas; settled `run.text` and `Message.text` show `[REDACTED]`.
2. Spaceless CJK prose streams with 0-character hold-back lag; embedded secrets hold back strictly from secret start.
3. Spaced secrets, 2,500+ char PEM private keys, and 4-char whole-token secrets (`"mint"` vs `"peppermint"`) all behave accurately.
4. `reasoningDelta`, archived `stepNotes`, and non-streaming `result.text` are all masked before persistence.
5. `replace: true` overwrites buffered deltas in `event-bus.ts`, Desktop `createRemoteRunOverlay.ts`, and Mobile `applyRunEventToStream` + `mergeHydratedActiveRunStream` even when masked text is shorter.
6. 500 secrets × 4 KiB scan runs in `< 5 ms` with 0 Keychain I/O per delta.
