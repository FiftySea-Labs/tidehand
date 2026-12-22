# P1-6: Real `academic-arxiv` MCP Bridge (v2.0.0), Scanned PDF & Gallery Batch OCR (`projects-v7`), and Watcher→Flow + Scenario Pack `flows[]` Blueprints

## 1. Overview & Goals

This document specifies the design, security boundaries, RPC contracts, failure handling, and acceptance criteria for **P1 PR-5 (P1-6)**:

1. **Real `tidehand.mcp.academic-arxiv` Tool Pack (v2.0.0)**: Upgrades the built-in local stdio MCP bridge from a single BibTeX formatter to a 5-tool read-only academic literature and citation verification bridge (`arxiv_search`, `arxiv_get_paper`, `doi_resolve`, `parse_and_verify_bib`, `format_bibtex_entry`) with strict HTTPS host allowlisting, redirect verification, SSRF/IP blocking, response caps, polite arXiv rate limiting, scoped local `.bib` verification, and receipt-based upgrade detection (`updateAvailable`).
2. **Scanned PDF & Gallery Batch OCR (`projects-v7`)**: Fixes `media.ts` `AbortSignal` cancellation and safe companion `.notes.md` merging (`<!-- tidehand:ocr-start --> ... <!-- tidehand:ocr-end -->`), adds low-text scanned PDF detection + host-only `ocr-pages.json` sidecar merged into `docs_inspect_pdf` and FTS5 indexing, exposes `projects.files.ocrPdfPages` and `projects.files.analyzeImagesBatch` under `projects-v7` with `evalProjectQuotaCollaboratePolicy`, and surfaces calm L1/L2 OCR controls in Desktop and Mobile PDF/Gallery views.
3. **Watcher→Flow & Scenario Pack `flows[]` Blueprints**: Extends `WorkspaceWatcherRecord` with optional `targetKind: 'bot' | 'flow'` and `targetFlowId` respecting all debounce/cooldown/maxRuns/consent guardrails, extends `ScenarioPackManifestV1` and `ScenarioPackFocusMode` with declarative `flows[]` / `overlayFlows[]` blueprints materialized idempotently into `project.flowIds`, and ships 4 built-in flows across Academic Research, Semester Courses, Daily Journal, and Long-Form Fiction modes.

---

## 2. `tidehand.mcp.academic-arxiv` Tool Pack (v2.0.0)

### 2.1 Tools Contract (All Read-Only: `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`)

| Tool                   | Arguments                                             | Behavior & Output                                                                                                                                                                                                                                                                                          |
| :--------------------- | :---------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `arxiv_search`         | `{ query, author?, category?, maxResults?, sortBy? }` | Queries `https://export.arxiv.org/api/query` (`maxResults` clamped to `1..20`, default `5`; `sortBy` in `relevance \| lastUpdatedDate \| submittedDate`). Parses Atom XML into `{ totalResults, count, papers: [{ arxivId, title, authors, year, published, summary, pdfUrl, doi, categories }] }`.        |
| `arxiv_get_paper`      | `{ arxivId }`                                         | Normalizes `arXiv:` prefixes, `arxiv.org/abs/...` or `/pdf/...` URLs, and bare modern/legacy IDs; fetches Atom metadata and returns `{ paper, bibtex }`.                                                                                                                                                   |
| `doi_resolve`          | `{ doi }`                                             | Normalizes `https://doi.org/` or `doi:` prefixes; queries `https://api.crossref.org/works/<doi>` and falls back to `https://doi.org/<doi>` (`Accept: application/x-bibtex`); returns `{ doi, title, authors, year, venue, citationCount, pdfUrl, bibtex, source }`.                                        |
| `parse_and_verify_bib` | `{ bibPath, manuscriptPath? }`                        | Scoped read-only `.bib` parser (compatible with Zotero / BetterBibTeX exports). Reports parsed entries, `duplicateCiteKeys`, `duplicateDois`, and when `manuscriptPath` (`.tex`/`.md`/`.markdown`/`.txt`) is provided, extracts `\cite*` keys to report `citedKeys`, `missingCiteKeys`, and `uncitedKeys`. |
| `format_bibtex_entry`  | `{ citeKey, title, authors, year, venue?, doi? }`     | 100% backward-compatible v1 signature returning a clean `@article{...}` BibTeX block.                                                                                                                                                                                                                      |

### 2.2 Security & Egress Boundaries

Because stdio MCP subprocesses run without OS-level network sandboxes, `academic-arxiv-script.ts` enforces strict egress and filesystem guards internally:

- **HTTPS Allowlist & Port Guard**: `ALLOWED_HOSTS = new Set(['export.arxiv.org', 'api.crossref.org', 'doi.org', 'data.crosscite.org', 'api.semanticscholar.org'])`. Non-`https:` protocols, non-standard ports (anything other than default HTTPS 443), IP literals (IPv4/IPv6), loopback, private ranges, and cloud metadata endpoints are rejected unconditionally.
- **Manual Redirect Hop Validation**: `redirect: 'manual'` with at most 3 hops; redirect response bodies are cancelled immediately before continuing, and every `Location` target is resolved and re-validated against `https:` + `ALLOWED_HOSTS` before following.
- **Timeouts, Size Caps & Polite Rate Limiting**: `AbortSignal.timeout(15_000)`, streaming response limit of `2 MiB`, polite 3-second minimum spacing between `export.arxiv.org` requests, linear O(N) XML/citation parsers with safe Unicode code-point validation, and `User-Agent: TideHand-AcademicBridge/2.0`.
- **Fail-Closed Scoped File Guard**: `parse_and_verify_bib` requires `ACADEMIC_WORKSPACE_ROOT` to be configured to a project/workspace directory (rejecting unset/empty, `/`, and `$HOME`), checks lexical containment inside `realpathSync(ACADEMIC_WORKSPACE_ROOT)` before calling `existsSync` (preventing host file-existence oracles), re-verifies BOTH containment and target file extension after `realpathSync` (preventing symlink extension bypass), rejects flag-like paths (`-...`), path traversal (`..`), sensitive credential paths (`.ssh`, `.aws`, `.gnupg`, `.env`, private key names), and enforces a `2 MiB` file size cap.

### 2.3 Upgrade Detection

- `listToolPacksCatalog` inspects `<dataRoot>/plugins/runtimes/<packId>/receipt.json` when installed and compares `receipt.version` and `receipt.packageSha256` against the built-in pack spec (reporting `updateAvailable: true` if `receipt.json` is missing or unreadable).
- Existing v1.0.0 installs surface `installedVersion: '1.0.0'` and `updateAvailable: true` in both `toolPacks.catalog.list` and `projects.readiness.get`. Re-running `toolPacks.install` atomically replaces `server.mjs`, writes the new `receipt.json`, and refreshes tool definitions via `testMcpConnection`.

---

## 3. Scanned PDF & Gallery Batch OCR (`projects-v7`)

### 3.1 `media.ts` Safe-Merge & Cancellation Fixes

- `analyzeProjectImage` accepts `signal?: AbortSignal` (threaded directly into `models.execute(execution)` and checked prior to execution) and `mode?: 'merge' | 'replace'` (default `'merge'`).
- In `'merge'` mode, if `<file>.notes.md` already exists, user-authored content outside `<!-- tidehand:ocr-start --> ... <!-- tidehand:ocr-end -->` is preserved verbatim. Repeated OCR updates replace only the delimited block; first-time OCR appends the delimited block cleanly.

### 3.2 Scanned PDF Detection & Host-Local OCR Sidecar

- `pdf-sidecar.ts` computes `lowTextPages: number[]` (pages with `< 40` non-whitespace chars) and `isScannedSuspected: boolean` (`lowTextPages.length / totalPages >= 0.5 && totalPages > 0`).
- OCR results for PDF pages are persisted strictly inside host `dataRoot/projects/<projectId>/parsed/<sha256>/ocr-pages.json` — never mutating the source PDF (preserving `immutableDirs` and cloud-sync cleanliness).
- `getOrExtractProjectPdfSidecar`, `docs_inspect_pdf`, `projects.files.pdfInfo`, and `indexer-core.ts` automatically overlay `ocr-pages.json` onto extracted pages so OCR text immediately becomes searchable via SQLite FTS5 (`project_search` / `projects.search`) and updates `lowTextPages`/`isScannedSuspected`.
- `docs_inspect_pdf` emits a quiet `Scanned PDF suspected` hint when `isScannedSuspected` is true.

### 3.3 `projects-v7` RPC Contracts & ACL

| Action                              | Capability    | Timeout     | ACL / Quota Policy                  | Limits & Behavior                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| :---------------------------------- | :------------ | :---------- | :---------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `projects.files.ocrPdfPages`        | `projects-v7` | `120_000ms` | `evalProjectQuotaCollaboratePolicy` | `{ projectId, relPath, pages: number[], syncCompanionNotes?: boolean, language?: string }`. Max `4` pages per call. Preflight vision check (`VISION_MODEL_UNAVAILABLE`). Rasterizes via `renderPdfPagesToPng`, runs vision OCR with `AbortSignal`, writes `ocr-pages.json`, optionally safe-merges `[p.N]` notes into `<pdf>.notes.md`, immediately reindexes via `indexer.indexFileNow`.                                                                                                                                                                                                                                                                                                                                           |
| `projects.files.analyzeImagesBatch` | `projects-v7` | `120_000ms` | `evalProjectQuotaCollaboratePolicy` | `{ projectId, relPaths: string[], outputMode?: 'per_image' \| 'merged_note', mergedNoteRelPath?: string, mergeStrategy?: 'replace_block' \| 'append_block', startIndex?: number, title?: string, language?: string }`. Max `6` images per call (raw arrays `> 64` rejected before dedup), concurrency `2`, `115s` bounded `AbortSignal`. Enforces `excludedSubdirs`, `resolveSafeProjectPath`, protected instruction-file guards (`PROJECT.md`/`AGENTS.md`/`CLAUDE.md`), existing-directory rejection, `immutableDirs` guard (falling back to `inboxDir`/root for default paths), and `captureProjectFileSnapshot` on existing notes. Returns per-image success/failure breakdown + `createdNoteRelPath` and reindexes immediately. |

### 3.4 Desktop & Mobile UI

- **Desktop & Mobile PDF Readers**: When `projects.files.pdfInfo` reports `isScannedSuspected: true` (and caller can write; Mobile gated on `projects-v7`), render a quiet L1 top notice strip offering one-click `Extract text (OCR)`, batched 4-page progress (`4 / 20`), and `Cancel`.
- **Desktop & Mobile Gallery Views**: Add a calm multi-select toggle and batch OCR action bar (`Per-image OCR` | `Merge into single note`) driving `projects.files.analyzeImagesBatch` in chunks of up to 6 images with progress and cancellation.

---

## 4. Watcher → Flow & Scenario Pack `flows[]` Blueprints

### 4.1 Watcher → Flow

- `WorkspaceWatcherPublic` / `WorkspaceWatcherRecord` add optional `targetKind?: 'bot' | 'flow'` (default `'bot'`) and `targetFlowId?: string`.
- `ProjectAutomationWatcherSpec` adds optional `targetKind?: 'bot' | 'flow'` and `targetKey?: string`.
- Firing a Flow-targeted watcher enforces the exact same debounce, cooldown, `maxRuns`, proactive budget/cap, project `flowIds` scope verification, and Owner SHA-256 `isProjectAutomationConsentApproved` gates before calling `flows.start` (passing `origin.kind = 'watcher'` with `origin.watcherEvent` injected into `<untrusted_external_event>` in `flows.ts` and populating only declared `flow.inputFields` so Flows with strict schemas succeed cleanly while paused Flows and external directory overrides remain blocked).

### 4.2 Scenario Pack `flows[]` Blueprints

- `ScenarioPackManifestV1` adds optional `flows?: readonly ScenarioPackFlowBlueprint[]`, and `ScenarioPackFocusMode` adds optional `overlayFlows?: readonly ScenarioPackFlowBlueprint[]`.
- `materializeScenarioPackFlows` idempotently creates and binds declared flows (keyed by `packFlowKey` / `automationKey`) into `project.flowIds` on project creation and `projects.templates.apply`, always setting `allowShell: false` and materializing untrusted imported packs (`source !== 'builtin'`) fail-closed (`allowWorkspaceWrite: false`, `permissionPolicy: 'ask'`, `paused: true`).
- `exportSanitizedScenarioPack` and `validateScenarioPackImportBundle` validate and sanitize `flows[]` and `overlayFlows[]` (bounded counts/lengths, secret redaction, stripping local host paths and entity IDs).
- Built-in flows in `builtins-knowledge.ts`:
  - `academic-research-v1` (`research`): `literature-comparison-matrix` (Literature Comparison Matrix);
  - `academic-research-v1` (`semester`): `exam-review-mistake-quiz` (Exam Review & Mistake Quiz);
  - `personal-ops-v1` (`journal`): `monthly-reflection-theme-digest` (Monthly Reflection & Theme Digest);
  - `content-studio-v1` (`novel`): `novel-chapter-editorial-loop` (Outline → Draft → Human Review → Continuity Check → Polish loop Flow).

---

## 5. Failure Handling & Acceptance Criteria

- **Failure Handling**:
  - Blocked hosts, IP literals, non-HTTPS URLs, redirect hops outside `ALLOWED_HOSTS`, oversized responses (`> 2 MiB`), or scoped `.bib` traversal throw explicit descriptive errors without performing network/disk egress.
  - Missing vision model fails fast (`VISION_MODEL_UNAVAILABLE`) before starting OCR batches.
  - Partial failures in `ocrPdfPages` or `analyzeImagesBatch` preserve completed pages/images and report failed items cleanly.
  - Watcher targeting an archived/missing Flow pauses cleanly (`FLOW_UNAVAILABLE`) without throwing unhandled timer rejections.
- **Acceptance Criteria**:
  1. `academic-arxiv` v2.0.0 stdio MCP server exposes all 5 read-only tools, enforces SSRF/redirect/IP blocking, parses Atom XML & BibTeX + detects duplicate keys/DOIs and missing `\cite{}` references, preserves `format_bibtex_entry` compatibility, and reports `updateAvailable: true` for v1.0.0 receipts.
  2. `media.ts` threads `AbortSignal` and safe-merges OCR into existing `.notes.md` without losing manual user notes.
  3. Scanned PDFs report `lowTextPages` and `isScannedSuspected`, `projects.files.ocrPdfPages` writes `ocr-pages.json` without touching immutable source PDFs, and OCR text is immediately searchable via FTS5.
  4. `projects.files.analyzeImagesBatch` supports both `per_image` and `merged_note` modes with `immutableDirs` & `excludedSubdirs` enforcement.
  5. Both `projects-v7` RPCs pass `acl-ratchet.test.ts` (quota + collaborator gating) and `governance-r3b-architecture.test.ts`.
  6. Watcher→Flow respects cooldown/maxRuns/consent and delivers `{ changedFiles, watcherName, projectId }`; Scenario Pack `flows[]` materialize idempotently across create/apply and sanitize on export/import.
  7. All repository gates (`typecheck`, `check:i18n`, `check:code-health`, `check:system-skills`, `check:test-hygiene`, `apps/mobile typecheck`, and unit tests) pass.
