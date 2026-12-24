# Skill Full-Package Remote Installation, Decoupled Size Limits, and Trash Cleanup

## Overview

This document specifies the design and acceptance criteria for fixing TideHand's Skill installation pipeline across both manual UI flows (Online Registry, GitHub URL, Local ZIP/Directory) and BOT tool flows (`install_skill`, `create_skill`, `read_skill`), as well as managed Skill removal and error reporting UX.

### Background & Root Causes

Real-world installation of community Skills (exemplified by `heyixuan2/bambu-studio-ai`) exposed five compounding defects:

1. **Manifest size ceiling coupled to prompt budgets (`24 KB`)**: `MAX_SKILL_MANIFEST_BYTES = 24_000` rejected legitimate `SKILL.md` manifests (e.g., ClawHub `bambu-studio-ai` v1.0.1 is 32,586 bytes) even though TideHand's startup catalog and inline prompt injection already enforce independent small budgets (`160` codepoints per description, `8,000` catalog chars, `16,000` inline chars).
2. **Remote installation only fetched `SKILL.md`**:
   - ClawHub installation only requested `/api/v1/skills/<slug>/file?path=SKILL.md` and ignored ClawHub's native ZIP package endpoint `GET /api/v1/download?slug=<slug>`.
   - GitHub / Skills.sh companion fetching explicitly skipped repository-root `SKILL.md` (`parts.length < 5`), blocked executable script extensions (`.py`, `.sh`, `.js`, `.ts`, etc.), and capped companions at 16 files / 256 KB. Consequently, BOT `install_skill` reported success while writing only an unusable bare `SKILL.md` shell without `scripts/`.
3. **Package file-count and archive ceilings too tight (`200` files / `10 MB`)**: Standard Skill repositories with tests/fixtures (e.g., `heyixuan2/bambu-studio-ai` with 372 files / 1.89 MB) hit `RESOURCE_TOO_LARGE` even when imported manually via ZIP. Furthermore, ZIP extraction rejected cache directories (`.git`, `node_modules`, `__pycache__`, `.venv`) instead of skipping them like local directory collection does.
4. **Opaque errors and broken retry binding**: `RESOURCE_TOO_LARGE` and 7 `SKILL_*` host error codes were missing from `@tidehand/i18n`, degrading to a generic `"Something went wrong."` + raw code badge while discarding `maxBytes`/`actualBytes`/`maxFiles`/`path` details. In `SkillRegistryModal`, the error banner's Retry button re-ran search instead of retrying the failed install/preview.
5. **Lifecycle gaps**:
   - `skills.remove` only soft-deleted the SQLite row (`status: 'removed'`) and left `<dataRoot>/skills/<slug>` orphaned on disk, causing spurious `SKILL_OVERWRITE_REQUIRED` errors on subsequent ZIP re-imports.
   - `read_skill` lacked `startLine`/`endLine` pagination for larger `SKILL.md` files.

### Design Principles

- Decouple on-disk/archive ceilings (`128 KB` manifest, `50 MB` package, `1,000` files) from prompt-injection budgets (`16 KB` inline, `8 KB` catalog) so large community Skills install cleanly without bloating LLM context.
- Unify archive filtering, transactional staged extraction, POSIX executable-bit preservation, and OS Trash-based removal for managed Skills while never modifying external linked directories.

---

## Design

### 1. Decoupled Budget & Limit Constants (`src/main/skills/limits.ts`)

| Constant                               | Previous                          | New                                   | Scope                                                                                                              |
| -------------------------------------- | --------------------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `MAX_SKILL_MANIFEST_BYTES`             | `24_000`                          | `128 * 1024` (128 KB)                 | `SKILL.md` storage, preview, archive inspection, local reads, watcher refresh                                      |
| `MAX_SKILL_ARCHIVE_BYTES`              | `10 MiB`                          | `50 MiB`                              | Compressed download and expanded package total size                                                                |
| `MAX_SKILL_PACKAGE_FILES`              | `200`                             | `1_000`                               | Valid files per Skill package (after ignoring cache/VCS dirs)                                                      |
| `MAX_SKILL_SINGLE_FILE_BYTES`          | none                              | `10 MiB`                              | Single companion file ceiling inside a package                                                                     |
| `MAX_SKILL_COMPANION_DEPTH`            | `4`                               | `8`                                   | Directory traversal depth for `listSkillCompanionFiles` and `read_skill_file`                                      |
| `MAX_SKILL_COMPANION_LIST_FILES`       | `200`                             | `500`                                 | Companion file listing ceiling                                                                                     |
| `MAX_SYNTHESIS_REWRITABLE_SKILL_BYTES` | `MAX_SKILL_MANIFEST_BYTES - 2000` | `22_000` (pinned; draft cap `24_000`) | Post-session skill learning synthesis and suggestion drafts stay capped so large third-party manifests never bloat |
| `MAX_REQUIRED_SKILL_INLINE_CHARS`      | `16_000`                          | `16_000` (unchanged)                  | Startup required-pin inline prompt budget                                                                          |
| `MAX_MENTIONED_SKILL_INLINE_CHARS`     | `16_000`                          | `16_000` (unchanged)                  | `@skill` inline prompt budget                                                                                      |
| `MAX_SKILL_CATALOG_CHARS`              | `8_000`                           | `8_000` (unchanged)                   | Startup catalog index prompt budget                                                                                |

### 2. Unified Archive Extraction & Subdirectory Cropping (`src/main/domains/skill-package.ts`)

- Extend `readSkillArchive(bytes, options?: { subDir?: string })` to:
  - Support extracting either the full root Skill or a specific `subDir` inside a monorepo ZIP (e.g. `skills/pdf` inside `anthropics/skills`), stripping both the single top-level wrapper folder and `subDir/`.
  - Skip non-runtime VCS/cache/OS metadata entries (`__MACOSX`, `.DS_Store`, `._*`, `.git/`, `node_modules/`, `__pycache__/`, `.pytest_cache/`, `.mypy_cache/`, `.ruff_cache/`, `.venv/`, `venv/`) via `isIgnorableArchiveEntry`, matching `collectSkillDirectory`.
  - Keep strict `SKILL_FILE_FORBIDDEN` rejection for path traversal, absolute paths, NUL bytes, symlinks, `.env*`, private key files, sensitive workspace paths, and nested archives inside selected files.
  - Attach structured details (`limitKind`, `maxBytes`, `actualBytes`, `maxFiles`, `actualFiles`, `path`) to every `RESOURCE_TOO_LARGE` error.
  - Detect runtime dependency hints (`detectSkillDependencyHints`) from `requirements.txt`, `pyproject.toml`, `package.json`, and `SKILL.md` frontmatter (`metadata.openclaw.requires` / `install` / `compatibility`).

### 3. Full-Package Remote Fetcher (`src/main/domains/skill-remote-package.ts`)

- **ClawHub**:
  - Primary path: stream `GET https://clawhub.ai/api/v1/download?slug=<slug>` up to `MAX_SKILL_ARCHIVE_BYTES` (`redirect: 'error'`), unpack with `readSkillArchive`, inspect via `inspectSkillPackage`, and compute deterministic `bundleDigest` (SHA-256 across sorted file paths, executable flags, and byte contents).
  - Fallback path: if `/api/v1/download` returns 404 or non-ZIP, fall back to `fetchClawHubSkillMarkdown` (bounded to `MAX_SKILL_MANIFEST_BYTES = 128 KB`) with `packageKind: 'manifest_only'`.
- **GitHub / Skills.sh / Curated**:
  - Resolve manifest location (`owner`, `repo`, `ref`, `subDir`) via candidate probes (default branch candidates or explicit ref) or GitHub Tree discovery.
  - Primary path: stream `GET https://codeload.github.com/<owner>/<repo>/zip/<ref>` (direct HTTP 200 without redirects, avoiding GitHub API rate limits) and extract `subDir` via `readSkillArchive(zipBytes, { subDir })`, preserving all `scripts/`, `references/`, `assets/`, and POSIX executable bits.
  - Fallback path: when a monorepo archive exceeds `50 MB` or `codeload` fails for a small `subDir`, fall back to GitHub Tree API + bounded concurrent `raw.githubusercontent.com` download of the `subDir` files (preserving executable `100755` mode), or manifest-only fallback when GitHub API is rate-limited.
- **TOCTOU Prevention & Reuse Cache**:
  - Maintain a bounded in-memory LRU cache (max 8 packages, 100 MB total, 5-minute TTL) keyed by `bundleDigest`.
  - Previews return `{ name, description, content, resolvedUrl, slug, sourceKind, source, packageKind, fileNames, scriptFiles, totalBytes, bundleDigest, dependencyHints, alreadyExists, existingSkillName }`.
  - Installs verify `expectedBundleDigest` (or `expectedContentDigest` for backward compatibility) and reuse the exact reviewed package without re-downloading.

### 4. Unified Package Installation & Managed Trash Cleanup

- **`skills.installFromRegistry` & `skills.installFromGitHub`** (`src/main/domains/skills/installers.ts`):
  - Reuse the same atomic staged package installer (`writeStagedSkillPackage` + `swapStagedSkillDirAtomically`) as `skills.installFromZip`, preserving all companion scripts/assets and POSIX executable bits.
  - Enforce `SKILL_SCRIPTS_CONFIRM_REQUIRED` when `inspected.scriptFiles.length > 0 && input.confirmScripts !== true` (only prompting when scripts exist; pure-text Skills remain one-click).
  - Enforce `SKILL_OVERWRITE_REQUIRED` only when an **active** (non-removed) managed Skill exists at `targetDir`; clean up historical orphaned directories left by previous soft-deletes automatically.
  - Emit optional lightweight install phase progress updates (`skills.getInstallProgress` / IPC status) for multi-MB downloads.
- **`skills.remove`** (`src/main/domains/skills.ts`):
  - For `origin === 'managed'` Skills whose resolved root is strictly inside `<dataRoot>/skills/` (non-symlink), move the directory to OS Trash via injected `options.trashItem` (Electron `shell.trashItem`), falling back to `rmSync(..., { recursive: true, force: true })` if Trash is unavailable.
  - Never delete external `linked` or `shared_home` source directories.

### 5. BOT Tool Upgrades (`install_skill`, `read_skill`)

- **`install_skill`** (`src/main/domains/skill-remote-tools.ts`):
  - Pre-flights via `fetchRemoteSkillPackage`, escalating approval tier to `L3_destructive` (`high` risk, listing `scriptFiles`, `fileCount`, `totalBytes`) when scripts are present and keeping `L2_confirm` for pure-text Skills.
  - Supports optional `overwrite?: boolean` (with explicit confirmation) to upgrade or replace an existing managed Skill.
  - Returns `{ installed, skillId, name, slug, sourceKind, packageKind, fileCount, totalBytes, scriptFiles, companionFiles, dependencyHints, bundleDigest, updatedSelf, controlActionId }`.
- **`read_skill`** (`src/main/domains/skill-lifecycle-tools.ts`):
  - Adds optional `startLine?: number` and `endLine?: number` parameters (1-based inclusive) plus `totalLines`, `startLine`, `endLine`, `truncated`, and continuation hint when output exceeds the single-call soft window (`16_000` chars).

### 6. Human-Readable Errors & Desktop Registry UX (Phase 1 + Phase 2)

- **`@tidehand/i18n`**:
  - Add parameterized formatting in `formatHostError` for `RESOURCE_TOO_LARGE` (`limitKind`: `skill_manifest`, `skill_archive`, `skill_files`, `skill_single_file`, and generic `maxBytes`) plus localized Chinese and English messages for `SKILL_MANIFEST_REQUIRED`, `SKILL_ARCHIVE_INVALID`, `SKILL_FILE_FORBIDDEN`, `SKILL_DOWNLOAD_FAILED`, `SKILL_SOURCE_INVALID`, `SKILL_ALREADY_EXISTS`, and `SKILL_CONTENT_CHANGED`.
- **Desktop `SkillRegistryModal` & `InstallGitHubSkillModal`** (extracted to `src/renderer/features/settings/SkillRegistryModal.tsx`):
  - Fix Retry button binding by separating search errors from install/preview action errors; clicking Retry retries the failed install/preview action directly.
  - Group/deduplicate cross-registry entries sharing the same canonical Skill identity (e.g., ClawHub + Skills.sh for `heyixuan2/bambu-studio-ai`) with source chips and one-click source switching when multiple mirrors exist.
  - Show phased install status (`Fetching package…` / `Installing…`) for remote archives.
  - When installing a remote Skill containing scripts or overwriting an existing Skill, present an inline confirmation panel showing file count, total size, script file chips, and explicit confirmation checkboxes (pure-text Skills install in one click without extra modal friction).
  - Show post-install summary including file/script counts and detected runtime dependency hints (e.g., `requirements.txt`, Python/Node requirements) with a concise guidance note.

### 7. System Skills & Product Catalog Sync

- Update `resources/system-skills/tidehand-skill-manager/SKILL.md` with full-package remote installation, script confirmation, `read_skill` line pagination, and dependency setup guidance.
- Record a new monotonic version entry under `resources/system-skills/_versions/`.
- Update `src/main/capabilities/product-catalog.ts` (`skills` entry) and pass `pnpm check:system-skills`.

---

## Acceptance Criteria

1. Searching `bambu-studio-ai` in Desktop Online Registry and installing the ClawHub entry (`SKILL.md` = 32,586 bytes, 49 files including `scripts/*.py`) triggers inline script confirmation and installs all 49 files cleanly without `RESOURCE_TOO_LARGE`.
2. Installing `heyixuan2/bambu-studio-ai` via BOT `install_skill` (Skills.sh, ClawHub, or GitHub) downloads the complete package (including `scripts/*.py`, `references/*.md`, `assets/*.json`, `requirements.txt`), prompts with the script inventory, and registers all files.
3. Importing a 372-file / 1.89 MB GitHub repository ZIP via local ZIP import succeeds without hitting the previous 200-file ceiling.
4. Removing a managed Skill moves `<dataRoot>/skills/<slug>` to OS Trash (falling back to removal when Trash is unavailable) so re-installing does not produce spurious overwrite prompts; external linked Skills remain untouched on disk.
5. `read_skill` supports `startLine`/`endLine` pagination and reports `totalLines` / `truncated` cleanly on large `SKILL.md` files.
6. Every Skill limit/validation error displays a clear localized Chinese/English message with actual vs. limit metrics; clicking Retry in `SkillRegistryModal` retries the failed operation.
7. All repository gates (`pnpm check`, `pnpm test:mobile`, desktop build) pass with zero regressions.
