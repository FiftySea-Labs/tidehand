# 2026-12-22 — P0-5 & P0-6 Document Templates, Structured Capture, Scenario Pack Focus Modes & Domain Skills

- Fixed `sanitizeManifest()` to preserve `assetsDir`, `propertySchemas`, `focusMode`, `dailyNote`, and `documentTemplates`.
- Added declarative `ProjectDocumentTemplate` rendering (`{{date}}`, `{{seq}}`, `onExists: 'open_or_append'`) and zero-LLM structured capture forms on Desktop.
- Extended existing `academic-research-v1`, `personal-ops-v1`, and `content-studio-v1` packs in place via declarative `focusModes` (`semester`, `journal`, `novel`) while keeping the built-in roster at 7 packs.
- Added 3 domain System Skills (`tidehand-study-research`, `tidehand-personal-journaling`, `tidehand-longform-fiction`) and updated `src/main/capabilities/product-catalog.ts` in sync.
