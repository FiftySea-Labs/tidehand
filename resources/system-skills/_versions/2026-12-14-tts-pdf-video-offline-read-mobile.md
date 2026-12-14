# 2026-12-14 · Mobile Unified PDF Preview, Pinch-Zoom Lightbox, Video Playback, Offline Read Queue & On-Device Read Aloud

- Added cross-platform zero-egress in-app PDF preview (`MobilePdfPreview` powered by a bundled `pdf.cgz` PDF.js runtime inside a strict-CSP WebView with chunked Base64 loading, pinch/double-tap zoom, page navigation, text search, and encrypted PDF password unlock) for both Android and iOS.
- Added focal-point pinch-zoom multi-image lightbox (`MobileImageLightbox`) with swipe paging, swipe-to-dismiss, SVG sandbox fallback, Share, and Save to Photos across chat attachments, group chats, and the Mobile Library.
- Added in-app video playback (`MobileVideoPlayer` via `expo-video`) with delayed buffering indicator, auto-pause on background/dismiss, Retry + Share recovery, and graceful degradation on older binaries.
- Added on-device TTS Read Aloud (`mobileSpeechTts` + shared `@tidehand/composer-kit` speech text stripping/chunking) with global floating mini playback bar across BOT and Group Chat replies.
- Added encrypted durable offline read receipt queueing (`durableReadQueue`) with strict local-visible watermark staleness guards so offline read actions persist and reconcile cleanly on reconnect without masking newer replies.
- Updated `src/main/capabilities/product-catalog.ts` (`rich-media-and-previews`) in sync.
