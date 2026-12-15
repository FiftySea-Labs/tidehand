# 2026-12-15 · Remote Video Playback, On-Demand H.264 MP4 Transcoding (`video-preview-v1`) & Poster Thumbnails

## Summary

Added on-demand Host video transcoding (`video-preview-v1`) and video poster thumbnail extraction via `remote.attachmentPreview`, together with immediate Mobile video download progress/cancellation, local disk cache hits, native SHA-256 verification, and direct binary file writes.

## Changes

- **Host On-Demand Transcoding & Posters (`video-preview-v1`)**: Added `VideoTranscoderAdapter` backed by a sandboxed, idle-auto-destroyed Electron WebCodecs/`mediabunny` worker (with Apple VideoToolbox H.264 + AudioToolbox AAC on macOS, plus optional `ffmpeg` CLI fallback for headless server mode). Extended `remote.transferInit` (`direction: 'download'`, `variant: 'playable_mp4'`) to transcode iOS-incompatible videos (`.webm`, `.mkv`, VP8/VP9/AV1) and oversized videos into cached `faststart` 720p H.264 MP4 streams while enforcing M18 Default-Deny ACL and passing through native H.264 MP4s `<= 3 MiB`. Extended `remote.attachmentPreview` to serve cached `<= 450 KiB` JPEG video poster thumbnails for Mobile chat video cards and Remote Library grid cards.
- **Mobile Instant Feedback, Cache & Download Speedup**: Tapping videos or large files in 1:1 BOT chat, Group Chat, or Library immediately opens the preview modal with live `Preparing video…` / `Downloading N% · X / Y MB` progress and `AbortSignal` cancellation; `downloadAttachment` and `downloadArtifact` check local disk cache before network transfer, verify SHA-256 via native `expo-crypto` / `SubtleCrypto`, write directly via `expo-file-system/next`, and show localized iOS unsupported-format guidance against legacy Hosts.
- **Catalog & System Skills Sync**: Updated `src/main/capabilities/product-catalog.ts` (`rich-media-and-previews` and `mobile-pairing`) and `resources/system-skills/tidehand-secrets-and-integrations/SKILL.md`.
