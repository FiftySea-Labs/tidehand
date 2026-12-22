# P0-1 & P0-2: Multi-Term / Range / Chunked FTS5 Search & Native DOCX/PPTX Reading

## Overview

This update upgrades TideHand's local-first search foundation and built-in Office document reading pipeline to resolve cross-scenario friction across academic study/research, personal journaling, and long-form writing:

1. **Multi-term AND FTS5 retrieval**: Replaces exact-phrase quoting across `project_file_chunks_fts` and `records_fts` with safe multi-term `AND` matching (keeping explicit `"quoted phrases"` exact and combining 1–2 char CJK terms accurately).
2. **Chunked large-file indexing with exact line numbers (SQLite Migration 21)**: Adds `project_file_chunks_fts` supporting UTF-8 text files up to `4 MiB` split into `16 KiB` line-aligned chunks with exact `start_line`/`end_line` provenance and up to 3 match excerpts per file.
3. **Date & numeric range filtering**: Adds range/comparison filters (`date:2026-01..2026-03`, `date:>=2026-01-01`, `year:2022..2026`, `dateFrom`/`dateTo`) in `project_search` / `projects.search` (falling back from frontmatter `date` to `YYYY-MM-DD` filename prefixes to `mtime`), plus `after`/`before` bounds on `memory_search` and `before` on `session_history_search`.
4. **Automatic Office & background PDF indexing**: Indexes `.docx` and `.pptx` text into host-local `dataRoot` sidecars + FTS5, and lazily extracts text layers for unopened `.pdf` files (<= `15 MiB`) inside the asynchronous project indexer without blocking synchronous search hot paths.
5. **Native `docs_read_docx` & `docs_read_pptx` tools and richer previews**: Adds zero-dependency, bounded-ZIP OOXML readers for Word (headings, paragraphs, tables, comments, footnotes) and PowerPoint (presentation-ordered slides, tables, speaker notes, embedded image counts), registered as `L0_auto` read-only deferred tools across BOTs, Flows, Plan Mode, and read-only subagents, with additive-only Desktop and Mobile preview upgrades (strictly avoiding `headers` keys stripped by the remote projector).

## Security & Compatibility Constraints

- All indexes, Office sidecars, and parsed PDF sidecars stay strictly under host `dataRoot` (zero writes to user project folders).
- `excludedSubdirs` and sensitive path guards apply uniformly across FTS results, chunk excerpts, and `docs_read_docx`/`docs_read_pptx` (`resolveReadableDocPath`).
- `LibraryPreviewDocxData` and `LibraryPreviewPptxData` preserve legacy `paragraphs` and `slides[].lines` fields for older clients while adding optional structured `blocks`, `tables`, `notes`, `totalBlocks`, and `totalSlides` fields.
- All Office ZIP extraction enforces `bounded-zip.ts` limits (16 MiB file cap, 2,000 entries, 32 MiB/entry, 64 MiB uncompressed, 100x compression ratio) and secret token redaction.

## Acceptance Criteria

- Multi-term CJK/English queries (e.g. `林渊 青铜剑` or `Transformer sparse`) match non-adjacent terms across Project files, BOT memories, and session history; explicit `"..."` remains phrase-exact.
- Markdown files larger than `512 KiB` (up to `4 MiB`) remain indexed with accurate `lineNumber` reporting beyond `24 KiB`.
- Date range filters work across frontmatter dates, `YYYY-MM-DD` filenames, `memory_search`, and `session_history_search`.
- `docs_read_docx` and `docs_read_pptx` pass schema, ACL, Plan Mode, subagent, and `check:system-skills` checks, and `.docx`/`.pptx` files appear in `project_search`.
- `pnpm lint`, `pnpm typecheck`, `pnpm check:system-skills`, `pnpm test`, `pnpm test:ui`, and `pnpm test:mobile` pass cleanly.
