# P0-1: Deep Runtime Resilience, Live Tool-Preparing Progress & Resident Performance Governance

## 1. Overview & Motivation

Long-lived TideHand desktop hosts and mobile clients run across hours or days of continuous conversations, scheduled automations, multi-step tool calls, and heavy media/file workflows. This specification defines five runtime-resilience and resident-performance improvements that harden execution stability, live user feedback, secret safety, and steady-state resource consumption:

1. **Pi Runaway Repetition Loop Breaker** — Detects degenerate periodic repetition loops in Pi text and reasoning streams without false-positiving on legitimate structured JSON arrays, YAML lists, or Markdown tables; aborts cleanly and injects a one-shot recovery hint into the next turn.
2. **Live Streaming `tool_preparing` Activity Progress (Claude & Pi)** — Surfaces live preparing status (e.g., `Writing report.md…` / `Preparing <tool>…`) on Desktop and Mobile when tool parameter streaming exceeds 1,000 ms, without persisting premature tool steps or disturbing retry/interrupt semantics, while keeping stall watchdogs fresh.
3. **Claude Code Compaction Thrashing Recovery & Post-Compaction Skill Reload Guard** — Classifies `"Autocompact is thrashing"` (and equivalent repeated compaction stops) as `context_too_long` (`MODEL_CONTEXT_OVERFLOW` with `reason: 'CLAUDE_COMPACTION_THRASHING'`), drops the thrashing native CLI session handle so the next turn starts cleanly in a fresh session with summary/history, and injects a post-compaction Skill reload guard so Claude never silently executes stale pre-compaction skill copies.
4. **Auto-Learned Skill Secret-Redaction Guard & Startup Skill Prompt Budget Cap** — Rejects auto-learned skill drafts (and revisions) when TideHand's Vault/secret redactor mutates any field (`targetSkillName`, `summary`, `rationale`, `draftContent`) or when the draft introduces more redaction/mask markers (`[REDACTED]`, `[redacted]`, `[redacted-unscanned]`, `[redacted-email]`, `•••`) than the prior version, and enforces deterministic Unicode-safe per-description and aggregate startup skill prompt budgets.
5. **Resident Memory Hygiene, SQLite Row-Value Cursor Paging & Mobile Streaming Performance** — Pools and wipes ephemeral Electron browser/offscreen partitions safely (without interrupting active downloads), bounds/cleans ended session/turn maps in main-process services, upgrades SQLite cursor paging from `OR` predicates to native row-value comparisons `(created_at, id) < (?, ?)`, and optimizes Mobile streaming message normalization (`WeakMap` memoization) plus event-loop-yielding `<= 256 KiB` chunked SHA-256 fallback hashing with `AbortSignal` support.

---

## 2. Requirements, Contracts & Failure Handling

### Pillar 1: Pi Runaway Repetition Loop Breaker

#### Detection Algorithm (`src/main/models/runaway-repetition.ts`)

- Export `RunawayRepetitionWatch` (and pure helper `isPeriodicRunDominated(text)`):
  - `FIRST_CHECK_CHARACTERS = 16_000`
  - `TAIL_CHARACTERS = 64_000` (`4 * FIRST_CHECK_CHARACTERS`)
  - `REPEAT_WINDOW = 60`
  - `MIN_REPEATS = 5`
  - `DOMINANCE_RATIO = 0.5`
  - `ANCHOR_SAMPLES = 32`
  - `ANCHOR_MATCHES = 8`
- `feed(chunk: string): boolean`:
  - Accumulates streamed chunks and total character count.
  - Performs no check until `characters >= nextCheck` (initially `16_000`), then advances `nextCheck = characters + Math.min(characters, TAIL_CHARACTERS)` and retains only the trailing `TAIL_CHARACTERS` characters.
  - Samples `ANCHOR_SAMPLES` evenly spaced 60-character anchors across the trailing window. For up to `ANCHOR_MATCHES` subsequent exact occurrences of an anchor, computes `period = match - start` and expands the maximal exact periodic run (`text[i] === text[i + period]`) left and right.
  - Returns `true` if and only if `covered >= MIN_REPEATS * period && covered >= text.length * DOMINANCE_RATIO`.
  - Records rejected runs so harmonics inside an already-rejected run are skipped in O(1).
- **Non-false-positive guarantee**:
  - Structured JSON arrays where each record has a distinct `id` or value do not form a single contiguous exact periodic run and MUST NOT trip.
  - YAML lists where records share long repeated lines (e.g., identical `image:` or labels) but vary in `name`/`replicas` MUST NOT trip.
  - Markdown tables with repeated headers/columns and distinct row values MUST NOT trip.

#### Pi Runtime & Recovery Hint Wiring

- In `src/main/models/pi.ts`:
  - Track separate `textWatch` and `thinkingWatch` instances per assistant message; reset on `message_start`, `message_end`, and `auto_retry_start`.
  - Feed raw `text_delta` to `textWatch` and `thinking_delta` to `thinkingWatch`.
  - On first trigger: mark `repetitionStopped = true`, log warning, issue `client.call('abort')` best-effort, and settle the turn immediately with `RunError('MODEL_REPETITION_LOOP_DETECTED', 'failed', false, { reason: 'MODEL_REPETITION_LOOP_DETECTED', channel })`.
- Error localization (`packages/i18n`):
  - Add `errors.host.MODEL_REPETITION_LOOP_DETECTED` in `en` and `zh-CN` and map in `error-mapper.ts` (including `EXECUTION_UNKNOWN` attribution).
- Next-turn recovery hint (`src/main/context/turn-context.ts`, `src/main/domains/bots/types.ts`, `src/main/domains/bots/run-lifecycle.ts`):
  - Add ephemeral `TurnContextKind` `'recovery_hint'`.
  - Persist `pendingRecoveryHint?: { code: string; reason: string; createdAt: number; runId?: string }` on `Session` when a BOT run fails with `MODEL_REPETITION_LOOP_DETECTED`.
  - Inject `<turn-context>` recovery note on the next turn's `prepare()` explaining why the previous turn was stopped and instructing the model to take a different approach without repeating identical text.
  - Clear `pendingRecoveryHint` on `settle()` once any subsequent run (`run.id !== pendingRecoveryHint.runId`) settles.

---

### Pillar 2: Live Streaming `tool_preparing` Activity Progress (Claude & Pi)

#### Tracker & Event Contract

- Add `src/main/models/tool-preparing-tracker.ts`:
  - `TOOL_PREPARING_DELAY_MS = 1_000` (suppresses flicker on fast tool calls).
  - `TOOL_PREPARING_ACTIVITY_THROTTLE_MS = 5_000` (keeps `TurnStallWatchdog` fresh during long argument streaming).
  - `MAX_PARTIAL_ARGS_CHARS = 4_096` (bounded buffer to extract early file target names from streaming JSON arguments, e.g., `path`, `file_path`, `filePath`, `target_path`, `filename`, normalized via `basename`).
  - Emits `{ kind: 'tool_preparing', active: true, toolName, targetPath? }` once streaming exceeds `1_000 ms`, re-emits if `targetPath` is discovered after the threshold fires, and emits `{ kind: 'tool_preparing', active: false }` immediately on `clear()`.
- Extend `RuntimeObservationEvent` (`src/main/models/runtime-events.ts`) with:

  ```ts
  | { readonly kind: 'tool_preparing'; readonly active: boolean; readonly toolName?: string; readonly targetPath?: string }
  ```
- Wire into Pi (`src/main/models/pi.ts`):
  - `message_update` `toolcall_start` -> `start(toolName)` (checking `update.toolName` and `update.partial.content[contentIndex].name`).
  - `message_update` `toolcall_delta` -> `delta(chunk)`.
  - Clear on `tool_execution_start`, `message_end`, `auto_retry_start`, `steer`, `agent_settled`, abort, and cleanup.
- Wire into Claude (`src/main/models/claude-native-client.ts`, `src/main/models/shims/claude-sdk-worker.mjs`, `src/main/models/claude.ts`):
  - Emit `tool_preparing_start` on `content_block_start` (`tool_use`, `server_tool_use`, `mcp_tool_use`), `tool_preparing_delta` on `content_block_delta` (`input_json_delta`), and `tool_preparing_end` on `content_block_stop`, `message_start`, `message_stop`, `assistant` tool boundary, `result`, steer, or close.
- Ephemeral Propagation & Mid-Run Snapshot Hydration (NO persisted step):
  - `dispatch.ts` calls `attemptGuards.noteActivity('tool_preparing')` and `execution.reportToolPreparing?.(progress)` without setting `effect = true` or calling `effectTracker.start`.
  - `runs.ts` keeps active `toolPreparing` strictly in an in-memory `Map<string, ToolPreparingProgress>` (never written to SQLite `records` or `run_events`), exposes a read-only `getActiveToolPreparing(runId)` getter, clears the entry immediately on `active: false`, `delta`, `reasoning_delta`, `tool_start`/`step`, `waiting`, `cancelling`, `settled`, or `shutdown()`, emits an ephemeral `tool_preparing` event to `eventListeners`, and attaches `toolPreparing` onto `runs.list`, `runs.get`, and `flows.history` projections ONLY while `run.status === 'running'`.
  - `projector.ts` (`projectRunSummary` and `projectRunDetail`) and `RunSummaryDto` (`packages/remote-protocol`) forward sanitized active `toolPreparing` strictly when `run.status === 'running'` and strip it for all non-running/settled statuses.
  - `local-run-event.ts` and `remote/event-bus.ts` map `tool_preparing` -> `run.toolPreparing`.
  - Shared localized formatter `formatToolPreparingLabel({ toolName, targetPath }, locale)` in `packages/i18n` formats file writes (`Writing <file>…` / `正在编写 <file>…`), edits (`Editing <file>…` / `正在编辑 <file>…`), document authoring, and generic tools (`Preparing <tool>…` / `正在准备 <tool>…`).
  - Shared `RunOverlayReducer` (`packages/remote-protocol/src/run-overlay-reducer.ts`, `run-overlay-collections.ts`), Desktop (`createRemoteRunOverlay.ts`, `MessageSteps.tsx`), and Mobile (`normalizeActiveBotRuns.ts`, `botChatStore.ts`, `run-event-reducer.ts`, `remoteStores.ts`, `RunActivityPanel.tsx`, `packages/composer-kit/src/live-turn-indicator.ts`) hydrate active `toolPreparing` from running snapshots when joining or reconnecting mid-run, surface the ephemeral preparing label on the active activity line, drop out-of-order `seq < lastSeq` events, and clear it immediately when `active: false`, deltas, tool start, or settlement arrive.

---

### Pillar 3: Claude Code Compaction Thrashing Recovery & Post-Compaction Skill Reload Guard

#### Compaction Thrashing Detection & Session Reset

- In `src/main/models/types.ts`:
  - Export `isClaudeCompactionThrashingMessage(raw?: string): boolean` matching `/^Autocompact is thrashing\b|\bautocompact\s+is\s+thrashing\b|\bcompaction\s+is\s+thrashing\b/iu`.
  - Have `isContextOverflowErrorMessage(raw)` recognize compaction thrashing as context overflow (`context_too_long`).
- In `src/main/models/claude.ts`:
  - When Claude CLI completes with error or fails with a compaction-thrashing message:
    - Reject with `RunError('MODEL_CONTEXT_OVERFLOW', 'failed', false, { reason: 'CLAUDE_COMPACTION_THRASHING', causeCode: 'context_too_long', protocolMessage: redactText(detail, { maxLength: 512 }) })`.
  - In `compactSession`: if `/compact` fails with compaction thrashing, return `{ status: 'session_missing', reason: 'compaction_thrashing' }` so callers drop the stale handle and fall back cleanly.
- In `src/main/models/dispatch.ts`:
  - When `isContextOverflow` carries `reason === 'CLAUDE_COMPACTION_THRASHING'`:
    - Immediately drop the thrashing native CLI session handle (`store.remove(TABLE.session, sessionId)`) regardless of whether prior partial output/effects occurred, so the next user message starts a fresh Claude session with summary/history replay.
    - Do not silently loop retries on the thrashing handle; surface the localized `MODEL_CONTEXT_OVERFLOW` (`CLAUDE_COMPACTION_THRASHING`) error cleanly.
- Localization (`packages/i18n`):
  - Add `errors.host.MODEL_CONTEXT_OVERFLOW_COMPACTION_THRASHING` in `en` and `zh-CN` and branch on `details.reason === 'CLAUDE_COMPACTION_THRASHING'` in `error-mapper.ts`.

#### Post-Compaction Skill Reload Guard

- In `src/main/models/claude-native-client.ts` & `src/main/models/shims/claude-sdk-worker.mjs`:
  - Register a `PostToolUse` hook (`matcher: 'Skill'`) returning `additionalContext`: when a Skill tool response begins with `"(Reload of"`, treat it as a stale pre-compaction cached stub and invoke the `Skill` tool (or TideHand `read_skill`) once more to read the current file before following instructions.
  - Extend `buildClaudePostCompactContext` with a concise reminder to reload active skills via `read_skill` (or re-invoke `Skill` if a `(Reload of ...)` stub appears) after compaction rather than relying on stale pre-compaction text.
- In `src/main/domains/skills.ts`:
  - Confirm `readActiveSkillContent` / `resolveSkillForExecutor` always reads fresh file content from disk via `refresh()` (never serving a stale in-memory cached body).

---

### Pillar 4: Auto-Learned Skill Secret-Redaction Guard & Startup Skill Prompt Budget Cap

#### Secret-Redaction & Filter-Marker Guard

- In `src/main/domains/skill-learning-tools.ts` and `src/main/domains/skill-lifecycle-tools.ts`:
  - Export `countSkillFilterMarkers(text: string): number` and `addsSkillFilterMarker(before: string, after: string): boolean` counting `[REDACTED]`, `[redacted]`, `[redacted-unscanned]`, `[redacted-email]`, `<redacted:...>`, and `•••` (`\u2022\u2022\u2022`) case-insensitively.
  - Extend `validateSkillRevisionQuality(previousContent, nextContent, options?)` to accept an optional `redactSecret?: (text: string) => string` (wired to host `redactionRegistry.maskText`) AND additionally verify:
    1. Neither `redactInlineSecrets(next, '[REDACTED]')` nor `redactSecret(next)` mutates the text.
    2. `!addsSkillFilterMarker(previousContent, nextContent)` — rejects any draft that introduces more `[REDACTED]` / `<redacted:...>` / `•••` markers than the prior revision (while still allowing updates to skills that already intentionally document such markers).
  - Export `validateSkillMetadataNoSecrets(fields, options?)` to verify generated `targetSkillName`, `name`, `summary`, and `rationale` do not trigger secret redaction or introduce new filter markers.
  - Enforce `validateSkillMetadataNoSecrets` and `validateSkillRevisionQuality` on `create_skill` (both inline `name` / `content` / companion `files` and local package `name` / `SKILL.md` / readable UTF-8 companion files).
- In `src/main/domains/skill-learning-suggestions.ts` & `src/main/domains/index.ts`:
  - Thread `redactionRegistry` (via `redactSecret?: (text: string) => string`) into `createSkillLearningSuggestions`.
  - Enforce the full secret-redaction and filter-marker guard on `targetSkillName`, `summary`, `rationale`, and `draftContent` in BOTH `enqueueDraft()` (rejecting with `'SKILL_SECRET_REDACTED'` / `'SKILL_FILTER_MARKER_ADDED'`) AND `applySuggestion()` (throwing `HostError('SKILL_SECRET_REDACTED')` / `HostError('SKILL_FILTER_MARKER_ADDED')`).
  - Also pass `redactSecret` in `executeSkillUpdateOrLearning()` (`update_skill` / `propose_skill_learning`).

#### Startup Skill Prompt Budget Cap

- Create `src/main/skills/prompt-budget.ts`:
  - Export `MAX_SKILL_DESCRIPTION_CODEPOINTS = 160`, `MAX_SKILL_CATALOG_DESCRIPTION_CHARS = 4_800`.
  - Export `truncateSkillDescription(raw: string, maxCodePoints = 160): string` — normalizes whitespace, counts Unicode code points (`Array.from`), truncates at a natural punctuation/whitespace boundary (`>= 60%` of limit) without splitting surrogate pairs or XML entities, and appends `…`.
  - Export `limitSkillPromptDescriptions(systemPrompt: string, maxCodePoints = 160): string | undefined` — bounds `<description>` elements strictly inside `<available_skills>...</available_skills>` XML blocks (for Pi's native startup prompt via `pi-host-bridge.mjs` `before_agent_start`).
- In `src/main/domains/system-skills.ts` (`collectSkillCatalogEntries`) and `src/main/domains/skills.ts`:
  - Apply `truncateSkillDescription` to raw unescaped descriptions FIRST and enforce `MAX_SKILL_CATALOG_DESCRIPTION_CHARS` across all catalog descriptions (gracefully omitting extra descriptions once the description budget is exhausted while still listing skill IDs/names up to `MAX_SKILL_CATALOG_CHARS`), XML-escaping untrusted workspace skill names and descriptions only after truncation so XML entities are never sliced mid-token.
- Wire `limitSkillPromptDescriptions` into `src/main/models/shims/pi-host-bridge.mjs` (`pi.on('before_agent_start', ...)`).

---

### Pillar 5: Resident Memory Hygiene, SQLite Row-Value Cursor Paging & Mobile Streaming Perf

#### Main-Process Memory Hygiene & Ephemeral Electron Session Pool

- Create `src/main/browser/ephemeral-session-pool.ts`:
  - `EphemeralSessionPool` manages reusable ephemeral Electron `Session` objects (`cache: false`), bounding idle pooled sessions (`maxIdle = 4`).
  - Tracks active `will-download` `DownloadItem`s per acquired session; on `release(ses, closingPages)`:
    - Guards concurrent/duplicate `release()` calls idempotently per lease.
    - Waits for closing `WebContents` to destroy (bounded `5_000 ms` timeout, detaching `'destroyed'` listeners on timeout to prevent listener leaks).
    - If open pages remain, attaches a deduplicated one-shot `'destroyed'` watcher on the remaining page to automatically retry clearing and returning the slot to idle once it closes; if active downloads remain, defers full wipe and attaches a deduplicated `'done'` listener so downloads NEVER get aborted when a tab/window closes.
    - Once idle, removes `will-download` / `cookies.changed` listeners, wipes storage/cache/code-cache/auth/host-resolver/connections/cookies (bounded `15_000 ms` timeout), and returns the clean session to the idle pool.
- Wire `EphemeralSessionPool` into:
  - `src/main/domains/html-offscreen-renderer.ts` (reuses pooled ephemeral sessions, capturing `win.webContents` safely before `win.destroy()` so destroyed-window getters never throw or leak `tempDir` / pool slots).
  - `src/main/domains/pdf-page-renderer.ts` (reuses pooled ephemeral sessions, capturing `win.webContents` safely before `win.destroy()`).
  - `src/main/browser/electron-views.ts` (reuses pooled ephemeral sessions for `!profile.persistent` profiles via `ephemeralSessionPool`, releases leases in `destroyProfile()` / `close()`, and cleans up `activeTabByProfile`, `takeovers`, `profilesByKey`, and ephemeral `configuredPartitions` entries).
- Ended turn/session map cleanup:
  - `src/main/domains/bots/memory-read-collector.ts`: cap `runToolMemoryReads` at 512 entries with oldest-entry eviction so crashed/aborted runs cannot leak indefinitely.
  - `src/main/browser/playwright-driver.ts`: delete `navGenerationByTab` and `scriptedGuard` entries on tab close and session close; delete `sessionEpochByProfile`, clear lanes, and destroy ephemeral Electron profiles on ephemeral session close.
  - `src/main/browser/lanes.ts`: expose `clearProfile(profileKey)` to delete empty idle lane entries and per-profile takeover entries on profile deletion and ephemeral session teardown.

#### SQLite Row-Value Cursor Paging

- In `src/main/storage/indexed-queries.ts`:
  - Replace `(json_extract(body, '$.createdAt') < ? OR (json_extract(body, '$.createdAt') = ? AND id < ?))` with SQLite row-value comparison `(json_extract(body, '$.createdAt'), id) < (?, ?)` (2 bind params instead of 3).
  - Add an additive Migration 24 composite partial index in `src/main/storage/sqlite.ts` (`idx_records_runs_executor_created_id` on `(kind, id, createdAt, id)` where `scope = 'runs'`) so SQLite executes `queryFlowHistory` as a single B-tree range seek with zero `TEMP B-TREE` sort and zero multi-index `OR` union.

#### Mobile Streaming Memoization & Chunked SHA-256

- In `apps/mobile/src/features/bots/normalizeMobileChatMessage.ts`:
  - Memoize `normalizeMobileChatMessage(raw)` in a `WeakMap` validated against a full shallow property snapshot so unchanged references return in O(1) while any in-place mutation (`text`, `status`, `attachments`, metadata, etc.) immediately invalidates the cache.
- In `apps/mobile/src/features/bots/streamProjection.ts` and `BotChatMessageRow.tsx`:
  - Memoize settled attachment/UI-block object signatures (`areItemsSignatureEqual`) and settled message derived render metadata (`deriveSettledMessageRenderMeta`: assistant foldability/summary, normalized trigger, inline image URLs, tool block IDs) via `WeakMap` caches so repeated streaming batches skip redundant parsing and `JSON.stringify` work on settled rows.
- In `apps/mobile/src/features/media/nativeFileIo.ts`, `transferClient.ts`, and `diffAndFilesStore.ts`:
  - Export `MOBILE_SHA256_CHUNK_BYTES = 256 * 1024` and `sha256BytesChunked(bytes, options?: { signal?: AbortSignal })`.
  - `computeMobileSha256Hex(bytes, options?: { signal?: AbortSignal })` preserves the native off-JS-thread fast path (`expo-crypto` `digest` -> WebCrypto `SubtleCrypto.digest`) with pre/post abort checks, and upgrades the pure-JS `@noble/hashes` fallback to incremental `<= 256 KiB` chunks yielding to the event loop (`setTimeout(0)`) strictly between chunks (skipping any redundant trailing yield after the final chunk) with abort checks and host transfer cancellation (`cancelOnHost`) on abort.

---

## 3. Acceptance Criteria

1. **Pi Repetition Breaker**:
   - Repeating streams (`text_delta` and `thinking_delta`) exceeding 16,000 chars with a periodic run covering `>= 50%` and `>= 5` repeats abort cleanly with `MODEL_REPETITION_LOOP_DETECTED`.
   - Adversarial long streams (> 32,000 chars) of structured JSON arrays, YAML lists with shared long lines, and Markdown tables with distinct rows complete without false positives.
   - Next turn on the same session receives the `<turn-context>` recovery hint, which clears after the subsequent turn settles.
2. **Live `tool_preparing` Progress**:
   - Fast tool calls (`< 1,000 ms`) emit zero `tool_preparing` events.
   - Slow parameter streams (`>= 1,000 ms`) emit `tool_preparing` with localized filename/tool label, refresh stall timers, never create/persist a `RunStep` or persist `toolPreparing` to SQLite or mark `effect = true`, hydrate immediately onto Desktop/Remote/Mobile clients joining or reconnecting mid-run via `runs.list`/`runs.get`/`conversations.openBot` (`status === 'running'` only), and clear immediately on `active: false`, delta/reasoning, tool start, abort, steer, or settlement across Desktop and Mobile.
3. **Claude Compaction Thrashing & Skill Reload**:
   - `"Autocompact is thrashing"` is classified as `MODEL_CONTEXT_OVERFLOW` (`reason: 'CLAUDE_COMPACTION_THRASHING'`, `causeCode: 'context_too_long'`), drops the persisted native Claude session handle, surfaces localized `en` / `zh-CN` copy, and the next turn starts cleanly in a fresh session.
   - Claude native & SDK workers register the `PostToolUse` `Skill` reload guard hook and `SessionStart` (`compact`) reminder.
4. **Skill Learning Secret Guard & Startup Prompt Budget**:
   - Auto-learned skill drafts containing registered Vault secrets, inline tokens, or newly introduced `[REDACTED]` / `•••` markers in name/summary/rationale/body are rejected on both enqueue and apply; updates preserving an existing documented marker count remain allowed.
   - Startup skill descriptions are truncated cleanly by Unicode code points (no broken surrogate pairs or XML entities) and capped by both per-skill and aggregate description budgets across `collectSkillCatalogEntries` and Pi `before_agent_start`.
5. **Memory Hygiene, SQLite Row-Value Paging & Mobile Perf**:
   - `EphemeralSessionPool` wipes and reuses ephemeral Electron sessions, defers wipe while a download is active without aborting it, and prevents unbounded partition growth in HTML/PDF/ephemeral browser renderers.
   - `queryFlowHistory` uses SQLite row-value `(json_extract(body, '$.createdAt'), id) < (?, ?)` and verifies exact cursor paging + index seek in `EXPLAIN QUERY PLAN`.
   - Mobile `normalizeMobileChatMessage` and `areItemsSignatureEqual` hit `WeakMap` caches on settled objects; `sha256BytesChunked` processes `<= 256 KiB` chunks, yields to the event loop between chunks, matches `node:crypto` bit-for-bit, and cancels cleanly on `AbortSignal`.
6. **Quality Gates**:
   - All workspace gates pass: `pnpm lint`, `pnpm typecheck`, `pnpm check:theme`, `pnpm check:i18n`, `pnpm check:terminology`, `pnpm check:test-hygiene`, `pnpm check:code-health`, `pnpm check:agent-context`, `pnpm check:system-skills`, `pnpm test`, `pnpm test:ui`, `pnpm test:mobile`.
