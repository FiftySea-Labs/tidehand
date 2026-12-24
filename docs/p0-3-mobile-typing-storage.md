# P0-3: Mobile Keystroke Re-Render Storm Elimination & Offline Storage Memory/IO Leak Fixes

## Overview

Typing in TideHand Mobile 1:1 BOT and Group Chat composers currently triggers cascading React re-renders across the entire message list and all 16 modal/sheet subtrees on every single keystroke, while offline file storage duplicates every persisted payload indefinitely in the JavaScript heap and MMKV storage triggers redundant filesystem syscalls on every write and cache miss.

This document defines the root causes, component/hook contracts, bounded LRU memory cache design, MMKV migration sentinel state machine, failure handling, and acceptance criteria for P0-3.

## Root Causes

### 1. 1:1 BOT Chat Keystroke Re-Render Storm

- **`apps/mobile/src/features/bots/EmbeddedBotChatView.tsx:860-965`** passes 5 newly allocated inline closures (`onOpenMemoryReads`, `onInspectMemory`, `onProactiveFeedbackAction`, `onReorderQueuedMessages`, `onResetModelAndRetryFailedRun`) directly to `React.memo(BotChatMessageList)`, defeating shallow prop comparison on every `draft` keystroke.
- **Transitive hook instabilities breaking `BotChatMessageList` memoization:**
  - `apps/mobile/src/features/chat/useMobileInitialBottomScroll.ts:145-153` returns an unmemoized object literal, causing `handleScroll`, `handleScrollBeginDrag`, `handleContentSizeChange`, and `handleLoadOlder` to change identity on every render.
  - `apps/mobile/src/features/bots/useMobileConversationShare.ts:364-379` returns an unmemoized controller object, causing `msgActions.share` and `msgActions.handleShareMessage` to change identity on every render.
  - `apps/mobile/src/features/bots/useBotChatSlashAndSend.ts:522-533` places `composerKit` (which changes on every keystroke) into `handleEditFailedUserMessage`'s dependency array.
- **`apps/mobile/src/components/BotChatStreamView.tsx:488-615, 760-780`** omits `sessionA2uiBlocks` from `renderMessage`'s `useCallback` dependency array (stale closure risk when A2UI blocks hydrate) while needlessly listing `sessionA2uiBlocks` in `listFooter`'s `useMemo` dependency array even though `listFooter` does not read it.
- **`apps/mobile/src/features/bots/EmbeddedBotChatView.tsx:1070-1195`** and **`apps/mobile/src/components/bot-chat/BotChatScreenModals.tsx:65-500`**:
  - `EmbeddedBotChatView` passes raw `draft={draft}` (changing on every keystroke) plus inline callbacks (`onSelectSession`, `onCreateSession`, `onOpenModelPicker`, `onInspectRun`, `onPickAttachment`, `onAttachLocation`, `onOpenComposerShortcut`) to `BotChatScreenModals`.
  - `useEmbeddedBotChatNavigation` (`apps/mobile/src/features/bots/useEmbeddedBotChatNavigation.ts:449-515`) depends on raw `draftText` inside `handleCreateSession`, recreating `handleCreateSession` on every keystroke.
  - `BotChatScreenModals` is not wrapped in `React.memo` and eagerly mounts all 16 modal/sheet hook trees before any modal has been opened.

### 2. Group Chat Keystroke Re-Render Storm

- **`apps/mobile/src/features/groups/EmbeddedGroupChatView.tsx:830-1015`** renders `<LegendList>` directly inside `EmbeddedGroupChatView` alongside `[draft, setDraft]`, allocating a fresh `<RefreshControl>` element, inline `onRefresh` closure, inline `style={{ flex: 1 }}`, and inline `ListEmptyComponent` JSX on every keystroke. Every character typed re-renders `<LegendList>` and re-evaluates list layout props.

### 3. Unbounded JS-Heap Leak in `createFileKeyValueStorage`

- **`apps/mobile/src/transport/persistentStorage.ts:75-146`** inserts every `setItem(key, value)` payload unconditionally into `memoryFallback: Map<string, string>` with zero size limit, zero entry cap, and zero eviction, even when `FileSystem` persists the value to disk.
- **`apps/mobile/src/context/remote-app/useOsAndPushLifecycle.ts:190-196`** clears PDF, Mermaid, KaTeX, and rich-content caches on OS `memoryWarning`, but has no hook to flush `createFileKeyValueStorage`'s in-memory cache.

### 4. Repeated Disk I/O on Every MMKV Write and Miss

- **`apps/mobile/src/transport/mmkvStorage.ts:130-240`**:
  - Every `setItem(key, value)` unconditionally invokes `legacyFallback.removeItem(key)` (`FileSystem.deleteAsync`) even after the legacy key has already been removed or never existed.
  - Every `getItem(key)` miss unconditionally invokes `legacyFallback.getItem(key)` (`FileSystem.getInfoAsync`), repeating disk stat syscalls for absent keys on every read.

## Design & Contracts

### A. 1:1 BOT Chat Memoization & Lazy Modal Mounting

1. **Stable `BotChatMessageList` boundary (`EmbeddedBotChatView.tsx` + hooks):**
   - Wrap `onOpenMemoryReads`, `onInspectMemory`, `onProactiveFeedbackAction`, `onReorderQueuedMessages`, and `onResetModelAndRetryFailedRun` in `useCallback`.
   - Stabilize `useBotTrustUpgradeHandler` in `apps/mobile/src/components/PermissionPolicyPicker.tsx` via a `useRef` + `useCallback(..., [])` so `onUpgradeTrusted` never allocates a fresh closure per render.
   - Stabilize `resetComposerForNewSession` in `EmbeddedBotChatView.tsx` via `composerKitRef.current.clearComposerState()` so it never depends on per-keystroke `composerKit` identity.
   - Memoize the return objects of `useMobileInitialBottomScroll` and `useMobileConversationShare` via `useMemo`.
   - Store `composerKit` in a ref inside `useBotChatSlashAndSend` for `handleEditFailedUserMessage` so it does not depend on per-keystroke `composerKit` identity.
   - Pass boolean `hasDraft = draft.trim().length > 0` instead of raw `draft` to `useEmbeddedBotChatNavigation` and `BotChatScreenModals`.
2. **`BotChatStreamView.tsx` dependency correctness:**
   - Include `sessionA2uiBlocks` in `renderMessage`'s `useCallback` dependency array.
   - Remove unused `sessionA2uiBlocks` from `listFooter`'s `useMemo` dependency array.
3. **`BotChatScreenModals.tsx` memoization & Fabric-safe lazy mounting:**
   - Replace `draft: string` with `hasDraft: boolean` (`draftSessionId={hasDraft ? resolvedSessionId : undefined}`).
   - Stabilize callbacks passed from `EmbeddedBotChatView` to `BotChatScreenModals` via `useCallback`.
   - Wrap `BotChatScreenModals` in `React.memo` and extract `BotChatScreenModalsProps` to `botChatScreenModalsTypes.ts` to keep `BotChatScreenModals.tsx` well below the 1,200-line health cap.
   - Add a Fabric-safe `useModalEverOpened(open: boolean)` latch in `apps/mobile/src/components/SafeModal.tsx`:
     - Heavy modals/sheets remain completely unmounted on initial chat entry while never opened (`false`).
     - On first open (`open === true`), the latch flips to `true` synchronously during render and remains `true` thereafter so `<SafeModal visible={...}>` is **never** unmounted while `visible` transitions `true -> false` (preserving iOS Fabric `_modalContentsSnapshot` safety and `ModalTransitionController` `onDismiss` handoffs while `SafeModal` unmounts heavy modal children automatically once dismissed).

### B. Group Chat Message List Isolation (`GroupChatMessageList.tsx`)

- Extract `<LegendList>`, `renderMessage`, `listHeader`/`listEmpty`/`listFooter`, `RefreshControl`, and `centeredColumnStyle` from `EmbeddedGroupChatView.tsx` into a dedicated `React.memo` component `apps/mobile/src/components/group-chat/GroupChatMessageList.tsx`.
- Decouple `GroupChatMessageList` completely from `draft` state, using memoized `onRefresh`, `RefreshControl`, `ListEmptyComponent`, `contentContainerStyle`, and static `StyleSheet` references.
- Shrink `EmbeddedGroupChatView.tsx` substantially below the 1,200-line budget while preserving all scroll-to-bottom, initial-bottom-scroll, navigation outline, share selection, and attention full-payload contracts.

### C. Byte-Bounded LRU File Storage & `memoryWarning` Eviction (`persistentStorage.ts`)

- Replace unbounded `memoryFallback` in `createFileKeyValueStorage` with a strictly bounded LRU hot read cache:
  - `FILE_KV_MEMORY_CACHE_MAX_BYTES = 2 * 1024 * 1024` (2 MiB UTF-16 bytes)
  - `FILE_KV_MEMORY_CACHE_MAX_ENTRIES = 32`
  - `FILE_KV_MEMORY_CACHE_MAX_SINGLE_ENTRY_BYTES = 512 * 1024` (512 KiB)
- When `FileSystem` is available (`baseDir !== null`):
  - Blobs exceeding `maxSingleEntryBytes` are persisted to disk without retaining a JS-heap copy (and any prior cached copy for that key is evicted).
  - Smaller blobs populate the LRU cache with oldest-first eviction whenever entry count or total UTF-16 bytes exceed the caps.
  - Each disk-backed storage instance registers a cache-clear callback in a module-level registry flushed by exported `clearPersistentFileStorageMemoryCache()` without deleting any disk files.
  - Wire `clearPersistentFileStorageMemoryCache()` into `useOsAndPushLifecycle.ts` alongside `clearPdfRuntimeCaches()` on iOS `memoryWarning`.
- When `FileSystem` is unavailable (pure memory mode, e.g., Node unit tests):
  - Retain primary data without LRU eviction since no disk backing exists to reload evicted entries.
- Serialize per-key async mutations (`setItem` / `removeItem`) with `keyVersion` and `cacheClearEpoch` guards so slow writes never resurrect deleted keys and slow reads never backfill stale entries after newer mutations or `memoryWarning` cache clears.
- Register disk-backed hot cache handles using `WeakRef` plus explicit `dispose()` so ephemeral instances do not accumulate in the global cache clear registry.
- Decode all known key prefixes including `tidehand:durable-read-queue:v1:` and `tidehand.a2ui.dismissed.v1:` in `decodeKnownFileNameToKey`.
- Export `getPersistentFileStorageMemoryStats()` for deterministic memory-cap verification.

### D. MMKV One-Time Legacy Migration Sentinel & Prefix Isolation (`mmkvStorage.ts` & `persistentStorage.ts`)

- Split `LEGACY_ENCRYPTED_META_PREFIXES` (prefixes migrated to `encryptedMetaStorage` MMKV, including `tidehand:durable-read-queue:v1:` and excluding FileKV-active `tidehand:workspace-pages:` and `tidehand:project-cache:`) from `LEGACY_ENCRYPTED_CACHE_PREFIXES` (all encrypted prefixes preserved by plaintext `prefsStorage`).
- Introduce persistent sentinel key `MMKV_LEGACY_MIGRATED_SENTINEL_KEY = '__th_legacy_migrated_v1'` (filtered out of `listKeys()` and preserved across `removeByPrefix()`, with `removeByPrefix` strictly filtering legacy deletions by `isOwnedLegacyKey`).
- Maintain `settledLegacyKeys: Set<string>` and `fallbackDirtyKeys: Set<string>` per migrating MMKV instance:
  - `markLegacyKeySettled` advances only after `legacyFallback.removeItem(key)` succeeds (or after a genuine absent `null` read).
  - Concurrent `setItem`/`removeItem`/`removeByPrefix`/`clearAll` mutations prevent an in-flight slow legacy read from overwriting newer MMKV state.
  - Subsequent `setItem(key, ...)` calls for settled keys perform **0** `legacyFallback.removeItem` calls.
  - Subsequent `getItem(key)` misses for settled keys perform **0** `legacyFallback.getItem` calls.
- Perform a single lazy `legacyFallback.listKeys()` probe (filtered by ownership via `preservedLegacyPrefixes` / `ownedLegacyPrefixes`) when the sentinel is not yet set:
  - If 0 owned legacy keys remain on disk (fresh install or all legacy keys already migrated/deleted), persist `__th_legacy_migrated_v1 = '1'` in MMKV immediately.
  - Otherwise track remaining owned legacy keys and persist `__th_legacy_migrated_v1 = '1'` as soon as the final owned legacy key is migrated, overwritten, or removed.
  - On all subsequent sessions where `__th_legacy_migrated_v1 === '1'`, both `getItem` misses and `setItem` writes perform **0** legacy `FileSystem` syscalls.

## Failure Handling

- If MMKV `set` throws (e.g., disk full), `setItem` invalidates the MMKV entry (`mmkv.delete(key)`), clears `settledLegacyKeys` for `key`, resets `sentinelConfirmed = false` and attempts `mmkv.delete(MMKV_LEGACY_MIGRATED_SENTINEL_KEY)`, records `key` in `fallbackDirtyKeys`, and writes to `legacyFallback.setItem`. Same-session reads bypass potentially stale MMKV data and sentinel via `fallbackDirtyKeys`, and post-restart reads migrate cleanly from `legacyFallback`.
- When `encryptedStorage` encounters intact AES-256-GCM ciphertext on disk while the OS Keychain/Keystore master key is transiently locked, `getItemStrict` throws `TransientEncryptionUnavailableError` (while direct `getItem` keeps returning `null` fail-closed). `mmkvStorage` catches `TransientEncryptionUnavailableError`, returns `null` fail-closed without settling the key or writing the sentinel, and migrates the plaintext cleanly on the next read after unlock.
- If `FileSystem.writeAsStringAsync` fails completely in `createFileKeyValueStorage`, the bounded in-memory cache retains the value for the current session without crashing.
- All modal transitions continue to keep `<SafeModal>` mounted after first open so iOS Fabric dismissal animations and `ModalTransitionController` chains never race or flash.

## Acceptance Criteria

1. Typing in 1:1 BOT Chat does not re-render `BotChatMessageList` or `BotChatScreenModals` (all callbacks stabilized, `hasDraft: boolean` passed instead of `draft: string`, `BotChatScreenModals` memoized and lazy-mounted per modal, `sessionA2uiBlocks` fixed in `BotChatStreamView.tsx`).
2. Typing in Group Chat does not re-render `GroupChatMessageList` (extracted into `React.memo` component decoupled from `draft`).
3. `createFileKeyValueStorage` enforces strict byte/entry LRU bounds across 50×100 KiB writes, skips caching >512 KiB disk blobs in JS heap, and `clearPersistentFileStorageMemoryCache()` clears memory without touching disk files and is wired into `useOsAndPushLifecycle.ts`.
4. `createPlainMmkvStorage` / `createEncryptedMmkvStorage` migrate legacy keys on first read/write and perform **0** `legacyFallback.removeItem` / `getItem` calls on subsequent writes/misses and across restarts once `__th_legacy_migrated_v1` is set.
5. `apps/mobile/package.json` and `app.config.ts` remain untouched, all modified files stay within `check:code-health` line limits, and `pnpm lint`, `pnpm check:code-health`, `pnpm check:i18n`, `pnpm check:theme`, and `pnpm test:mobile` pass 100%.
