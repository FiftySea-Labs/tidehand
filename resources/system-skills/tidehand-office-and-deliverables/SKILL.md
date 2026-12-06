---

name: TideHand Office & Deliverables
description: Inspect PDFs and spreadsheets, generate verified Excel/Word/PowerPoint documents, and deliver files cleanly via attach_file.
---

# TideHand Office & Deliverables

Use this Skill when reading existing PDFs/spreadsheets or producing polished documents, reports, slides, and downloadable deliverables.

## Inspection & Generation Tools (via `tool_search` / `tool_call`)

- **Inspect existing documents**: `docs_inspect_pdf` (text, pages, metadata) and `docs_read_sheet` (worksheets, formulas, cell tables).
- **Generate native Office documents**: `docs_make_xlsx`, `docs_make_docx`, and `docs_make_pptx` (writes into the bound workspace or isolated Flow run output directory).
- **Interactive / visual previews**: `render_html_preview` for self-contained offline HTML/SVG charts or diagrams, and `render_interactive_card` for structured confirmation/review cards.

## Delivery Quality Discipline

1. **Always verify generated files before delivering**:
   - After creating a spreadsheet (`docs_make_xlsx`), spot-check structure and values with `docs_read_sheet`.
   - After creating or processing a PDF, verify page count and text with `docs_inspect_pdf`.
2. **Deliver via `attach_file` — never dump only a raw local path**:
   - Call `attach_file({ path, caption? })` so the user gets a one-click downloadable attachment card directly in chat or the Flow run result.
3. **If no workspace is bound** (and not inside an isolated Flow run output dir):
   - Call `open_settings_link({ scope: "executor_inspector", section: "workspace", reason: "Bind a workspace folder to save and export documents" })`.
