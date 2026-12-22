# 2026-12-22 — P0-4 Local File Edit History Snapshots & Automatic Wiki-Link Rewriting

- Added host-local edit history snapshots (`projects.files.history.list`, `projects.files.history.diff`, `projects.files.history.restore` under `projects-v4`) stored strictly under `<dataRoot>/projects/<projectId>/file-history/` with 5-minute coalescing, 30 snapshots/file & 50 MiB/project LRU, and reversible restores.
- Added automatic `[[wiki-link]]` and relative Markdown link rewriting on `projects.files.rename` and `projects.files.move` (skipping code fences, inline code, ambiguous bare stems, `immutableDirs`, and `excludedSubdirs`, while syncing `pinnedFiles`).
- Updated `src/main/capabilities/product-catalog.ts` in sync.
