# Dynamic GitHub Runtime Verification Limits, First-Install Fallback, Diagnostics & Settings Retry

## Background

Production forensics on TideHand Desktop `v0.1.11` (`darwin-arm64`) uncovered why fresh environment setup reported `MODEL_RUNTIME_VERIFICATION_FAILED` (`运行时下载未通过校验。请重新下载。`) when installing **Antigravity CLI v1.5.28**:

1. **GitHub-hosted dynamic runtime updates inherited stale pinned `expandedLimit` ceilings (`src/main/models/runtimes/update-service.ts`, `src/main/models/runtimes/archive.ts`)**:
   - In `fetchUpstreamFor()`, npm-backed runtimes (`claude`, `opencode`) dynamically scaled `expandedLimit` from `pkgData.dist.unpackedSize * 1.35` (clamped to `MAX_DYNAMIC_EXPANDED_BYTES = 1 GiB`).
   - GitHub-backed runtimes (`antigravity`, `codex`, `pi`) omitted `expandedLimit` on `dynamicAsset` because the GitHub Releases API exposes compressed `size` rather than `unpackedSize`.
   - `buildDynamicRuntimeAsset()` spread `...pinned` and therefore retained the pinned manifest's old `expandedLimit` (`260_000_000` bytes from Antigravity CLI `v1.5.18`).
   - Antigravity CLI `v1.5.28` (`agy_cli_mac_arm64.tar.gz`, compressed `93,174,706` bytes) passed download size, SHA-256 (`ea9343ac…`), Mach-O architecture, `codesign --verify --strict`, `TeamIdentifier=EQHXZ8M8AV`, and `--version` (`1.5.28`), but its single binary uncompressed to **`269,566,160` bytes**, tripping `state.total > asset.expandedLimit` (`269,566,160 > 260,000,000`) inside `archive.ts` and failing closed with `MODEL_RUNTIME_VERIFICATION_FAILED`.
   - The Intel Mac package (`agy_cli_mac_x64.tar.gz`, `99.9 MB` compressed vs `280 MB` pinned `expandedLimit`) and future `codex` / `pi` releases face the exact same failure mode whenever upstream binary growth crosses the old pinned limit.

2. **Manual first-time installation in Settings did not fall back to the pinned baseline (`src/main/models/runtimes/update-service.ts`)**:
   - Automatic runtime preparation (`manager.ts:prepare()`) attempts the latest verified upstream asset first and automatically falls back to the pinned baseline if the dynamic candidate fails.
   - By contrast, `updateRuntime(id, 'latest')` (invoked by the Settings **Install** button when `source === 'missing'`) propagated the error directly without falling back to the pinned baseline, leaving initial setup blocked.

3. **Zero diagnostic context on verification failures and misleading Settings error UX (`download.ts`, `archive.ts`, `install.ts`, `probe.ts`, `manager.ts`, `ModelRuntimes.tsx`)**:
   - Nearly 30 `MODEL_RUNTIME_VERIFICATION_FAILED` throw sites emitted bare error codes with no stage/reason metadata, and `manager.ts` stripped `error.details` before rethrowing and logged nothing to the runtime log stream.
   - `ModelRuntimes.tsx` rendered `<ErrorNotice error={query.error() ?? action.error()} onRetry={query.refresh} />` as an unattributed page-top banner. Users could not tell which engine failed (often mistaking it for Codex CLI at the top of the list), and clicking **Retry** only called `query.refresh` instead of retrying the failed install/update action (leaving `action.error()` stuck on screen).

## Requirements & Contracts

### 1. Dynamic `expandedLimit` & Size Guard for GitHub Release Assets (`src/main/models/runtimes/update-service.ts`)

- Export `GITHUB_DYNAMIC_EXPANSION_MULTIPLIER = 4.5` and `computeGitHubDynamicExpandedLimit(downloadBytes: number, pinnedExpandedLimit?: number): number`:
  - Computes `Math.min(MAX_DYNAMIC_EXPANDED_BYTES, Math.max(pinnedExpandedLimit ?? 280_000_000, Math.ceil(downloadBytes * GITHUB_DYNAMIC_EXPANSION_MULTIPLIER)))`.
  - Preserves the hard `MAX_DYNAMIC_EXPANDED_BYTES` (`1 GiB`) zip-bomb ceiling while providing sufficient headroom for native binary growth (~2.5x–3.5x typical Mach-O/ELF/PE archive expansion).
- In `fetchUpstreamFor()` (`upstream.kind === 'github-latest'`):
  - Fail closed on missing, non-numeric, non-positive (`<= 0`), or oversized (`> MAX_DYNAMIC_DOWNLOAD_BYTES`, `512 MiB`) reported `size` so invalid or oversized metadata is never accepted for dynamic downloads.
  - Attach the computed `expandedLimit` to `dynamicAsset`.
- In `buildDynamicRuntimeAsset(pinned, dynamic)`:
  - Apply `computeGitHubDynamicExpandedLimit(dynamic.downloadBytes, pinned.expandedLimit)` as a defensive floor whenever `dynamic.expandedLimit` is omitted, ensuring no dynamic release can inherit an undersized pinned ceiling.

### 2. First-Install Pinned Baseline Fallback (`src/main/models/runtimes/update-service.ts`)

- In `updateRuntime(id, mode = 'latest')`:
  - Check `const existingManaged = await options.managed.readActiveManaged(id)` before calling `installSpecificAsset(id, dynamicRuntimeAsset)`.
  - If installing `dynamicRuntimeAsset` fails AND `!existingManaged` (first-time managed install) AND the error code is neither `MODEL_RUNTIME_CANCELLED` nor `MODEL_RUNTIME_DISK_FULL`:
    - Log a structured warning to `createLogger('models:runtimes', { stream: 'runtime' })` containing `runtime`, `dynamicVersion`, `pinnedVersion`, `errorCode`, and `reason`.
    - Fall back automatically to `await options.managed.restorePinned(id)`, refresh local inspection, emit `onChanged`, and return the ready snapshot.
  - If `existingManaged` already exists (explicit upgrade of an installed managed runtime), preserve strict error propagation rather than silently downgrading or masking an upgrade failure.
- In `manager.ts`:
  - Share a single `classifyRuntimeSetupErrorCode()` helper between `installSpecificAsset()` and `start()` so `ENOSPC`/`EDQUOT` failures during extraction or finalization consistently map to `MODEL_RUNTIME_DISK_FULL` instead of falling through to `MODEL_RUNTIME_SETUP_FAILED`.
  - In `prepare()`, mirror `updateRuntime()` by short-circuiting `MODEL_RUNTIME_DISK_FULL` without falling back to pinned and logging a structured `models:runtimes` warning whenever a dynamic first-install candidate fails and falls back to the pinned baseline.

### 3. Structured Verification Failure Diagnostics & Logging (`download.ts`, `archive.ts`, `install.ts`, `probe.ts`, `manager.ts`)

- Attach safe, structured, non-secret `details` (`{ stage, reason, ... }`) to `HostError('MODEL_RUNTIME_VERIFICATION_FAILED', details)` across the pipeline:
  - `download.ts`: `stage: 'download'` with explicit reasons (`invalid_sha256_manifest`, `invalid_sri_manifest`, `missing_digest_manifest`, `invalid_size_limit`, `invalid_content_length`, `content_length_exceeded`, `content_length_mismatch`, `download_size_exceeded`, `download_size_mismatch`, `sha256_mismatch`, `sri_mismatch`).
  - `archive.ts`: `stage: 'unpack'` distinguishing `expanded_limit_exceeded` (including `{ expandedBytes, expandedLimit }`) from `archive_entry_invalid`, `archive_entry_missing`, `zip_symlink_rejected`, `zip_entry_parse_failed`, and `tar_entry_type_rejected`.
  - `install.ts`: `stage: 'install'` with `resign_precheck_hash_mismatch` and `ad_hoc_resign_failed`.
  - `probe.ts`: `stage: 'verify'` with `not_regular_file`, `unsafe_permissions`, `team_id_mismatch`, and `codex_bundle_hash_mismatch`.
- In `manager.ts`:
  - Add `createLogger('models:runtimes', { stream: 'runtime' })`.
  - Log sanitized failure details (`runtime`, `version`, `code`, `stage`, `reason`, safe byte counts — never URL query strings or SAS tokens) whenever `installSpecificAsset` or `prepare` fails (excluding `MODEL_RUNTIME_CANCELLED`).
  - Preserve safe diagnostic `details` (augmented with `runtime` and `version`) when rethrowing `HostError(code, safeDetails)` instead of stripping `error.details`.

### 4. Settings UI Error Attribution, Inline Row Status & Real Retry (`ModelRuntimes.tsx`, `live.tsx`, `@tidehand/i18n`)

- Extend `ErrorNotice` (`src/renderer/ui/live.tsx`) with an optional `prefix?: string` prop rendered inline ahead of `formatted().message`, keeping the existing single-tier L2 `.inline-feedback` surface without nested boxes.
- In `ModelRuntimes.tsx`:
  - Record the last failed user action (`update` with `{ id, mode, displayName }`, `updateAll`, `check`, `source`, or `prefs`) and clear it when a new action starts or succeeds.
  - Attribute `action.error()` in the top `ErrorNotice` using the localized prefix (`{name}: ` / `{name}：`) whenever the failed action targeted a specific runtime.
  - Wire `ErrorNotice`'s `onRetry` to retry `query.refresh()` for query errors and to re-execute the exact failed action (`updateManaged`, `updateAll`, `checkUpdates`, `setSource`, or `updatePreferences`) for action errors.
  - Surface failed managed runtime state quietly in `statusSummary(tool)` (`Install failed` / `安装失败` when `source === 'missing'`, `Update failed` / `更新失败` otherwise, tone `danger`) whenever `tool.source` is `'missing'` or `'managed'` and the effective phase is `'failed'`, while preserving `tool.phase === 'pending_apply'` whenever no live install/update phase is actively running so stale `liveRuntimes` states never mask pending updates or leak onto local/override sources.
- Add matching `en` and `zh-CN` strings in `packages/i18n/src/catalogs/{en,zh-CN}/desktop/settingsModels.ts`:
  - `desktop.settingsModels.runtimesInstallFailed`
  - `desktop.settingsModels.runtimesUpdateFailed`
  - `desktop.settingsModels.runtimesActionErrorPrefix`

## Failure Handling & Security Impact

- **Zip-bomb & integrity protection preserved**: All archive path traversal checks, symlink rejections, root allowlists, entry count caps (`2,000`), hard `1 GiB` expanded ceiling, `512 MiB` download ceiling, SHA-256 / SRI checks, and macOS `codesign` + `TeamIdentifier` verification remain strictly fail-closed.
- **No secret leakage**: Diagnostic `details` and logs include only enum reasons, runtime IDs, semver strings, and byte counts — never signed download URL query parameters, tokens, or local user paths.
- **Backward compatibility**: Pinned baseline manifests in `assets.ts` remain intact; existing `HostError.code === 'MODEL_RUNTIME_VERIFICATION_FAILED'` assertions continue passing unchanged.

## Acceptance Criteria

1. `createRuntimeUpdateService` computes a scaled `expandedLimit` (clamped to `1 GiB`) for GitHub `github-latest` dynamic assets so Antigravity CLI `v1.5.28` (`93.17 MB` compressed, `269.57 MB` uncompressed) passes `unpackRuntime` cleanly on both `darwin-arm64` and `darwin-x64`.
2. Oversized GitHub assets exceeding `MAX_DYNAMIC_DOWNLOAD_BYTES` (`512 MiB`) are rejected from dynamic resolution, and extreme sizes still clamp `expandedLimit` to `MAX_DYNAMIC_EXPANDED_BYTES` (`1 GiB`).
3. Calling `updateRuntime(id, 'latest')` when no managed copy is installed falls back automatically to `restorePinned(id)` if dynamic installation fails (except on `MODEL_RUNTIME_CANCELLED` or `MODEL_RUNTIME_DISK_FULL`), while upgrades of already-installed managed runtimes continue to surface the error without downgrading.
4. `archive.ts`, `download.ts`, `install.ts`, `probe.ts`, and `manager.ts` preserve structured failure `details` (including `reason: 'expanded_limit_exceeded'`, `expandedBytes`, `expandedLimit`, `runtime`, `version`) and log structured warnings to the `models:runtimes` runtime logger.
5. `ModelRuntimes.tsx` attributes action errors to the failing runtime name, marks the failed row's status text with `danger` tone, and executes the failed action when clicking `Retry` on `ErrorNotice`.
6. Real-archive verification unpacking the cached official Antigravity CLI `v1.5.28` (`agy_cli_mac_arm64.tar.gz`, `269,566,160` bytes) through `unpackRuntime` with a `buildDynamicRuntimeAsset`-derived `expandedLimit` succeeds cleanly.
7. Targeted unit tests, `pnpm check`, and `pnpm check:system-skills` pass cleanly.
