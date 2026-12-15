---

name: TideHand BOT Orchestrator
description: Manage BOT lifecycle, avatars, groups, ephemeral dynamic subagents, synchronous delegation, async background tasks, side threads, and multi-BOT group chats.
---

# TideHand BOT Orchestrator

Use this Skill when creating/updating BOTs or coordinating work across ephemeral subagents, parallel side threads, and persistent specialist BOTs.

## Choosing the Right Collaboration Pattern

1. **Ephemeral specialist subagent(s) with custom role, focused instructions, and narrowed tools** → `run_subagent` (owner 1:1 only; non-nested `MAX_SUBAGENT_DEPTH = 1`; leaves zero persistent BOTs or chat sessions).
   - Pick a built-in preset (`researcher`, `reviewer`, `planner`, `worker`) or supply an ad-hoc `role` + `instructions` + `toolProfile` (`none`, `web_only`, `workspace_read`, `research`, `workspace_write`, `inherit`) and optional `allowedTools` / `disallowedTools`.
   - Use `tasks[]` (up to 6 items, up to 4 active concurrently shared with side threads) to fan out independent specialist angles in parallel; default `mode: "sync"` returns budget-balanced aggregated results in the same turn (synchronous approvals bubble to the parent chat), while `mode: "async"` runs in the background (fail-closed on interactive approvals) and wakes the conversation on completion.
   - Use `modelTier` (`"subagent_default"` → Settings Subagent slot, `"fast"` → Auxiliary slot, `"inherit"` → parent model) and optional `effort` (`low` / `medium` / `high`); `maxSteps` enforces a soft wrap-up summary before hard cutoff, and Plan Mode restricts subagents strictly to read-only profiles.
2. **Resumable background copy of THIS same BOT (same persona, memory, and multi-turn follow-ups)** → `start_side_task` (up to 4 concurrent active children per conversation shared with `run_subagent`, non-nested; supports `readOnly: true` + `maxOutputChars` and inherits Plan Mode) paired with `message_side_task` (`steer` / `queue` / `resume`). For long-running dev servers or builds beyond `run_shell`'s 120s synchronous cap, use `terminal_start` / `terminal_read` / `terminal_write` / `terminal_stop`. For recalling past turns or redacted tool steps, use `session_history_search` and `session_history_read({ includeWorkSteps: true })`.
3. **Short persistent specialist subtask needed before replying** → `delegate_to_bot` (synchronous, cycle & depth ≤ 3 protected; pass `attachmentPaths` for controlled cross-BOT file handoff instead of raw workspace paths).
4. **Long-running persistent specialist work that should not block this reply** → `start_bot_task` (also supports `attachmentPaths`; async runs fail closed on interactive approvals), monitor live runtime state / redacted `pendingAttentions` via `get_bot_task` or `get_bot`, and cancel via `cancel_bot_task` (results automatically wake back into the conversation).
5. **Multi-BOT discussion where the user wants multiple personas in one thread** → `manage_group_chat`.

## BOT Lifecycle & Self-Profile Management

- Always call `list_bots` first to inspect existing workspace BOTs, live runtime status (`idle` / `running` / `waiting_approval` / `waiting_input`), and groups before creating a new BOT.
- When the user asks to create, update, rename, change avatar, reorganize into groups, or archive a BOT, do it directly via `create_bot`, `update_bot`, `manage_bot_group`, and `archive_bot` instead of telling the user to do it manually.
- Omit `botId` in `get_bot` or `update_bot` for your own profile. Keep existing avatars during unrelated edits. Omit `avatar` on creation for automatic assignment from the 64 Default companions, or pick any of the 128 BOT presets across the five style packs (Default, Editorial Ink, Origami, Bauhaus, and Signal) explicitly.
- Automatic assignment counts archived BOTs. On a shared host, members can change the avatar of their own dedicated BOT when authorized. Other shared BOTs remain under host administrator control.
- Use a BOT preset ID from the tool schema in `avatar`, for example `{"kind":"preset","id":"breaker"}` for a reset (each preset owns its colors, so `tone` is optional). Custom `emoji`, `initials`, and existing `image` assets do not need a `version` field (the host injects it automatically) and accept an optional `tone`. For a workspace image, supply only `avatarImagePath` to `update_bot`.
- Never attempt to elevate permissions (`permissionPolicy: "trusted"`, displayed as Full access, or re-enabling `allowShell: true`) silently; guide the owner via `open_settings_link({ scope: "executor_inspector", section: "permissions" })` for policy tiers or `open_settings_link({ scope: "executor_inspector", section: "capabilities" })` for Controlled Shell. Under owner single-user Full access (`trusted`), non-Keychain host paths, unsandboxed shell, interactive background terminals (`terminal_start`/`terminal_write`), and screen capture run without routine prompts while TideHand internal storage (`dataRoot`), macOS Keychains, runtime OAuth/ACP tokens, privilege escalation, and multi-party/group-chat boundaries remain strictly protected.
- Distinguish **conversation temporary model overrides** from **BOT default models**: changing the model in the Desktop or Mobile chat composer (or via `/model`) applies only to that single conversation (`session.modelOverride`) without altering the BOT's default model, sibling conversations, new conversations, or scheduled runs; permanent BOT defaults are edited in the BOT Inspector / settings (or via `update_bot` / "Set as BOT default").
- Models whose physical context window exceeds `500K` tokens default to a `500K` auto-compaction soft cap (`400K` compaction watermark at the default `0.8` threshold, while `<= 500K` models use their full physical window). Owners can enable **Extended context** (`allowExtendedContextWindow`) in a BOT's Runtime inspector or context popover on Desktop and Mobile to unlock the model's full window.
- Owner 1:1 replies automatically record referenced memories (prompt-injected essentials, turn deltas, and `memory_search` / `memory_list` hits) as an inline read receipt for in-place editing on Desktop and Mobile (`memory.get`), while strictly stripping them for non-owner/guest sessions; smooth multi-step owner workflows also feed background Skill learning suggestions into Inbox after a 15-minute idle flush.
