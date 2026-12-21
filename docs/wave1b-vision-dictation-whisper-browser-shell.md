# Wave 1B: Vision Pre-Send Guard, Voice Dictation Turn-Context Hint, Whisper Repeat-Loop Filter, Browser Screenshot Compression, and Shell Deletion Guard Hardening

## Scope & Goals

This document specifies five runtime, security, voice, and browser hardening fixes:

1. **Pre-Send Vision Capability Guard**
   - `src/main/models/metadata-catalog.ts` previously emitted `images: true` only for `spec.i === 1` and dropped `spec.i === 0`, leaving all bundled text-only models with `images: undefined` and bypassing `modelExplicitlyRejectsImages`.
   - Emit explicit `images: false` for `spec.i === 0`, resolve effective vision support via `model.overrides?.images ?? model.images ?? resolveModelMetadata(...).images` (preserving `undefined` fail-open for unknown custom gateways), separate `currentTurnHasImages` from `historyHasImages` so text-only follow-ups on text-only models are never falsely blocked, and guard both initial send and mid-turn `steer` with `MODEL_IMAGES_UNSUPPORTED` (zero upstream calls, zero cooldown).

2. **Voice Dictation English `<turn-context>` Hint**
   - When a user sends or steers a message produced via desktop or mobile voice dictation, carry a strict literal `voiceDictation === true` flag on the wire request and inject a concise, fixed English `<turn-context>` line (`Voice dictation input: minor homophone, proper-noun, or punctuation errors are possible; infer intent from context without pointing out transcription mistakes unless critical details are ambiguous.`).
   - Strictly wire-only (never stored in `Message.text`, never copied/exported, never placed in `systemSegments` or `syncWatermark`, never prepended to native `/` slash commands), preserved across send, steer, retry, and mobile durable outbox replay.

3. **Local Whisper Repetition-Loop Hallucination Filter**
   - Preserve `tokens` from `sherpa-onnx-offline` JSON output in `src/main/domains/dictation/local-worker.ts`.
   - For `whisper-turbo-int8`, filter each decoded audio slice via a two-rule detector (`src/main/domains/dictation/whisper-repeat-filter.ts`): (a) token-limit reached (`>= 90%` of `min(floor(duration * 15), 224)`) with Unicode-fair zlib compression ratio `> 2.4` (or `>= 60` chars with ratio `> 3.2` when token count is absent), and (b) single repeated Unicode letter run `>= 10` accounting for `>= 60%` of letters.
   - Keep valid slices in multi-segment recordings; throw `DICTATION_NOT_UNDERSTOOD` when all slices are filtered while retaining `lastFailedAudio` for one-click retry on SenseVoice or Cloud.

4. **Built-in Browser `> 5 MiB` Screenshot Auto-Compression**
   - In `src/main/browser/driver/page-tools.ts`, allow raw screenshots up to `24 MiB` and automatically compress any capture exceeding `4.5 MiB` into JPEG (`<= 4.5 MiB`) using `getActiveImageEncoder().resizeAndEncode` on Desktop (with Playwright JPEG + viewport fallback on headless servers), returning `{ compressed: true, originalBytes, bytes }`, or throwing `BROWSER_SCREENSHOT_TOO_LARGE` when uncompressible. Expose optional `format` and `quality` parameters on `browserScreenshotSchema`.

5. **Shell Deletion Guard Edge-Case Hardening**
   - Strip `.exe`/`.cmd`/`.bat` suffixes for safety bin matching (`rm.exe`, `bash.exe`, `cmd.exe`, `powershell.exe`) and decode ANSI-C `$'...'` strings (`rm -rf $'/'`) in `src/main/policy/shell-guard/parser.ts`.
   - Track per-segment `effectiveCwd` across `;`/`&&`/`||` (`cd`/`chdir`/`pushd`), normalize trailing wildcards (`/**`, `/.*`, `/*.*`, `~/**`, `C:/**`, bare `*`/`**`/`.*`/`*.*`), recursively inspect `cmd /c|//c|k|r` and Windows `rd`/`rmdir`/`del`/`erase` (`/s`, `//s`) honoring `--`, and replace flat regex in `extractInlineQuotedSnippets` with balanced nested quote scanning.

## Acceptance Criteria

1. Text-only catalog models (`spec.i === 0`) fail fast with `MODEL_IMAGES_UNSUPPORTED` on image send/steer with 0 upstream calls; `overrides.images = true` overrides; text-only follow-ups after earlier image turns are not blocked.
2. Dictated turns inject the English `<turn-context>` hint without modifying `Message.text` or `systemSegments`; next typed turn omits it; `/` slash commands are untouched.
3. Whisper single-character loops and token-limit phrase loops are filtered while normal CJK/English speech passes; all-looped audio raises `DICTATION_NOT_UNDERSTOOD` and keeps `lastFailedAudio`.
4. Browser screenshots `<= 4.5 MiB` stay PNG; `> 4.5 MiB` auto-compress to JPEG `<= 4.5 MiB`; uncompressible `> 24 MiB` throws `BROWSER_SCREENSHOT_TOO_LARGE`.
5. Shell guard blocks `rm -rf /**`, `cd / && rm -rf *`, `rm.exe -rf /`, `cmd //c "rd //s //q C:\\"`, `rm -rf $'/'`, and nested quoted subprocess payloads while preserving benign `rm -rf dist/*` and POSIX `cd //d && rm -rf build`.
