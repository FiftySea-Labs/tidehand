# Mobile Composer Double-Send, Voice Dictation Teardown & iOS Post-Send Echo Guard

## Background

A real-world iOS incident on TideHand Mobile (2026-12-15, BOT `阿斗`, iPhone over Relay) produced two consecutive assistant replies after the user asked a single news question. Forensic inspection of `workspace.sqlite` and host logs revealed that the mobile client submitted two distinct `conversations.send` requests **145 ms apart**:

1. `14:30:48.995` (`req-mxobotcz-dwgzwozt`): `"帮我看看最新"` (6 chars, incomplete prefix)
2. `14:30:49.140` (`req-mxoboth0-qby6jqic`): `"帮我看看最新的新闻"` (9 chars, exact prefix + 3 trailing chars)

Because the first `conversations.send` RPC took 569 ms on the host (`isStreaming` remained `false` on mobile during that window), the second submission bypassed `steerOrQueue` and created a second independent queued Run (`ff2c9907`), executing two full agent runs back-to-back (3m 38s wall time, ~683k tokens total) and leaving two consecutive assistant responses in the transcript.

Source-code verification identified three compounding defects across Mobile 1:1 BOT and Group Chat composers:

1. **Active voice dictation is never stopped on Send and bypasses `postSendClearGuard`**:
   - `handleSend()` in `apps/mobile/src/features/bots/useBotChatSlashAndSend.ts` and `apps/mobile/app/groups/[groupId]/index.tsx` clears `draft` without stopping `voiceSessionRef` (`ExpoSpeechRecognition`, running with `interimResults: true`).
   - `onTranscript` writes directly to `setDraft(text)`, completely bypassing `TextInput.onChangeText` and `postSendClearGuard`. A finalizing cumulative transcript arriving milliseconds after Send immediately repopulates the cleared composer with the full phrase.
   - Group Chat's `handleVoiceToggle` also lacks a `voiceStarting` re-entrancy guard and generation fence, risking orphaned native recognizer sessions if permissions resolve after a send, switch, or unmount.
2. **`postSendClearGuard` arms asynchronously in `useEffect` and is missing in Group Chat**:
   - `BotChatFloatingComposerBody.tsx` only arms `postSendGuardRef` and calls `inputRef.current?.clear()` inside `useEffect` after React commits `sendCommitSeq`, leaving a race window where iOS `UITextView` flushes pending system dictation or CJK Pinyin IME marked text into `onChangeText` before the guard is armed.
   - `isLikelyAutocorrectEcho` caps suffix extension at `<= 4` characters, which misses slightly longer iOS dictation/IME tail commits (and does not handle trailing ASCII Pinyin marked text turning into CJK characters).
   - `GroupChatFloatingComposer.tsx` does not wire `postSendClearGuard` at all.
3. **No synchronous send submission gate or anti-bounce cooldown**:
   - `useBotChatSlashAndSend.ts` (`handleSend`) has no synchronous re-entrancy lock across `await ensureActiveSessionId()`, no short post-send anti-bounce cooldown, and no echo-submission rejection while the first `conversations.send` RPC is still in flight.
   - Group Chat's `handleSend` relies only on React `sending` state (asynchronous across same-frame taps) and has no post-send cooldown or echo guard.

## Design & Contracts

### 1. Shared Voice Dictation Lifecycle Controller (`apps/mobile/src/features/media/voiceInput.ts`)

Introduce a pure, platform-safe `createVoiceDictationController` factory alongside `startSystemVoiceDictation`:

- **Monotonic generation fencing**: Every `start()` / `toggle()` increments a monotonic `generation` counter; `stop()` and `dispose()` also increment `generation`, detach/stop any active `VoiceDictationSession`, and immediately notify `onListeningChange(false)`.
- **Late-callback and async-permission isolation**:
  - `onTranscript`, `onEnd`, and `onError` callbacks from a superseded generation are unconditionally dropped.
  - If `stop()` or `dispose()` is called while `startSystemVoiceDictation()` is still awaiting `requestPermissionsAsync()`, the resolved session is immediately stopped upon resolution and never updates `draft` or `voiceListening`.
- **Re-entrancy guard**: Concurrent `toggle()` calls while a start is already pending are ignored without spawning duplicate native sessions.
- **Adopted by both 1:1 BOT (`useBotAttachmentMedia.ts`) and Group Chat (`apps/mobile/app/groups/[groupId]/index.tsx`)**:
  - `useBotAttachmentMedia` exposes `stopVoiceDictation`, wired into `useBotChatSlashAndSend`.
  - Both 1:1 BOT `handleSend()` and Group Chat `handleSend()` synchronously invoke `stopVoiceDictation()` before clearing the composer and dispatching a send (or executing a slash command).

### 2. Synchronous & Hardened iOS `postSendClearGuard` (`apps/mobile/src/features/bots/postSendClearGuard.ts`)

Preserve all existing public exports (`createPostSendClearGuard`, `applySendCommitToClearGuard`, `PostSendClearGuard`) and harden both matching logic and arming timing:

- **Shared echo matcher (`isLikelyPostSendEcho`)**:
  - Exact normalized match (`nextNorm === sentNorm`).
  - Prefix truncation echo (`sentNorm.startsWith(nextNorm)` with diff `<= 4`).
  - Prefix tail-extension echo:
    - For `sentNorm.length === 1`: only suppress diff `<= 1` (e.g., punctuation/space autocorrect) so genuine follow-up typing starting with the same character (e.g. `"好"` → `"好的，谢谢"`) is never suppressed.
    - For `sentNorm.length >= 2`: suppress `nextNorm.startsWith(sentNorm)` when `nextNorm.length - sentNorm.length <= 16` (covering multi-character CJK dictation/IME tails like `"帮我看看最新"` → `"帮我看看最新的新闻"` and 1–2 English dictated words).
  - Multi-word final-word autocorrect match (existing behavior preserved).
  - Trailing CJK Pinyin marked-text flush: when `sentNorm` ends with trailing ASCII Pinyin letters/apostrophes (`/[a-z']+$/`) after a non-empty CJK prefix and `nextNorm` starts with that exact CJK prefix with a bounded replacement length (`<= 16`), treat it as a late IME commit echo.
- **Synchronous arming & clearing on Send**:
  - Both 1:1 BOT (`apps/mobile/app/bots/[botId]/index.tsx` → `useBotChatSlashAndSend.ts` + `BotChatFloatingComposerBody.tsx`) and Group Chat (`apps/mobile/app/groups/[groupId]/index.tsx` → `GroupChatFloatingComposer.tsx`) share a single `PostSendClearGuard` ref (`windowMs: 600` on composer) between `handleSend` and the `TextInput`.
  - Synchronously inside `handleSend()` right before `setDraft('')`, on iOS: call `postSendGuard.arm(committedDraftText)` and immediately clear the native input (`inputRef.current?.clear?.(); inputRef.current?.setNativeProps?.({ text: '' })`), eliminating the `useEffect` race window.
  - Keep the `useEffect` fallback on `sendCommitSeq` idempotent (skipping duplicate work if already armed for the same commit), and synchronously call `postSendGuard.disarm()` whenever a failed send rolls back and restores the draft.

### 3. Synchronous Send Submission Gate (`apps/mobile/src/features/bots/postSendClearGuard.ts`)

Introduce a pure, unit-testable `createSendSubmissionGate` helper used by both 1:1 BOT and Group Chat `handleSend()`:

- **Contract**:

  ```ts
  export interface SendSubmissionGate {
    beginCommit(): boolean;
    commitPayload(params: {
      text: string;
      hasPayloadExtras?: boolean;
    }): { allowed: true; token: number } | { allowed: false; reason: 'cooldown' | 'echo' };
    finishCommit(): void;
    rollback(token: number): void;
    reset(): void;
  }
  ```
- **Guard rules**:
  1. **Synchronous commit lock (`beginCommit` / `finishCommit`)**: Blocks re-entrant `handleSend()` invocations while the current call is still running synchronously or awaiting pre-dispatch setup (`ensureActiveSessionId()`) before clearing the composer. Always released in `finally` (or right after `setDraft('')` + RPC handoff starts).
  2. **Anti-bounce cooldown (`cooldownMs = 350`)**: Blocks any second message submission within `350 ms` of the previous committed send (`reason: 'cooldown'`), preventing accidental double-taps and touch bounce (like the 145 ms incident) without interfering with normal conversational speed.
  3. **Post-send echo rejection (`echoWindowMs = 1200`)**: Within `1200 ms` of a committed send (and when `hasPayloadExtras` is false — no new attachments, location, or edit target), if the submitted text matches `isLikelyPostSendEcho(lastSentText, candidateText)`, reject (`reason: 'echo'`) and clear the echoed draft instead of creating a duplicate Run.
  4. **Zero-delay rollback & Stop exemption**:
     - If dispatch throws and rolls back, `rollback(token)` clears `lastCommittedAt` and `lastSentText` so manual retry succeeds immediately with 0 ms delay.
     - Tapping Stop (`isStreaming && !canSend && activeStreamRunId` in 1:1 BOT) never enters `commitPayload`, so cancelling a run immediately after sending always works.
     - Switching BOT / Group / Session resets the gate (`reset()`) and disarms `postSendGuard`.

## Impact & Failure Handling

- **Scope**: Mobile-only composer reliability fix (`apps/mobile/`). Zero database schema changes, zero RPC protocol changes, zero host runtime changes.
- **Legitimate rapid follow-up messages preserved**:
  - Genuine new messages sent `> 350 ms` after the first message with distinct content always pass through (and enter `steerOrQueue` once streaming begins).
  - Genuine follow-ups with attachments, shared location, or edits (`hasPayloadExtras: true`) are never rejected as text echoes after the 350 ms bounce window.
  - Stop/cancel buttons and slash commands remain responsive; failed sends roll back cleanly with immediate retry.
- **No System Skills / Product Catalog changes required**: Internal mobile input reliability bug fix; no user-facing tools, settings, permissions, or workflows are added or renamed.

## Acceptance Criteria

1. **Voice dictation isolation unit tests**:
   - Calling `stop()` on `createVoiceDictationController` immediately stops the native session, notifies `onListeningChange(false)`, and drops any subsequent late `onTranscript` / `onEnd` / `onError` callbacks.
   - Calling `stop()` or `dispose()` while `startSystemVoiceDictation` is awaiting permission resolution immediately stops the resolved session and never writes to `draft`.
   - Concurrent `toggle()` calls while starting do not spawn duplicate sessions.
2. **Post-send clear guard & submission gate unit tests**:
   - `createPostSendClearGuard` suppresses the exact incident pattern (`"帮我看看最新"` → `"帮我看看最新的新闻"` within window), longer dictation tails up to 16 chars, and CJK Pinyin marked-text flushes, while still allowing genuine new typing and preserving 1-char safety (`"好"` → `"好的，谢谢"`).
   - Synchronous arming suppresses `onChangeText` immediately before any React effect runs; rollback disarms immediately.
   - `createSendSubmissionGate` blocks re-entrant `beginCommit()`, blocks any second send within `350 ms` (`cooldown`), blocks echoed/prefix-extended text within `1200 ms` (`echo`), permits distinct text after `350 ms` and attachment/location extras after `350 ms`, and resets immediately on `rollback(token)` or `reset()`.
3. **1:1 BOT & Group Chat parity**:
   - Both 1:1 BOT and Group Chat stop active voice dictation on Send, arm `postSendClearGuard` synchronously on iOS, and enforce `createSendSubmissionGate`.
4. **Verification**: `pnpm check`, `pnpm test:mobile`, and `pnpm check:system-skills` pass cleanly with zero errors.
