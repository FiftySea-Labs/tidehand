---

name: TideHand Skill Manager
description: Install local/ZIP/GitHub Skills, author or update managed Skills, and manage per-BOT bindings cleanly.
---

# TideHand Skill Manager

Use this Skill whenever the user asks to install, inspect, create, update, bind, or troubleshoot TideHand Skills.

## Core Workflows

1. **Inspect existing Skills first**
   - Call `app_capabilities({ scope: "control", section: "skills" })` (via `tool_call`) to see existing user Skills, built-in System Skills, and opt-out bindings before creating a duplicate.
   - Use `read_skill({ skillId })` and `read_skill_file({ skillId, path })` to inspect an active Skill's full instructions or companion files.

2. **Install a Skill from a local folder or `.zip` archive**
   - Call `create_skill({ sourcePath })` directly with the absolute path to a `.zip` archive or a directory containing `SKILL.md`.
   - In `ask` or `workspace_auto` mode, TideHand safely inspects non-sensitive local paths and presents an explicit **F10 confirmation card** to the host owner — you do **not** need to ask the user to switch to Full access (`trusted`) mode just to install a local Skill.
   - Never attempt to copy files directly into TideHand's internal data root using `run_shell`. Always use `create_skill`.

3. **Author or update a managed Skill inline**
   - Call `create_skill({ slug, name, content, files?, bindTo? })` to create a new managed Skill with optional pure-text companion reference files (`.md`, `.txt`, `.json`, `.yaml`, etc.).
   - Call `update_skill({ skillId, content, name?, expectedRevision? })` to update an existing managed Skill. Built-in `system:*` Skills are read-only and cannot be edited or deleted.
   - Keep `SKILL.md` descriptions concise (<= 160 Unicode code points; startup catalogs enforce aggregate description budgets) and never include secrets, Vault values, or copied redaction placeholders (`[REDACTED]` / `•••`) in Skill names, summaries, or bodies — TideHand rejects drafts that trigger secret redaction or introduce new filter markers.
   - After conversation compaction, call `read_skill({ skillId })` to load the latest revision rather than relying on stale pre-compaction cached Skill text.

4. **Search and install Skills from GitHub or remote registries**
   - For online Skill registries (`skills.sh`, `clawhub`, `curated`), call `search_skill_registry({ query, source?, limit? })` first to discover matching candidates.
   - To install from GitHub or a registry candidate, call `install_skill({ sourceKind, source, skillId?, slug?, name?, bindToCurrentBot? })`. TideHand runs a pre-flight preview, presents an explicit owner confirmation card, and supports one-click Undo.
   - For deleting Skills or visual browsing/bulk management, call `open_settings_link({ scope: "settings", page: "skills" })` so the user can complete the action directly in **Settings → Skills**.

5. **Per-BOT / Flow opt-out, bindings, and workspace trust**
   - Enabled Skills apply to all BOTs by default (opt-out model). Use `bind_skill({ skillId, bound: false, target? })` to opt out on a specific BOT/Flow, or `bound: true` to re-enable.
   - Workspace Skills under `.agents/skills` or `.claude/skills` require trusting the workspace before unattended/scheduled runs or zero-prompt `read_skill` (even under `trusted` mode); guide the owner via `open_settings_link({ scope: "executor_inspector", section: "capabilities", reason: "Trust workspace skills" })`. Sandboxed shell execution never permits unapproved writes into `.agents/skills` or `.claude/skills`.
