# Local Hybrid Semantic Search

## Overview

Local Hybrid Semantic Search layers a zero-native-extension, host-local Int8-quantized vector retrieval arm on top of TideHand's existing SQLite FTS5 lexical search across three core domains:

1. **Project files** (`project_search` and `projects.search`): Markdown, notes, code, CSV, DOCX/PPTX, companion notes, and parsed/OCR PDF text sub-chunked with 1-indexed `startLine` / `endLine` provenance.
2. **BOT long-term memories** (`memory_search`): active, non-expired BOT memories scoped strictly by `botId` and principal read permissions.
3. **Cross-session BOT conversation history** (`session_history_search`): user and assistant turns across authorized sessions, restoring BM25/RRF relevance ordering for non-empty queries while keeping chronological ordering for empty queries.

## Storage Architecture (SQLite Migration 22)

All embeddings live strictly inside `<dataRoot>/workspace.sqlite` in the additive `vector_embeddings` table — never inside user project directories.

- **Additive DDL only**: Standard SQLite table + 3 indexes (`idx_vec_scope`, `idx_vec_entity_cleanup`, `idx_vec_session_cleanup`) with zero virtual tables or triggers, preserving `skipBackup: true` on upgrades, `VACUUM INTO` hot backups, and multi-connection `fts-indexer` safety.
- **Int8 symmetric quantization**: Float vectors are L2-normalized (`unit = v / ||v||_2`) and quantized as `q[i] = clamp(round(unit[i] / scale), -127, 127)` with `scale = maxAbs / 127`, stored as compact `Int8Array` BLOBs (4x smaller than float32).
- **Exact cosine scoring with bounded Top-K min-heap**: Queries scan the indexed `(entity_kind, owner_id, model_fingerprint)` scope, apply domain/ACL/privacy predicates strictly **before** Top-K cutoff, score via integer dot product (`dot * scale_q * scale_row`), and discard hits below `MIN_COSINE_SIMILARITY = 0.28`.
- **Pluggable backend abstraction**: `VectorSearchBackend` defaults to `SqliteInt8VectorBackend` and reserves a clean seam for external backends without polluting `workspace.sqlite`.
- **Orphan cleanup & DB stats**: Vector rows are removed automatically on file/project/memory/session/message deletion, memory pause/retire, and periodic retention pruning, and reported in `collectWorkspaceDbStats`.

## Embedding Provider Stack (BYOK + Local Discovery)

Configured locally on the desktop host (Settings -> Models -> Semantic Search; zero new remote RPC actions):

- **Existing connections**: Reuses configured API-key or local `Connection` credentials (excluding `authMode === 'oauth'` connections) and `getModelNetworkFetch()` for OpenAI-compatible `/v1/embeddings` endpoints (OpenAI, Ollama `:11434/v1`, LM Studio `:1234/v1`, Magpie `:3425/v1` with `GET /v1/models?kind=embedding`, llama.cpp, vLLM, OpenRouter, SiliconFlow, DashScope, Voyage, Jina) and Google Gemini native `batchEmbedContents`.
- **Custom endpoint**: Optional custom HTTPS or loopback HTTP Base URL + API key stored exclusively in `Secrets` (never reused across origins on test or base URL origin change, with an explicit "Clear saved key" control) + strictly validated Model ID.
- **Deterministic model fingerprint**: `sha256(protocol | normalizedEndpoint | modelId | dims)` scopes all vectors so switching models triggers seamless background re-indexing (pruning stale fingerprints once the rebuild finishes cleanly) while FTS5 continues serving with zero downtime.

## Background Indexing & RRF Fusion

- **Non-blocking async pipeline**: Write transactions enqueue dirty `(entityKind, ownerId, entityId)` entries inside `store.afterCommit(...)` and trigger debounced (`1500ms`) background flushes, emitting `embedding_settings` scope updates on drain start and completion so Desktop Settings displays live rebuild progress. Batches are bounded to `<= 32` items and `<= 48 KiB`, skip unchanged chunks via `content_sha256`, yield to the event loop every 25 dirty items, circuit-break on non-retryable 4xx/config errors, retain failed transient batch items with bounded retries, and abort cleanly on `store.close()`.
- **Sub-chunking**: Project text bodies are split into ~1,400-char chunks with ~160-char overlap and exact 1-indexed `startLine` / `endLine` provenance; project vector queries deduplicate per file (`dedupeByEntityId`) before Top-K cutoff so a single large file cannot starve other matches.
- **Reciprocal Rank Fusion (RRF)**: Combines lexical and semantic rankings via `1.0 / (60 + rank_fts) + 0.85 / (60 + rank_vec)`.
- **Graceful degradation**: Query embedding enforces a `1500ms` hard timeout. Any timeout, offline state, unconfigured setting, or provider error silently falls back to pure FTS5.

## Security & Privacy Invariants

- **Fence 8 (`privacyIsolated` outbound cloud guard)**: Projects with `privacyIsolated: true`, sessions belonging to them, and memories whose `sourceRefs` reference isolated sessions/messages are strictly blocked from sending content or queries (`project_search`, `memory_search`, `session_history_search`) to any non-loopback embedding endpoint (`!isLoopbackUrl(endpoint)`), failing closed to loopback-only or local FTS5 unless explicitly opted in on that project by the host Owner (`allowCloudEmbeddingsOnIsolated`).
- **SSRF, traversal & DoS hardening**: Embedding endpoints reject cloud metadata, link-local, and unspecified hosts (`169.254.0.0/16`, `fe80::/10`, `0.0.0.0`, `::`, `metadata.google.internal`, `metadata.goog`, `100.100.100.200`); `modelId` forbids traversal/query/fragment/control characters (and `/` after optional `models/` for Gemini); HTTP responses enforce bounded reads (`8 KiB` errors, `16 MiB` batch responses, `2 MiB` discovery) and `dims <= 8,192`.
- **Sensitive path skipping & secret scrubbing**: Sensitive/credential/`isSensitivePath`/`isZeroFloorProtectedPath` paths (aware of `dataRoot`) are skipped, and all text plus upstream error snippets are scrubbed of PEM private keys, AWS keys, inline tokens, and `redactionRegistry` Vault/MCP secrets prior to hashing, preview storage, or transmission.
- **Pre-cutoff ACL & structured filters**: `excludedSubdirs`, `#tag`, `in:dir`, `ext:`, `dateFrom`/`dateTo`, `isMemoryEffectiveForPrompt`, `canReadMemoryRecord`, `isSessionVisibleForActiveProject`, and `canAccessSession` are enforced before Top-K cutoff.

## Accompanying Bug Fixes

- **Global Search (`Cmd+K`)**: Fixed `global-search.ts` filtering memories against `'effective'` instead of `effectiveStatus(mem) === 'active' && isMemoryEffectiveForPrompt(...)`, while enforcing `privacyIsolated` and non-owner memory ACL checks.
- **Session History Search**: Preserved BM25/RRF relevance ordering for non-empty queries in `session-history.ts`, applying chronological sort only when `query` is empty.

## Acceptance Criteria

- Migration 22 upgrades cleanly with `skipBackup: true`, passes `VACUUM INTO` hot backup/restore, and remains safe under concurrent `fts-indexer` connections.
- Cross-language and synonym queries recall relevant project chunks (with line numbers), active memories, and conversation history via RRF fusion.
- `privacyIsolated: true` projects issue zero outbound cloud embedding HTTP requests.
- Secret credentials are scrubbed before hashing or transmission.
- `excludedSubdirs` and ACL filters apply prior to Top-K cutoff.
- Query embedding timeouts and provider errors silently degrade to FTS5 without failing search calls.
