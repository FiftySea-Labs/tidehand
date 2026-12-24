# 2026-12-24 — Mobile Streaming Default Queue & Explicit Steer

## Changes

- Aligned Mobile 1:1 BOT composer streaming behavior (`apps/mobile` standalone and Project-embedded `EmbeddedBotChatView`) with Desktop's **default Queue + explicit Steer** interaction model:
  - Added pure state-machine helpers (`botComposerSendMode.ts`) for `hasMobilePendingAskUser`, `isMobileDirectAskUserReplyReady`, `resolveMobileComposerPrimaryMode` (`stop` | `queue` | `send`), and `shouldShowMobileSteerButton`.
  - Updated `useBotChatSlashAndSend.ts` so tapping the primary composer button (or hardware `send`) while streaming defaults to **Queue** via `sendBotMessage` (`conversations.send`, preserving direct `ask_user` replies and offline outbox fallback), while exposing an explicit `handleSteer` path for `steerOrQueueBotMessage` (`runs.steerActive`).
  - Updated `BotChatFloatingComposerBody.tsx` and `composerMultilineLayout.ts` to render the primary button with a `clock` icon in `queue` mode and a compact `34pt` hairline-bordered **Steer** pill immediately to its left for eligible plain-text drafts, syncing single-line trailing horizontal insets (`extraTrailingWidth`) so text never overlaps controls on compact phones.
- Synchronized `docs/mobile-streaming-queue-and-steer.md`, `AGENTS.md`, `tidehand-bot-orchestrator` System Skill, `src/main/capabilities/product-catalog.ts`, and `en` / `zh-CN` i18n catalogs.
