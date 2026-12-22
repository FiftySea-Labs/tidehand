# P1-1 & P1-2: Mobile In-App AAC Audio Recording, Sentence-Level Transcription, and Cross-Platform Project TTS Listening

## Overview

This document specifies the design, contracts, native configuration, failure handling, and acceptance criteria for:

1. **Mobile In-App AAC Audio Recording (`P1-1a`)**: Record lectures, meetings, and voice notes directly inside Mobile Projects using `expo-audio` (64 kbps mono 24 kHz AAC-LC `.m4a`, `~28.8 MiB/hr`), with crash-safe draft storage, screen-off recording support, online chunked E2EE upload with optional auto-transcription, and seamless offline queuing through the existing encrypted `projectOfflineQueue` (`share_drop` + `autoTranscribeAfterSync`).
2. **Zero-`ffmpeg` Host Decoding, Video Track Extraction & Sentence-Level `[mm:ss]` Transcription (`P1-1b`)**:
   - macOS native `/usr/bin/afconvert` fallback in `decodeAudioToPcm16Mono16k` so Macs without Homebrew `ffmpeg` can transcribe `.m4a`, `.aac`, `.mp3`, `.aiff`, `.caf`, and `.wav` files cleanly.
   - Video audio track extraction for `.mp4`, `.mov`, and `.m4v` plus `.opus` extension alignment across Host, Desktop, and Mobile.
   - Sentence-level timestamps from local `sherpa-onnx-offline` (`tokens` + `timestamps`) and Cloud OpenAI-compatible `verbose_json` (`timestamp_granularities[] = segment`), with transparent HTTP 400 / `gpt-4o*-transcribe` fallback to tighter RMS pause sub-chunking (`<= 25s`) and proportional sentence interpolation.
   - Real-time transcription progress pushed over existing `ProjectFsDeltaEvent` (`project_fs_changed` / `project.fs_changed`) with zero new remote RPC capabilities.
   - Mobile transcript viewer upgrade supporting `>= 100`-minute timestamps (e.g. `[105:12]`), unlimited clickable transcript lines (removing the 40-chip cap), and active-sentence playback highlighting.
3. **Cross-Platform Project TTS Listening (`P1-2`)**:
   - Shared `prepareProjectMarkdownForSpeech` in `@tidehand/composer-kit` (YAML frontmatter stripping, `[[Target#Heading|Alias]]` cleanup, fenced code and Markdown table separator stripping, up to `200_000` chars with `{ text, paragraphIndex, charStart }` metadata).
   - Desktop `useSpeechTts` + `SpeechTtsBar` extended with `sourceKind: 'project_file'`, `speakProjectFile`, `stepSpeechTtsChunk(-1 | 1)`, and a bare-at-rest toolbar trigger in `ProjectFileToolbar`.
   - Mobile `mobileSpeechTts` + `MobileSpeechTtsBar` upgraded with persisted `0.75x–2.0x` playback rate (`tidehand.mobile.tts.rate.v1`), screen-off/background playback (`continueInBackground: true` + `expo-audio` playback mode), `project_file` source navigation, prev/next chunk stepping, and a `Read aloud` / `Stop reading` action in `MobileProjectFileViewer`'s `More ⋯` sheet.

## Protocol & Capability Boundary

- **Zero new remote RPC capabilities** are introduced.
- Online recording upload reuses `projects-v1` chunked transfer (`remote.transferInit` + `projects.files.commitUpload`) and `projects.files.transcribeAudio`.
- Mobile TTS uses on-device `expo-speech` with persisted speed and background playback (no `speech-tts-v1` capability).
- Real-time transcription progress piggybacks as an optional `transcribeProgress` field on `ProjectFsDeltaEvent`, preserving `excludedSubdirs` anti-oracle filtering on `RemoteEventBus.emitProjectFsChanged`.

## Native Permissions & Fingerprint Impact (`apps/mobile`)

- Adds Expo SDK 53 compatible `expo-audio` (`~0.4.9`) to `apps/mobile/package.json`.
- Updates `apps/mobile/app.config.ts`:
  - iOS `infoPlist.UIBackgroundModes`: `['remote-notification', 'audio']`.
  - iOS `infoPlist.NSMicrophoneUsageDescription` and `expo-audio` config plugin microphone copy updated to cover both voice dictation and in-app project lecture/voice-note recording.
  - Android `permissions`: adds `android.permission.FOREGROUND_SERVICE_MICROPHONE` and `android.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK` (removed from `blockedPermissions`).
- Because `expo-audio` and native manifest permissions change, this PR bumps the Expo `runtimeVersion` (`policy: 'fingerprint'`) for new native builds.
- **Graceful degradation on older native shells**: `projectAudioRecorder.ts` and `mobileSpeechTts.ts` probe `requireOptionalNativeModule('ExpoAudio')` lazily and never crash when running on older native binaries without `ExpoAudio`.

## Failure Handling

- **Missing `ExpoAudio` native module**: Recorder returns `{ available: false, reason: 'NATIVE_MODULE_UNAVAILABLE' }` and displays a clear non-fatal notice; TTS falls back to `expo-speech` without configuring `AVAudioSession`.
- **Microphone permission denied**: Recorder prompts cleanly with an actionable message and leaves no orphan draft files.
- **Long recording approaching upload cap**: At 90 minutes (`~43 MiB` at 64 kbps mono AAC-LC), the recorder sheet shows a non-blocking warning banner encouraging the user to save and start a new segment before the `50 MiB` upload cap.
- **Interrupted recording / crash recovery**: Draft recordings are written under `${FileSystem.documentDirectory}th-audio-drafts/`; recoverable drafts remain on disk until explicitly saved or discarded.
- **Offline recording**: Stages the `.m4a` into `projectOfflineQueue` (`kind: 'share_drop'`, `autoTranscribeAfterSync: boolean`) under persistent `documentDirectory` storage. Reconnecting uploads the file and triggers best-effort `projects.files.transcribeAudio` without failing the upload if transcription fails.
- **Missing `ffmpeg` on macOS**: Falls back to `/usr/bin/afconvert -f WAVE -d LEI16@16000 -c 1` into a `0o600` temp file cleaned in `finally`. Unsupported formats without `ffmpeg` (e.g. `.ogg`/`.opus`/`.webm`) return `AUDIO_DECODER_UNAVAILABLE`.
- **Cloud `verbose_json` HTTP 400 (`gpt-4o-mini-transcribe`, etc.)**: Automatically retries with `response_format: 'json'` (and skips the `verbose_json` probe for known `gpt-4o*-transcribe` models) and produces sentence-level `[mm:ss]` timestamps via tighter RMS sub-chunking (`<= 25s`) and proportional sentence splitting.

## Acceptance Criteria

1. Mobile records `.m4a` (64 kbps mono 24 kHz AAC-LC) inside a Project, saves online into `inboxDir` (or root) as `recording-YYYY-MM-DD-HHMM.m4a`, optionally auto-transcribes, and stages offline recordings into `projectOfflineQueue` with `autoTranscribeAfterSync` executed upon reconnect.
2. macOS Host transcribes `.m4a`/`.mp3`/`.aac` without `ffmpeg` installed via `/usr/bin/afconvert`, supports `.mp4`/`.mov`/`.m4v` audio track extraction and `.opus` across Host/Desktop/Mobile, emits sentence-level `[mm:ss]` timestamps for both local `sherpa-onnx` token timestamps and Cloud `verbose_json` / HTTP 400 fallback, and streams progress to Desktop and Mobile.
3. Mobile audio viewer parses `[105:12]` and `> 40` timestamp rows, renders clickable per-line transcript rows, seeks on tap, and highlights the active sentence during playback.
4. Desktop and Mobile read long Project Markdown files aloud via the global L3 `SpeechTtsBar` / `MobileSpeechTtsBar` (no inline document player boxes), stripping YAML frontmatter and cleaning `[[wiki-links]]`, with `‹`/`›` chunk stepping, `0.75x–2.0x` persisted speed, source navigation back to the Project file, and background/screen-off playback on Mobile.
5. All workspace gates pass: `pnpm typecheck`, `pnpm check:i18n`, `pnpm check:code-health`, `pnpm check:system-skills`, `pnpm check:test-hygiene`, `npm --prefix apps/mobile run typecheck`, `npm --prefix apps/mobile test`, and Host unit tests.
