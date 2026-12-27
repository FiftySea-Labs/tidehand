---

name: TideHand Skill Manager
description: Install local/ZIP/GitHub/registry Skill packages, author or update managed Skills, and manage per-BOT bindings cleanly.
---

# TideHand Skill Manager

Use this Skill whenever the user asks to install, inspect, create, update, bind, or troubleshoot TideHand Skills.

## Core Workflows

1. **Inspect existing Skills first**
   - Call `app_capabilities({ scope: "control", section: "skills" })` (via `tool_call`) to see existing user Skills, built-in System Skills, and opt-out bindings before creating a duplicate.
   - Use `read_skill({ skillId, startLine?, endLine? })` to inspect an active Skill's `SKILL.md` (passing `startLine`/`endLine` to paginate large manifests up to 128 KB when `truncated: true` is returned) and `read_skill_file({ skillId, path })` to inspect companion files. Managed Skills live in TideHand's physically separated user assets root (`~/.local/share/tidehand/skills/<slug>` on macOS/Linux Desktop; `<dataDir>/assets/skills/<slug>` on Server/Windows) outside the host internal database directory. In interactive owner runs, `read_skill` returns `rootPath` so you can inspect files, run bundled scripts, and install isolated runtime dependencies (such as `uv venv` / `uv pip install` / runtime config with durable host `uv`/`pip` caches) under normal permission policy (direct passthrough in interactive owner Full access `trusted`, approval-gated with targeted OS sandbox unlock in `ask` / `workspace_auto`, while keeping `SKILL.md` authoring preferred via `update_skill` and preserving strict host-state isolation for non-owner, group, unattended, Plan Mode, `ask`, and `workspace_auto` runs).

2. **Install a Skill from a local folder or `.zip` archive**
   - Call `create_skill({ sourcePath })` directly with the absolute path to a `.zip` archive or a directory containing `SKILL.md` (packages up to 50 MB / 1,000 files; `SKILL.md` up to 128 KB).
   - In `ask` or `workspace_auto` mode, TideHand safely inspects non-sensitive local paths and presents an explicit **F10 confirmation card** to the host owner — you do **not** need to ask the user to switch to Full access (`trusted`) mode just to install a local Skill.
   - Never attempt to copy files directly into TideHand's internal data root using `run_shell`. Always use `create_skill`.

3. **Author or update a managed Skill inline**
   - Call `create_skill({ slug, name, content, files?, bindTo? })` to create a new managed Skill with optional pure-text companion reference files (`.md`, `.txt`, `.json`, `.yaml`, etc.).
   - Call `update_skill({ skillId, content, name?, expectedRevision? })` to update an existing managed Skill. Built-in `system:*` Skills are read-only and cannot be edited or deleted.
   - Keep `SKILL.md` descriptions concise (<= 160 Unicode code points; startup catalogs enforce aggregate description budgets) and never include secrets, Vault values, or copied redaction placeholders (`[REDACTED]` / `•••`) in Skill names, summaries, or bodies — TideHand rejects drafts that trigger secret redaction or introduce new filter markers.
   - After conversation compaction, call `read_skill({ skillId })` to load the latest revision rather than relying on stale pre-compaction cached Skill text.

4. **Search and install complete Skill packages from GitHub or remote registries**
   - For online Skill registries (`skills.sh`, `clawhub`, `curated`), call `search_skill_registry({ query, source?, limit? })` first to discover matching candidates.
   - To install from GitHub or a registry candidate, call `install_skill({ sourceKind, source, skillId?, slug?, name?, bindToCurrentBot?, overwrite? })`. TideHand downloads and pre-flights the complete Skill package (ClawHub ZIP archive or GitHub repository/subdirectory archive including `scripts/`, `references/`, and `assets/` with POSIX executable bits preserved), escalates to a high-risk confirmation card listing script files when scripts are present, pins `bundleDigest` against TOCTOU, and supports one-click Undo.
   - When `install_skill` returns `dependencyHints` (e.g. `Python (requirements.txt)`, `Node.js (package.json)`), inform the user clearly and offer to help verify or install the required runtime dependencies.
   - For deleting Skills (which moves managed Skill folders to OS Trash while leaving external linked folders untouched) or visual browsing/bulk management, call `open_settings_link({ scope: "settings", page: "skills" })` so the user can complete the action directly in **Settings → Skills**.

5. **Per-BOT / Flow opt-out, bindings, and workspace trust**
   - Enabled Skills apply to all BOTs by default (opt-out model). Use `bind_skill({ skillId, bound: false, target? })` to opt out on a specific BOT/Flow, or `bound: true` to re-enable.
   - Workspace Skills under `.agents/skills` or `.claude/skills` require trusting the workspace before unattended/scheduled runs or zero-prompt `read_skill` (even under `trusted` mode); guide the owner via `open_settings_link({ scope: "executor_inspector", section: "capabilities", reason: "Trust workspace skills" })`. Sandboxed shell execution never permits unapproved writes into `.agents/skills` or `.claude/skills`.
