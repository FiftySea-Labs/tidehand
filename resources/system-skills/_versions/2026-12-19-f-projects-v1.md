# 2026-12-19f · Folder-Backed Projects V1+

- Registered new built-in Project tools (`project_memory_read`, `project_memory_write`, `project_memory_propose`, `project_search`) in `src/main/domains/tools/builtin-catalog.ts` and updated `product-catalog.ts` (`projects` capability and `projects-guide`).
- Added full main-chat engine reuse across Desktop and Mobile/iPad with automatic Soft-Handoff session rollover and `<turn-context>` topic-shift hints.
- Added project sharing UI with 5-surface `excludedSubdirs` isolation and `isolated` vs `shared` conversation modes.
- Added configurable `inboxDir` (defaulting to project root `""`), Mobile OS share direct-drop uploads (`projects.files.commitUpload`), and ACL-version-fenced offline read-only caching.
- Added host-local SQLite FTS5 full-text search, bidirectional YAML Frontmatter tables, cached gallery thumbnails with Vision OCR, dual-track long-audio `[mm:ss]` transcription, live FS hot-sync with conflict protection, AI Change Diff/hunk undo, Single-Writer memory proposal Inbox integration, and zero-CDN PDF.js deep reading with `[p.N]` bidirectional citation jump and Vision table extraction.
