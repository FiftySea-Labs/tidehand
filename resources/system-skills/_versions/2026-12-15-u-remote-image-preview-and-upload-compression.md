# 2026-12-15 · Remote Progressive Image Previews (`attachment-preview-v1`) & Mobile Upload Compression

## Summary

Added progressive on-demand downlink image previews (`attachment-preview-v1` / `remote.attachmentPreview`) across Host, Desktop Remote Client, and Mobile, together with Mobile uplink photo preprocessing (2048px cap with scrolling-screenshot readability protection) and a **Send original photos** setting under **Mobile Settings → Device capabilities**.

## Changes

- **Downlink Progressive Previews (`attachment-preview-v1`)**: Added `remote.attachmentPreview` gated by M18 Default-Deny ACL (matching `remote.transferInit` download isolation) and backed by Electron `nativeImage` (`encodePreview` with alpha-channel PNG preservation, discrete `512 / 1024 / 1440` edge tiers, two-pass `<= 450 KiB` inline fit, single-flight deduplication, `5s` timeout, and content-addressed memory + disk cache). Chat tiles, AI-generated images, and Workspace Library cards load in 1 RTT while View original, Save to Photos, Share, Export, and Desktop image annotation always pull byte-exact originals.
- **Mobile Uplink Preprocessing & Original-Quality Toggle**: Added `expo-image-manipulator` with graceful fallback on older OTA binaries, bounding mobile camera/library/paste/screenshot/share image uploads to `2048px` long edge (`800px` short-edge floor for tall scrolling screenshots, `12 MP` pixel cap), preserving PNG sharpness when resizing screenshots, transcoding HEIC to JPEG, skipping GIF/SVG/AVIF and explicit Document Picker transfers, and exposing a **Send original photos** switch in **Mobile Settings → Device capabilities**.
- **Catalog & System Skills Sync**: Updated `src/main/capabilities/product-catalog.ts` (`rich-media-and-previews` and `mobile-pairing`) and `resources/system-skills/tidehand-secrets-and-integrations/SKILL.md`.
