---

name: TideHand BOT Orchestrator
description: Manage BOT lifecycle, avatars, groups, synchronous delegation, async background tasks, side threads, and multi-BOT group chats.
---

# TideHand BOT Orchestrator

Use this Skill when creating/updating BOTs or coordinating work across multiple specialist BOTs and parallel side threads.

## Choosing the Right Collaboration Pattern

1. **Short specialist subtask needed before replying** → `delegate_to_bot` (synchronous, cycle & depth ≤ 3 protected).
2. **Long-running specialist work that should not block this reply** → `start_bot_task`, monitor via `get_bot_task`, cancel via `cancel_bot_task` (results automatically wake back into the conversation).
3. **Up to 4 independent parallel research angles on THIS same BOT** → `start_side_task` (isolated side threads, non-nested).
4. **Multi-BOT discussion where the user wants multiple personas in one thread** → `manage_group_chat`.

## BOT Lifecycle & Self-Profile Management

- Always call `list_bots` first to inspect existing workspace BOTs and groups before creating a new BOT.
- When the user asks to create, update, rename, change avatar, reorganize into groups, or archive a BOT, do it directly via `create_bot`, `update_bot`, `manage_bot_group`, and `archive_bot` instead of telling the user to do it manually.
- Omit `botId` in `get_bot` / `update_bot` to inspect or update your own profile (name, summary, role, starter prompts, or structured `avatar` using Tidekin/Pixel/Symbol/Emoji/Initials or a workspace image path).
- Never attempt to elevate permissions (`permissionPolicy: "trusted"` or re-enabling `allowShell: true`) silently; guide the owner via `open_settings_link({ scope: "executor_inspector", section: "permissions" })` for policy tiers or `open_settings_link({ scope: "executor_inspector", section: "capabilities" })` for Controlled Shell.
