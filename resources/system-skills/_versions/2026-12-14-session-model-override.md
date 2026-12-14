# 2026-12-14 · Conversation-Scoped Temporary Model Override

- Added conversation-scoped temporary model override (`session.modelOverride` / `conversations.setModelOverride`) across Desktop and Mobile so switching models in the chat composer or `/model` applies strictly to the current conversation without mutating `bot.selection`, `bot.version`, sibling sessions, new conversations, forks, or automated runs (`schedule`, `proactive`, `object_call`, `follow_up`).
- Unified session-aware model resolution across turn preparation, `conversations.context`, auto-compaction, session-scoped warm-prefix invalidation, and `runs.steerCapability(sessionId)`, and fixed cross-provider explicit route return (`direct` -> default `modelRoute`) to preserve bounded conversation history under `ask_on_cross_provider`.
- Enforced combined session write ownership + `canSelectBotModel` ACL policy on `conversations.setModelOverride`, `conversations.create({ modelOverride })`, and `conversations.send({ sessionModelOverride })`.
- Updated Desktop & Mobile composer model pills with quiet temporary-override styling, one-click reset to default, "Set as BOT default" promotion, and one-click "Reset to default & retry" recovery on failed turns.
- Updated `docs/session-model-override.md`, `resources/system-skills/tidehand-bot-orchestrator/SKILL.md`, and `src/main/capabilities/product-catalog.ts` in sync.
