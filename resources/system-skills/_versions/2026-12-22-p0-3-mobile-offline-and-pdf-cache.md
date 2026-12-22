# 2026-12-22 — P0-3 Mobile Offline Project Capture Queue, Atomic Daily Append & Fenced Offline PDF Reading

- Added `projects.files.append` (`projects-v4`, `project_collaborate`) with date placeholders (`{{YYYY}}`/`{{YYYY-MM}}`/`{{YYYY-MM-DD}}`), parent directory creation, and 24h `clientMutationId` deduplication LRU; `readProjectFile` now returns `sha256` for `.pdf` files (`<= 30 MiB`).
- Added Mobile `projectOfflineQueue` (AES-encrypted MMKV + `documentDirectory` attachment staging, crash recovery, FIFO flush on reconnect, `FILE_CONFLICT` draft escalation, host revocation cleanup) and enabled offline `/incoming-share` drops & daily note append.
- Unlocked fenced offline reading for previously cached Project PDFs (versioned `v${aclVersion}` disk paths + `ProjectHostCacheDocument.pdfs` encrypted metadata + companion `*.notes.md` offline fallback).
- Updated `src/main/capabilities/product-catalog.ts` in sync.
