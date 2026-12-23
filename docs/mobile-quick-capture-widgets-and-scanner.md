# Mobile OS Quick-Capture Widgets, Siri App Intents, Native Document Scanner & `/quick-capture` Offline Queue

## Overview

This feature brings OS-level zero-friction capture entries to TideHand Mobile across iOS and Android without requiring extra Apple App Extension signing profiles or heavy bundled native dependencies:

1. **iOS Home & Lock Screen Quick-Capture Widgets** compiled directly into the existing `TideHandLiveActivityWidget` WidgetKit extension (`${BUNDLE_ID}.live-activity-widget`, App Group `group.com.fiftysea.tidehand.mobile`).
2. **Siri Shortcuts / App Intents (iOS 16+) & Android Home Screen Quick-Capture Widget** packaged in the local Expo module `apps/mobile/modules/tidehand-quick-capture/`.
3. **Native Multi-Page Document Scanner Camera** packaged in the local Expo module `apps/mobile/modules/tidehand-doc-scanner/` (iOS `VisionKit` + `PDFKit`, Android ML Kit Document Scanner with automatic zero-GMS camera fallback).
4. **Offline-First `/quick-capture` Screen, Deep Links & Media Drop Offline Queue** integrated with `projectOfflineQueue` (`append_note`, `create_note`, `share_drop`) and strict privacy fences.

## Deep-Link Contract

- Scheme: `tidehand://quick-capture` (also supported under host-scoped `tidehand://host/<hostId>/quick-capture`).
- Query parameters (sanitized by `interceptIncomingDeepLink` in `apps/mobile/src/transport/pairIntentStore.ts`):
  - `mode`: `'daily' | 'note' | 'voice' | 'scan'` (invalid values default to `'daily'`).
  - `projectId`: optional valid route segment (rejects path traversal segments `.`, `..`, `/`, `\`).
  - `text`: optional URL-encoded prefill text (NUL-stripped, bounded to `2,000` characters).
- Android `app.config.ts` `intentFilters` declares both `projects` and `quick-capture` hosts under `tidehand://`.

## Widget & App Intents Behavior

### iOS WidgetKit Extension (`TideHandQuickCaptureWidget.swift`)

- Compiled alongside `TideHandLiveActivityWidget.swift` via `apps/mobile/plugins/with-live-activity-widget.js` (`SOURCE_FILES` array) and registered inside `TideHandLiveActivityWidgetBundle`.
- Uses `#available(iOSApplicationExtension 17.0, *)` guards around iOS 17+ WidgetKit APIs (`containerBackground`, `contentMarginsDisabled`) so the extension compiles cleanly against deployment target iOS 16.2+.
- Families supported:
  - Lock Screen: `accessoryCircular`, `accessoryRectangular`, `accessoryInline`.
  - Home Screen: `systemSmall`, `systemMedium` (Editorial warm-stone / warm-obsidian surfaces reusing `TideHandPalette` and `ClaspTideMarkView`).
- Reads minimal non-sensitive JSON snapshot from App Group `UserDefaults(suiteName: "group.com.fiftysea.tidehand.mobile")`:
  - `{ defaultProjectId, defaultProjectName, appLockEnabled, todayCaptured, updatedAt, locale }`.
  - **Never stores or reads note, diary, or conversation content.**

### Siri Shortcuts / App Intents (`tidehand-quick-capture`)

- `TideHandQuickCapture.podspec` weak-links `AppIntents` and `WidgetKit` so iOS 15.1 builds compile cleanly.
- Guarded by `#if canImport(AppIntents)` and `@available(iOS 16.0, *)`:
  - `QuickJournalIntent` (optional dictated `noteText`, opens `tidehand://quick-capture?mode=daily&text=...`).
  - `QuickVoiceCaptureIntent` (opens `tidehand://quick-capture?mode=voice`).
  - `QuickScanDocIntent` (opens `tidehand://quick-capture?mode=scan`).
  - `TideHandAppShortcutsProvider` with English and Simplified Chinese phrases.
- Every intent sets `openAppWhenRun = true` so foreground launch always passes through `AppLockGate`, and persists its deep-link URL in the thread-safe `QuickCapturePendingIntentStore` (`NSLock`) alongside `onPendingIntentUrl` / `consumePendingIntentUrl()` so cold-start launches never drop dictated `noteText` or deep-link modes.

### Android Home Widget (`tidehand-quick-capture`)

- `TideHandQuickCaptureWidgetProvider` renders a warm-stone Editorial Home Screen widget (light & dark variants) with distinct `PendingIntent` `requestCode` values and `FLAG_IMMUTABLE` per action button (`daily`, `voice`, `scan`, `note`).
- Reads non-sensitive metadata from `SharedPreferences` (`tidehand_quick_capture_widget`), hiding the project name whenever `appLockEnabled` is true.
- Includes consumer R8/ProGuard keep rules (`proguard-rules.pro`).

## Native Document Scanner (`tidehand-doc-scanner`)

- Unified JS API: `scanDocument(options?: { maxPages?: number; outputFormat?: 'images' | 'pdf' }) -> Promise<{ cancelled, pages, pdfUri?, engine }>`.
- **iOS (`VisionKit` + `PDFKit`)**:
  - Weak-links `VisionKit` and `PDFKit`; checks `VNDocumentCameraViewController.isSupported` (returns unsupported on Simulator/unsupported hardware so JS falls back cleanly).
  - Writes JPEG pages (`0.88` quality) to `${cachesDirectory}/tidehand-scans/<uuid>/page-001.jpg` (never passes base64 over the JS bridge). Optionally merges pages into `scan.pdf` via `PDFKit`.
- **Android (ML Kit Document Scanner)**:
  - Uses `com.google.android.gms:play-services-mlkit-document-scanner:16.0.0-beta1`.
  - Checks GMS availability via `GoogleApiAvailability`; immediately copies transient `content://` result URIs into `${cacheDir}/tidehand-scans/<uuid>/` in Kotlin to prevent `SecurityException`.
  - On non-GMS devices or `MlKitException` / unavailable dynamic module, returns `{ fallbackRequired: true }` so JS seamlessly invokes `selectPhotoFromCamera()` without showing an error alert.
- Exposes `cleanupScanCache()` to purge temporary scan directories after upload or offline staging.

## Offline Queue & Media Drop Integration

- `/quick-capture` supports cold-start `hydrationState === 'hydrating'`, offline hosts, and sleeping Macs:
  - Daily note appends enqueue `append_note` (`01-Daily/{{YYYY}}/{{YYYY-MM}}/{{YYYY-MM-DD}}.md`, `### HH:mm`) in `projectOfflineQueue`.
  - Quick notes enqueue `create_note` into `project.inboxDir ?? ''`.
  - Voice recordings reuse `MobileProjectAudioRecorderSheet` (`share_drop` + `autoTranscribeAfterSync`).
  - Scanned pages and in-project Camera/Photos/Files imports (`useProjectMediaDrop.ts`) stage files into OS-persistent `documentDirectory` via `stageOfflineShareFilesToDocumentDir` and enqueue `share_drop` when offline (with atomic rollback on enqueue failure).
- Online multi-page scans offer optional one-tap batch OCR (`projects.files.analyzeImagesBatch`) on hosts supporting `projects-v7`.

## Privacy Fences

1. **Zero content in OS widget storage**: App Group `UserDefaults` and Android `SharedPreferences` strictly store only `{ defaultProjectId, defaultProjectName, appLockEnabled, todayCaptured, capturedDate, updatedAt, locale }`. Widgets validate `capturedDate` against the local calendar date so the captured status rolls over cleanly at midnight.
2. **`privacyIsolated` exclusion**: Projects with `privacyIsolated === true` (and archived or read-only projects) are unconditionally excluded from widget default targets and Siri suggestions.
3. **`AppLock` redaction & enforcement**: Mirrors `tidehand.mobile.applock.v1 !== 'off'` into `appLockEnabled`. When enabled, Lock Screen widgets (and Android widget header) hide project names and show generic TideHand launcher UI; Siri Intents enforce `openAppWhenRun = true` so `AppLockGate` always gates access.
4. **Atomic wipe on unpair / revoke / ACL change**: `clearQuickCaptureWidgetSnapshot()` is hooked into `projectOfflineCache` `onWipeHost` so unpairing, revocation, or ACL downgrade clears persisted OS widget snapshots immediately.

## Acceptance Criteria

- `with-live-activity-widget.js` copies and registers both `TideHandLiveActivityWidget.swift` and `TideHandQuickCaptureWidget.swift` inside the single `TideHandLiveActivityWidget` target.
- `app.config.ts` declares both `projects` and `quick-capture` Android intent-filter hosts.
- `pairIntentStore.ts` parses and sanitizes `tidehand://quick-capture?...` and host-scoped variants cleanly.
- `buildQuickCaptureWidgetSnapshot` excludes `privacyIsolated` / archived / read-only projects, never emits note content, mirrors `appLockEnabled`, and clears on host wipe.
- `scanDocument` transparently returns `'visionkit'`, `'mlkit'`, or `'camera_fallback'` when native scanner is unavailable or fails.
- Offline `/quick-capture` and offline project media/scan drops queue durably into `projectOfflineQueue` without data loss.
