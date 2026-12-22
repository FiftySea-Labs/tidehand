# P0-5 & P0-6: Declarative Document Templates, Zero-LLM Structured Capture & In-Place Scenario Pack Focus Modes

## Overview

This update eliminates hardcoded domain templates and expands TideHand's 3 existing knowledge/creative Scenario Packs in place (keeping the built-in pack roster concise at 7 packs) while introducing zero-LLM structured capture and 3 concise domain System Skills:

1. **Manifest persistence fix (`manifest.ts`)**: Fixes `sanitizeManifest()` so `assetsDir`, `propertySchemas`, `focusMode`, `dailyNote`, and `documentTemplates` are preserved across every `writeProjectManifest` call.
2. **Generalized document templates (`document-templates.ts` & `projects.files.createEntry`)**: Adds declarative `ProjectDocumentTemplate` definitions supporting `{{YYYY}}`, `{{MM}}`, `{{DD}}`, `{{date}}`, `{{datetime}}`, `{{title}}`, and auto-incrementing `{{seq}}` variables, YAML frontmatter seeding, and `onExists: 'open_or_append'` (enabling 1-click daily note open/create) while preserving 100% backward compatibility with legacy `kind: 'thesis'`.
3. **Zero-LLM structured capture & Desktop Quick Action parity (`ProjectChatPane.tsx`)**: Adds optional `labelKey`, `fields` (with optional per-field `labelKey`), `templateId`, `captureMode`, and `targetPathTemplate` on `ProjectQuickAction`, resolves built-in action and form labels bilingually across Desktop, Mobile, and iPad (falling back cleanly to plain `label` for custom packs), renders structured capture forms on Desktop that write YAML frontmatter + Markdown directly with zero model calls, enforces read-only filtering for `view_only` collaborators, and wires `a2ui_form` and `dispatch_group` dispatchers.
4. **In-place Scenario Pack `focusModes` (`builtins.ts`, `executor.ts`, `registry.ts`)**: Keeps the built-in Scenario Pack list at 7 while extending 3 packs with declarative optional focus-mode overlays:
   - `academic-research-v1`: `research` (default thesis/paper vault) + `semester` (multi-course study, assignments/DDL schema, mistake flashcards, Study Coach guidelines).
   - `personal-ops-v1`: `ops` (default planning/knowledge) + `journal` (daily `YYYY/YYYY-MM/YYYY-MM-DD.md` journal, mood/energy structured capture, gentle evening reflection).
   - `content-studio-v1`: `editorial` (default blog/video/deliverables) + `novel` (world bible, character sheets, foreshadowing tracker, numbered chapters, single-writer `.tidehand/memory/` continuity index).
5. **Domain System Skills**: Adds concise on-demand System Skills (`tidehand-study-research`, `tidehand-personal-journaling`, `tidehand-longform-fiction`) synced with `_versions/` and `product-catalog.ts`.
