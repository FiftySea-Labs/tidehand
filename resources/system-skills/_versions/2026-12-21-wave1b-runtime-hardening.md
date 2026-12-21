# 2026-12-21 — Wave 1B Runtime, Voice, Browser & Shell Guard Hardening

## Changes

- **Built-in Browser (`tidehand-browser-automation`)**:
  - Added optional `format` (`png` | `jpeg`) and `quality` (`40`–`95`) parameters to `browser_screenshot`.
  - Automatically compresses screenshots exceeding `4.5 MiB` into JPEG (`<= 4.5 MiB`) using the desktop native image encoder or Playwright JPEG fallback, throwing `BROWSER_SCREENSHOT_TOO_LARGE` when raw captures exceed `24 MiB` and cannot be compressed.
- **Vision Capability Pre-Send Guard**:
  - Bundled text-only models (`spec.i === 0`) now declare explicit `images: false` in metadata catalog lookup and fail fast with `MODEL_IMAGES_UNSUPPORTED` on image sends and mid-turn image steers, while text-only follow-ups after earlier image turns are never falsely blocked.
- **Voice Dictation**:
  - Voice-dictated turns inject a wire-only English `<turn-context>` homophone-tolerance hint without modifying persisted message text or prompt cache system segments.
  - Local `whisper-turbo-int8` slices filter single-character and token-limit compression repetition loops and retain `lastFailedAudio` on `DICTATION_NOT_UNDERSTOOD`.
- **Shell Deletion Guard**:
  - Hardened catastrophic deletion detection against trailing/bare wildcards, cross-segment `cd` tracking, `.exe`/`.cmd`/`.bat` suffixes, Windows `cmd /c|//c` & `rd`/`del`/`erase`, ANSI-C `$'...'` escapes, and nested quoted subprocess payloads.
