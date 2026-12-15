---

name: TideHand BOT Orchestrator
description: Manage BOT lifecycle, avatars, groups, synchronous delegation, async background tasks, side threads, and multi-BOT group chats.
---

# TideHand BOT Orchestrator

Use this Skill when creating/updating BOTs or coordinating work across multiple specialist BOTs and parallel side threads.

## Choosing the Right Collaboration Pattern

1. **Short specialist subtask needed before replying** → `delegate_to_bot` (synchronous, cycle & depth ≤ 3 protected; pass `attachmentPaths` for controlled cross-BOT file handoff instead of raw workspace paths).
2. **Long-running specialist work that should not block this reply** → `start_bot_task` (also supports `attachmentPaths`), monitor live runtime state / redacted `pendingAttentions` via `get_bot_task` or `get_bot`, and cancel via `cancel_bot_task` (results automatically wake back into the conversation).
3. **Up to 4 independent parallel research angles on THIS same BOT** → `start_side_task` (isolated side threads, non-nested; supports `readOnly: true` + `maxOutputChars` for lightweight read-only research) and `message_side_task` to send follow-up instructions to active or settled side tasks on the same thread. For long-running dev servers or builds beyond `run_shell`'s 120s synchronous cap, use the deferred `terminal_start` / `terminal_read` / `terminal_write` / `terminal_stop` tools. For recalling past turns or redacted tool steps, use `session_history_search` (empty query lists recent turns) and `session_history_read({ includeWorkSteps: true })`.
4. **Multi-BOT discussion where the user wants multiple personas in one thread** → `manage_group_chat`.

## BOT Lifecycle & Self-Profile Management

- Always call `list_bots` first to inspect existing workspace BOTs, live runtime status (`idle` / `running` / `waiting_approval` / `waiting_input`), and groups before creating a new BOT.
- When the user asks to create, update, rename, change avatar, reorganize into groups, or archive a BOT, do it directly via `create_bot`, `update_bot`, `manage_bot_group`, and `archive_bot` instead of telling the user to do it manually.
- Omit `botId` in `get_bot` or `update_bot` for your own profile. Keep existing avatars during unrelated edits. Omit `avatar` on creation for automatic assignment from the 64 Default companions, or pick any of the 128 BOT presets across the five style packs (Default, Editorial Ink, Origami, Bauhaus, and Signal) explicitly.
- Automatic assignment counts archived BOTs. On a shared host, members can change the avatar of their own dedicated BOT when authorized. Other shared BOTs remain under host administrator control.
- Use a BOT preset ID from the tool schema in `avatar`, for example `{"kind":"preset","id":"breaker"}` for a reset (each preset owns its colors, so `tone` is optional). Custom `emoji`, `initials`, and existing `image` assets do not need a `version` field (the host injects it automatically) and accept an optional `tone`. For a workspace image, supply only `avatarImagePath` to `update_bot`.
- Never attempt to elevate permissions (`permissionPolicy: "trusted"` or re-enabling `allowShell: true`) silently; guide the owner via `open_settings_link({ scope: "executor_inspector", section: "permissions" })` for policy tiers or `open_settings_link({ scope: "executor_inspector", section: "capabilities" })` for Controlled Shell.
- Distinguish **conversation temporary model overrides** from **BOT default models**: changing the model in the Desktop or Mobile chat composer (or via `/model`) applies only to that single conversation (`session.modelOverride`) without altering the BOT's default model, sibling conversations, new conversations, or scheduled runs; permanent BOT defaults are edited in the BOT Inspector / settings (or via `update_bot` / "Set as BOT default").
- Owner 1:1 replies automatically record referenced memories (prompt-injected essentials, turn deltas, and `memory_search` / `memory_list` hits) as an inline read receipt for in-place editing on Desktop and Mobile (`memory.get`), while strictly stripping them for non-owner/guest sessions; smooth multi-step owner workflows also feed background Skill learning suggestions into Inbox after a 15-minute idle flush.
