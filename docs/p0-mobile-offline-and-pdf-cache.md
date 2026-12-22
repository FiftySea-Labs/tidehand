# P0-3: Mobile Offline Project Capture Queue, Atomic Daily Append & Fenced Offline PDF Reading

## Overview

This update closes the primary mobile-capture and offline reading gaps when a user's Mac host is sleeping or mobile connectivity drops (classroom, subway, bedtime journaling, commuting):

1. **Host atomic idempotent append (`projects.files.append`, `projects-v5`)**: Appends timestamped sections to existing or date-templated notes (such as `01-Daily/YYYY/YYYY-MM/YYYY-MM-DD.md`), auto-creating missing parent directories and initial YAML frontmatter, guarded by a principal-scoped bounded `clientMutationId` deduplication LRU (100 entries/project, 24h TTL) plus full `excludedSubdirs` and non-owner `immutableDirs` enforcement. Mobile automatically falls back to Read-Modify-Write on pre-`projects-v5` hosts.
2. **Host PDF `sha256` & Mobile fenced offline PDF unlocking**:
   - `readProjectFile` returns `sha256` for `.pdf` files (`<= 30 MiB`), enabling immediate disk cache hits on reopen.
   - Mobile PDF disk cache paths include `v${aclVersion}` segmentation (`tidehand-project-pdfs/<host>/<principal>/v<aclVersion>/<sha256>.pdf`), and `ProjectHostCacheDocument` stores encrypted `pdfs` metadata entries under the same `(hostId, principalId, aclVersion)` security fence & 30-day TTL.
   - Offline opening verifies both the security fence and physical file existence on disk (clearing stale entries if the OS purged `cacheDirectory`) and falls back to fenced offline companion notes (`*.notes.md`). Explicit `FILE_NOT_FOUND` / `ACL_*` responses delete both index and disk `.pdf`.
3. **Mobile persistent offline project queue (`projectOfflineQueue.ts`)**:
   - Reuses the `durableOutbox.ts` AES-encrypted MMKV (`encryptedMetaStorage`) pattern with prefix `tidehand:project-outbox:v1:<hostId>` (registered in `LEGACY_ENCRYPTED_CACHE_PREFIXES`), crash recovery (`syncing -> queued_offline`), re-entrant flush coalescing, transient vs deterministic error classification, and conflict escalation (`FILE_CONFLICT -> conflict` without silent overwrite).
   - Persists offline share attachments outside OS-evictable `cacheDirectory` under `${documentDirectory}th-project-outbox/<hostId>/<entryId>/` and deletes all queued metadata and files on host revocation or ACL downgrade.
   - Enables offline submission on `/incoming-share` (with New Capture vs Append to Today's Journal mode) and flushes automatically inside `hydrateActiveHostFull` after E2EE handshake and ACL reconciliation.
