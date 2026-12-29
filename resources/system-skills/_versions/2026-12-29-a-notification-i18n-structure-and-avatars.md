# 2026-12-29 · Notification i18n, Minimalist 3-Tier Banner Structure, and Entity Avatar Notifications

- Added unified main-process notification formatter (`src/main/core/notification-format.ts`) shared across Desktop (`src/main/core/settings.ts`, `src/main/desktop/settings.ts`) and Mobile E2EE sealed pushes (`src/main/remote/push.ts`, `src/main/remote/push-sender.ts`):
  - Eliminated hardcoded English strings across run completions/failures, schedule auto-pause, proactive briefings, attention fallbacks, MCP re-auth, macOS TCC wait alerts, and test pushes.
  - Added per-device `locale` registration in `remote.pushRegister` so each paired mobile device receives notifications localized in its own language regardless of the host desktop UI language.
  - Adopted a minimalist three-tier banner structure (`Title` = entity name without `finished`/`运行完成`, `Subtitle` = schedule/briefing/group/status context with host name appended only when paired with ≥ 2 Macs, `Body` = Markdown-stripped and leading-prefix-deduped plain-text conclusion).
- Extended `SealedPushContent` (`v: 1`, backwards-compatible optional `subtitle` and `sender` fields) and added Phase 2 entity avatar notifications:
  - Mobile (`apps/mobile/src/features/notifications/notificationAvatarSync.ts`) syncs localized fallback/channel preferences and pre-rendered entity avatar descriptors (`preset` vector layers, `emoji`, `initials`, and local `image`) to native storage.
  - iOS (`TideHandPushSealModule.swift`, `NotificationService.swift`, `with-notification-service.js`, `app.config.ts`) rasterizes 128×128 avatar PNGs into the App Group container and decorates notifications with `INSendMessageIntent` Communication Notifications (degrading gracefully if entitlement is absent).
  - Android (`TideHandPushSealModule.kt`, `TideHandPushSealCrypto.kt`, `TideHandMessagingService.kt`) renders circular 128×128 avatar large icons, `subText` subtitles, `BigTextStyle`, localized channels, and localized L2 quick-action buttons.
- Synced `src/main/capabilities/product-catalog.ts` with the updated mobile and desktop notification behavior.
