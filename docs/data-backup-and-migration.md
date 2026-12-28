# Data Backup, Storage Overview, and Cross-Machine Migration

TideHand stores structured workspace state in SQLite alongside file-backed user assets (chat attachments, managed skills, turn-change snapshots, plugins, custom themes, preferences, and optional default BOT workspaces). This document describes the local snapshot backup engine, custom snapshot storage location, storage overview with database space reclamation, and cross-machine migration archives.

## 1. Snapshot Storage Location

- **Default directory**: `<dataRoot>/backups`.
- **Custom location**: Configurable in **Settings → Data & Backup → Snapshot location** (local desktop only; locked in remote view).
- **Persistence outside SQLite**: Custom backup paths are stored in `<userDataDir>/backup-location.json` (`0600`) so the Startup Recovery Window can locate and restore external snapshots even if `workspace.sqlite` is unreadable.
- **Safety rules**:
  - Rejects `<dataRoot>` (other than default `<dataRoot>/backups`), `<userAssetsRoot>`, filesystem roots, and OS system directories.
  - When a user selects an existing non-empty folder that is not already a TideHand backup directory, TideHand isolates snapshots inside a `TideHand Backups/` subfolder to avoid colliding with unrelated files.
  - When changing or resetting the snapshot directory while snapshots exist, the user chooses between **Move existing snapshots** (copy + verify + clean old directory) and **Save only new snapshots here**.
  - If a configured external drive is disconnected during an automatic pre-migration backup, TideHand falls back to `<dataRoot>/backups` so app upgrades are never blocked; manual backups surface a clear unavailable-directory error.
  - Pre-restore safety archives (`pre-restore-*`) always remain on the `<dataRoot>` volume under `<dataRoot>/backups` to prevent cross-volume rename (`EXDEV`) failures.

## 2. Snapshot v2 Contents, Deduplication, and Integrity

Each v2 snapshot directory (`manual-<schema>-<ts>-<uuid>` or `schema-<schema>-<ts>-<uuid>`) includes:

- `workspace.sqlite` — consistent `VACUUM INTO` snapshot verified with `PRAGMA quick_check`.
- `artifacts/` — indexed runtime artifact blobs.
- **Deduplicated chat attachments** — all indexed files in `<dataRoot>/attachments/` stored once by SHA256 inside `<backupDir>/_blobs/<prefix>/<sha256>` and referenced from `manifest.json`, with automatic garbage collection when snapshots are deleted or pruned.
- `skills/` — managed skills from `userAssetsRoot/skills/`.
- `turn-changes/`, `browser-screenshots/`, `plugins/`, `themes/`.
- `configs/` — `appearance.json`, `telemetry-preferences.json`, and local desktop preference/lock/client state files.
- `bots/` — default BOT workspace files from `userAssetsRoot/bots/` (**opt-in** on manual snapshots; excluded from automatic pre-migration snapshots for fast startup).
- `manifest.json` — format version, schema version, entity counts (`bots`, `sessions`, `messages`, `memories`, `attachments`, `skills`), included sections, and total size.
- `SHA256SUMS` — per-file SHA256 digests verified before any restore is applied.

### Retention and Disk Protection

- Before writing a snapshot, TideHand checks available disk space (`statfsSync`) and requires at least `1.5×` the estimated snapshot size.
- Automatic pre-migration snapshots are pruned by both count (**newest 10**) and total byte budget (**`max(1.5 × currentDbBytes, 3 GiB)`**), always preserving at least the newest automatic snapshot.
- Manual snapshots are never automatically deleted.
- Up to **5** `pre-restore-*` archives are retained under `<dataRoot>/backups`.
- Legacy v1 snapshots remain fully listable, restorable, and deletable.

## 3. Storage Overview and Space Reclamation

- **Storage Overview** reports live disk usage across **Database** (SQLite + WAL + reclaimable freelist), **Attachments & Artifacts**, **Local Backups**, **Runtimes & Cache**, and **BOT Workspaces**, together with free disk space.
- **Reclaim Space** checks available disk headroom (`≥ 1.25×` database size), runs `PRAGMA wal_checkpoint(TRUNCATE)` and `VACUUM`, and reports exact bytes reclaimed.

## 4. Cross-Machine Migration Archives (`.thbackup`)

Local snapshots rely on OS Keychain encryption (`Electron safeStorage`) for `secret_material`, which cannot be decrypted on another computer. Cross-machine migration archives solve device transfers cleanly:

- **Container format**: Streaming `.thbackup` archive with plaintext `migration-manifest.json` (enabling instant pre-import inspection) plus either `payload.tar.gz` (portable mode without secrets) or `payload.tar.gz.enc` (passphrase-encrypted mode using streaming `AES-256-GCM` with `scrypt` key derivation).
- **Secret portability**:
  - **Encrypted with passphrase (min 8 characters)**: Decrypts `secret_material` on export into the encrypted payload only and re-encrypts each secret with the destination machine's OS Keychain on import.
  - **Portable without secrets**: Strips `secret_material` completely so the archive contains zero API keys or tokens.
- **Clean destination hygiene**:
  - Strips device-bound pairings and host locks (`remote_devices`, host Relay identity tokens in `remote_settings`, `app-lock.*`, and `remote-client-*`).
  - Automatically rewrites `sourceUserAssetsRoot` absolute path prefixes in `skills` and `bots` records to the destination machine's `userAssetsRoot`.
  - Rejects archives targeting a newer database schema version, archives with unsafe paths/symlinks, or archives failing SHA256/AEAD authentication.
  - Archives existing live workspace data into `<dataRoot>/backups/pre-restore-*` before applying the import and prompts for restart.
