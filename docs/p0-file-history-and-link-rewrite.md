# P0-4: Local File Edit History Snapshots & Automatic Link Rewriting

## Overview

This update strengthens long-form writing safety (thesis drafts, personal journals, multi-chapter fiction) inside Folder-Backed Projects without polluting user directories:

1. **Host-Local File History (`file-history.ts` & `ProjectFileHistoryModal.tsx`)**: Automatically captures pre-write snapshots of manually edited project text files inside `<dataRoot>/projects/<projectId>/file-history/<pathHash>/` (never inside user folders or `.tidehand/`), using a 5-minute coalescing window per source, up to 30 snapshots per file and 50 MiB LRU per project. Exposes `projects.files.history.list`, `projects.files.history.diff` (emitting `TurnChangeFileDiff`-compatible hunks), and `projects.files.history.restore` (capturing a backup of current contents before restoring so every restore is reversible), surfaced directly in the Desktop file toolbar via a calm Local History diff-and-restore modal for editable text files.
2. **Automatic `[[wiki-link]]` & Relative Markdown Link Rewriting (`link-rewriter.ts`)**: When renaming or moving a file or directory via `projects.files.rename` / `projects.files.move` (`updateLinks !== false`), rewrites matching `[[wiki-links]]`, `![[embeds]]` (preserving `#heading` and `|alias`), and relative Markdown links across the project while strictly skipping YAML frontmatter, fenced code blocks, inline code, ambiguous bare stems, `immutableDirs`, and `excludedSubdirs`, and recording a Local File History snapshot for every touched file. Also fixes `renameProjectEntry` to keep `.tidehand/project.json` `pinnedFiles` in sync.

## Security & Compatibility Constraints

- Zero files written into user project folders for snapshots; `deleteProject` cleans up `<dataRoot>/projects/<projectId>/file-history/`.
- New RPCs (`projects.files.history.list`, `projects.files.history.diff`, `projects.files.history.restore`) are registered in `packages/remote-protocol/src/action-contracts.ts` and `src/main/remote/acl/rpc-policy-evaluators.ts` (`PROJECT_READ_ACTIONS` / `PROJECT_COLLABORATE_ACTIONS`) with `excludedSubdirs` and non-owner `immutableDirs` enforcement.
- Existing `projects.files.rename` and `projects.files.move` callers remain 100% compatible (`updateLinks` defaults to `true`, and `updatedLinks` is an additive summary object in the response).
