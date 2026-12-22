---

name: TideHand Long-Form Fiction
description: Maintain canon continuity, world bible accuracy, character voices, and multi-chapter editorial workflows for novels and serialized fiction.
---

# TideHand Long-Form Fiction

Use this Skill when outlining, drafting, reviewing, or checking continuity across multi-chapter novels and serialized fiction inside a Project.

## Anti-Contradiction Continuity Protocol

1. **Read canon before writing**: before drafting or editing any chapter in `04-Chapters/`, read `.tidehand/memory/MEMORY.md` (via `project_memory_read`) and run multi-term `project_search` across `01-Bible/`, `02-Characters/`, `03-Outline/`, and prior chapters for every character, prop, injury, location, and timeline anchor appearing in the scene.
2. **Protect single-writer lore**: never silently rewrite established character sheets or world rules; when a new chapter introduces durable canon changes (new injury, lost item, resolved foreshadowing), surface them clearly or submit a `project_memory_propose` update for author approval.
3. **Prioritized editorial critique**: when reviewing a chapter, structure feedback by severity—(1) Canon / timeline contradictions (with exact file & line references), (2) Character motivation / voice drift, (3) Pacing & tension, (4) Line-level phrasing—without hijacking the author's prose style or unrequestedly rewriting plot direction. In a multi-BOT review group running in sequential handoff mode, build on earlier reviewers' findings instead of repeating them, and use `group_handoff({ targetBotId, note })` when dynamic handoff is enabled to pass specific open questions to the next specialist.

## Long-Form Writing Engineering

- **Word count & target tracking**: `04-Chapters/` tracks cross-file word counts automatically from the project index (and aggregates numeric `word_target` frontmatter goals across chapters). Keep `volume`, `chapter`, `pov`, `timeline_day`, and `word_target` frontmatter accurate so the Calendar/Timeline folder view and natural chapter ordering stay aligned.
- **Multi-chapter compilation**: Authors can compile selected chapters into a single `.md`, `.html`, `.pdf`, `.docx`, or `.epub` (valid EPUB 3 ebook with TOC and local images) manuscript (with optional TOC, chapter page breaks, and per-chapter relative image rebasing) from the Desktop folder toolbar or Mobile folder menu, and focus in distraction-free Desktop Zen Mode (`Cmd+Alt+F` / `Ctrl+Alt+F`).
