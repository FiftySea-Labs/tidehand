# Project Folder View Mode Memory (Desktop & Mobile)

## 1. Overview & Motivation

In TideHand Projects, users frequently organize directories with different visual workflows—such as List, Table, Gallery, and Calendar, and inside Calendar switching between Month Grid (`month`) and Chronological Timeline (`timeline`) or picking a preferred date/axis field (`date`, `due`, `updated`, etc.).

Previously:

- **Desktop (`ProjectFileStage` & `ProjectFolderCalendarView`)**: Both `folderMode` (`list | table | gallery | calendar`) and Calendar's `subMode` (`auto | month | timeline`) and `selectedField` lived purely in transient Solid signals. Switching to a file or another folder, switching between Calendar and another view, or restarting Desktop reset the folder back to `pickSmartFolderViewMode` and `'auto'` (defaulting ISO-date folders to Month Grid).
- **Mobile (`MobileProjectFileBrowser` & `MobileProjectCalendarView`)**: `viewMode` lived in transient React state reset on every `relDir` change, and `MobileProjectCalendarView` did not yet expose a Month vs Timeline sub-mode switcher for ISO-date folders.

This specification introduces **per-folder display mode memory** across Desktop and Mobile so every project folder remembers the user's chosen view mode (`list | table | gallery | calendar`), Calendar sub-mode (`month | timeline`), and selected date field, while keeping the project's on-disk files and Git working tree completely untouched.

## 2. Design Principles

To keep per-folder display preference memory fast, predictable, and safe across local and remote workspaces, the design follows three principles:

1. **Client-local versioned storage** (`localStorage` on Desktop; MMKV on Mobile) scoped by host, project, and folder path rather than mutating shared project configuration files.
2. **Pure, storage-injectable domain helpers** with strict runtime schema validation, defensive JSON parsing (silent fallback on malformed data), and unit testability without DOM or native runtime dependencies.
3. **Explicit-action-only writes** so automatic smart defaults or temporary capability fallbacks never clobber or pollute user preferences.

## 3. Architecture & Storage Contract

### 3.1 Why Client-Local Persistence (Not `.tidehand/project.json`)

Persisting per-folder UI view choices in client-local storage (`localStorage` on Desktop, `tidehand.prefs.v1` MMKV on Mobile) rather than `.tidehand/project.json`:

- Works identically for **all ACL tiers** (`owner`, `collaborate`, and `view_only` shared members) and **offline** sessions.
- **Never dirties Git-tracked project directories** when a user simply toggles between Table, Month Calendar, and Timeline.
- Lets Desktop wide screens and Mobile compact viewports independently keep their most ergonomic view for each folder while preserving `manifest.propertySchemas[dir].defaultView` as the authoritative template/project default.
- Delivers **0ms synchronous hydration** on mount and folder navigation with zero flash-of-wrong-view and zero extra `listTimeline` round-trips.
- Requires **zero Remote Protocol changes** (100% backward-compatible with `projects-v6`).

### 3.2 Shared Domain Module (`@tidehand/composer-kit`)

Add `packages/composer-kit/src/project-folder-view-prefs.ts` exported from `@tidehand/composer-kit`:

```ts
export type ProjectFolderViewModePref = 'list' | 'table' | 'gallery' | 'calendar';
export type ProjectCalendarSubModePref = 'month' | 'timeline';

export interface ProjectFolderViewPreference {
  viewMode?: ProjectFolderViewModePref;
  calendarSubMode?: ProjectCalendarSubModePref;
  calendarDateField?: string;
  updatedAt: number;
}
```

- **Storage key per host**: `tidehand:project-folder-views:v1:${normalizedHostId}` (defaults to `'local'` when empty).
- **Folder entry key**: `${projectId}::${normalizedRelDir}` where `normalizedRelDir` normalizes `\` to `/` and strips leading/trailing `/` (`''` denotes the project root).
- **Schema validation**:
  - `viewMode` must be in `{'list', 'table', 'gallery', 'calendar'}`.
  - `calendarSubMode` must be in `{'month', 'timeline'}`.
  - `calendarDateField` must match `/^[a-zA-Z0-9_-]{1,64}$/` (consistent with `sanitizePropertySchemas` in `src/main/domains/projects/manifest.ts`).
- **Bounded LRU eviction**: At most `MAX_FOLDER_VIEW_PREF_ENTRIES_PER_HOST = 300` entries per host; on write, oldest entries by `updatedAt` are evicted so storage stays bounded (~30 KiB max per host).
- **Merge-on-write (`patchProjectFolderViewPref`)**: Updating `calendarSubMode` or `calendarDateField` preserves an existing `viewMode`, and switching `viewMode` (e.g. `calendar` -> `list` -> `calendar`) preserves the folder's saved `calendarSubMode` and `calendarDateField`.
- **Host revocation / unpair cleanup**: `clearProjectFolderViewPrefsForHost(storage, hostId)` removes the host's bucket in O(1) (`removeItem`).

### 3.3 Platform Adapters

1. **Desktop (`src/renderer/features/projects/editor/projectFolderViewPrefs.ts`)**:
   - Wraps `@tidehand/composer-kit` over `window.localStorage` (backed by a raw-string-keyed parsed-bucket cache and a reactive invalidation epoch signal so clearing a host immediately drops mounted overrides).
   - Wired into `src/renderer/app/App.tsx` host-revocation / unpair / ACL-change cleanup alongside `clearProjectDraftsForHost`.
2. **Mobile (`apps/mobile/src/features/projects/projectFolderViewPrefs.ts`)**:
   - Wraps `@tidehand/composer-kit` over `getSharedMobilePrefsStorage()` (`tidehand.prefs.v1` MMKV) with synchronous `getItemSync` reads, immediate write-through mirror, parsed-bucket caching, and `useSyncExternalStore` invalidation epoch on host cleanup.
   - Wired into both `apps/mobile/src/context/remote-app/useHostLifecycleActions.ts` (user unpair and local cache clear) and `apps/mobile/src/context/remote-app/useMultiHostPool.ts` (`onHostRevoked` server-initiated revocation).

## 4. Interaction & Resolution Rules

### 4.1 Folder View Mode Resolution Precedence

When opening or switching to `(hostId, projectId, relDir)`:

1. **Saved user preference** (`pref.viewMode`) — applied synchronously before directory data finishes loading.
2. **Manifest directory default** (`manifest.propertySchemas[dir].defaultView`, exact or ancestor prefix match).
3. **Smart directory heuristic** (`pickSmartFolderViewMode` on Desktop: `gallery` if >= 60% images, `table` if >= 2 frontmatter files, else `list`; `'list'` fallback on Mobile).

Stale directory query responses (where `normalizeProjectFolderRelDir(data.relDir) !== normalizeProjectFolderRelDir(currentRelDir)`) are ignored so switching folders never applies folder A's heuristic to folder B.

### 4.2 Calendar Sub-Mode (`month` | `timeline`) & Date Field Resolution

When entering Calendar view for `(hostId, projectId, relDir)`:

1. Synchronously restore `subMode = pref.calendarSubMode ?? 'auto'` and `selectedField = pref.calendarDateField`.
2. Compute `effectiveMode`:
   - If `data.axisKind === 'narrative'`, **always** display `'timeline'` (narrative axes like `timeline_day` / `chapter` have no Gregorian calendar dates, and the Month/Timeline toggle is hidden). This display override does **not** overwrite the saved `calendarSubMode`.
   - Otherwise, use `subMode` when `'month'` or `'timeline'`, defaulting to `'month'` when `'auto'`.
3. **Single-fetch guarantee**: Because `subMode` is hydrated synchronously before `projects.files.listTimeline` runs, folders saved as `'timeline'` omit `dateFrom`/`dateTo` bounds on the very first request (no flicker or double-fetch).
4. **Transient states intentionally not persisted**: Viewed calendar month (`year`/`month`, always opens on today's month), Mobile selected day highlight (`selectedIso`), and search queries remain transient.

### 4.3 Mobile Parity (Month / Timeline Switcher)

In `apps/mobile/src/features/projects/MobileProjectCalendarView.tsx`:

- Add a compact Month (`月历` / `Month`) | Timeline (`时间轴` / `Timeline`) segmented toggle when `data?.axisKind !== 'narrative'`, using new i18n keys `mobile.projects.calendarModeMonth` and `mobile.projects.calendarModeTimeline`.
- In `month` mode (`axisKind === 'iso_date'`), query with visible month bounds (`dateFrom`/`dateTo`) and show the compact month grid + selected day / current month rail.
- In `timeline` mode, omit `dateFrom`/`dateTo` bounds, hide the month grid, and show the full chronological timeline rail (matching Desktop).
- In `MobileProjectFileBrowser`, temporary capability degradation (e.g., offline when `supportsV6` is false, or empty table/gallery) still falls back visually to `list` without overwriting the saved preference.

### 4.4 Explicit-Action-Only Persistence

- Preferences are written **only** when the user clicks/taps a view mode tab/button, switches Month/Timeline, or selects a date field.
- Smart defaults, manifest defaults, and offline/capability fallbacks never write to storage.

## 5. Failure Handling

- Storage unavailable (private mode, SSR, Node tests, quota exceeded): all reads return `null`, all writes fail silently without throwing, and UI falls back seamlessly to manifest/smart defaults.
- Corrupted JSON or invalid enum values in storage: malformed entries are dropped cleanly; valid sibling entries are preserved when possible or reset cleanly on next write.
- Host unpair or revocation: the entire host bucket is removed in O(1) so no stale project IDs or relative folder paths remain on disk.

## 6. Acceptance Criteria

1. On Desktop, changing any project folder between `list`, `table`, `gallery`, and `calendar` persists across switching to files/other folders, switching projects, and restarting the app.
2. On Desktop, changing a folder's Calendar sub-mode between **Month (`月历`)** and **Timeline (`时间轴`)** (and/or changing the date field) persists across switching folders, switching away to List/Table/Gallery and returning to Calendar, and restarting the app, without firing a redundant Month-bounded query first.
3. On Mobile, changing a folder's view mode (`list | table | gallery | calendar`), switching between **Month (`月历`)** and **Timeline (`时间轴`)**, and selecting a date field all persist across folder navigation and app restarts via MMKV (`tidehand.prefs.v1`), while gracefully degrading offline without erasing saved preferences.
4. Different folders within the same project, identically named folders across different projects, and different hosts (`local` vs remote `hostId`) maintain independent preferences; unpairing/revoking a remote host clears its stored preferences.
5. Narrative-axis folders (`axisKind === 'narrative'`) always display in Timeline mode without getting stuck in an empty Month grid, and project files / `.tidehand/project.json` remain completely untouched.
6. All unit tests (`@tidehand/composer-kit`, Desktop, Mobile) and workspace verification gates (`lint`, `typecheck`, `check:i18n`, `check:code-health`, `check:system-skills`, `test`, `test:ui`, `test:mobile`, `build:desktop`) pass.
