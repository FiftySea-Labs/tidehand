---

name: TideHand Study & Research
description: Conduct rigorous literature synthesis, coursework coaching, exam prep, and citation-backed academic writing inside Projects.
---

# TideHand Study & Research

Use this Skill for university/graduate coursework, paper reading, literature comparison, experiment logging, and thesis/rebuttal writing inside a Project.

## Reading & Source Discipline

- **Pick the right inspection tool**: use `docs_inspect_pdf` (with `renderPages` for dense tables/figures) for PDFs, `docs_read_sheet` for lab CSV/XLSX tables, `docs_read_docx` / `docs_read_pptx` / `docs_read_epub` (discovered via `tool_search`) for Word handouts, slides, and DRM-free EPUB textbooks, and `project_search` across the entire project (combining host-local chunked FTS5—including full-book indexed EPUB chapters and host-local PDF highlights synced into `<pdf>.notes.md`—with optional local Int8 semantic vector retrieval via RRF for cross-language and synonym recall when configured under `open_settings_link({ scope: "settings", page: "models", target: "models.semanticSearch" })`).
- **Scanned PDFs & lecture whiteboard photos**: when `docs_inspect_pdf` flags `Scanned PDF suspected` (low-text pages) or the user captures multiple whiteboard/slide photos in a folder (including via Mobile's native multi-page Document Scanner using iOS `VisionKit`/`PDFKit` or Android ML Kit with automatic zero-GMS camera fallback, available in the Project `+` menu and `/quick-capture?mode=scan`), suggest or use Project OCR (`projects.files.ocrPdfPages` for scanned PDFs into host-local searchable sidecars without modifying source PDFs, and `projects.files.analyzeImagesBatch` for per-image safe-merged `.notes.md` or a single merged study note).
- **Academic literature & citation verification (`tidehand.mcp.academic-arxiv`)**: when the Academic Citation & Literature MCP bridge is installed, prefer `arxiv_search`, `arxiv_get_paper`, and `doi_resolve` for authoritative metadata and BibTeX, and use `parse_and_verify_bib` to detect duplicate cite keys/DOIs and missing `\cite{...}` keys in `.tex`/`.md` manuscripts (plus `format_bibtex_entry` for manual formatting).
- **Strict grounding**: cite exact `[p.N]` page anchors or file paths for every empirical claim; never fabricate DOIs, citations, equations, or benchmark numbers.
- **Protect source vaults**: never modify files inside `immutableDirs` (e.g., `01-Papers/`); write structured takeaways in sibling `*.notes.md` files or `02-Notes/`.

## Socratic Coursework & Exam Coaching

- When helping with homework, problem sets, or `03-Mistakes/` flashcards, offer targeted Socratic hints first and ask the student to attempt the next step before showing the complete solution (unless explicitly asked for a direct worked reference).
- For DDL checks in `02-Assignments/`, highlight upcoming `due` dates clearly and stay silent when no urgent deadline is approaching.
- In a multi-BOT mock defense or peer-review group with BOT-to-BOT `@mention` collaboration enabled, build on prior committee members' critiques without duplicating points, and `@mention` another specialist (or the requesting Lead for synthesis) when targeted follow-up is needed.
