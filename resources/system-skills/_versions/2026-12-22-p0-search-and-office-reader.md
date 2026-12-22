# 2026-12-22 — P0-1 & P0-2 Multi-Term/Range/Chunked Search & Native DOCX/PPTX Readers

- Added `docs_read_docx` and `docs_read_pptx` (`L0_auto`, read-only deferred tools) for structured Word (headings, paragraphs, tables, comments, footnotes) and PowerPoint (presentation-ordered slides, tables, speaker notes, embedded image counts) inspection.
- Upgraded host-local FTS5 search (`project_file_chunks_fts` Migration 21 and `records_fts`) to multi-term AND matching, 4 MiB line-chunked project indexing with exact line numbers, date/numeric range filters (`dateFrom`/`dateTo`, `date:from..to`, `year:>=`, `after`/`before`), and automatic Office/background-PDF indexing.
- Updated `tidehand-office-and-deliverables` System Skill and `src/main/capabilities/product-catalog.ts` in sync.
