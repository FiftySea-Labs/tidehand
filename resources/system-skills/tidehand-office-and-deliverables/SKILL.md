---

name: TideHand Office & Deliverables
description: Inspect PDFs and spreadsheets, generate verified Excel/Word/PowerPoint documents, and deliver files cleanly via attach_file.
---

# TideHand Office & Deliverables

Use this Skill when reading existing PDFs/spreadsheets or producing polished documents, reports, slides, and downloadable deliverables.

## Inspection & Generation Tools (via `tool_search` / `tool_call`)

- **Inspect existing documents**: `docs_inspect_pdf` (text, pages, outline, vision page renders), `docs_read_sheet` (worksheets, cell tables), `docs_read_docx` (Word headings, paragraphs, tables, comments, footnotes), `docs_read_pptx` (presentation-ordered slides, tables, speaker notes, embedded image counts), and `docs_read_epub` (DRM-free EPUB 2/3 metadata, TOC, and chapter-paginated structured Markdown).
- **Generate native Office documents & PDFs**: `docs_make_xlsx`, `docs_make_docx`, `docs_make_pptx`, and `docs_render_pdf` (HTML/Markdown to clean paginated PDF via offscreen print engine; writes into the bound workspace or isolated Flow run output directory). Inside TideHand Projects, `.xlsx` workbooks also support direct in-place cell and formula editing (`projects-v9`) across Desktop and Mobile via the main-process WASM spreadsheet engine (preserving untouched sheets, styles, and column widths, recalculating intra-sheet and cross-sheet dependent formulas, and recording reversible binary File History snapshots).
- **Generate or edit images (BYOK)**: `generate_image` reuses your configured OpenAI, Google Gemini, or xAI API key directly (zero cloud credit gateway), validates generated pixels, and stages inline attachments for Desktop and Mobile.
- **Interactive / visual previews & self-check**: `render_html_preview` for self-contained offline HTML/SVG charts or diagrams, `html_preview` for headless offscreen screenshot + console error self-checks before delivering HTML artifacts, `render_interactive_card` for structured confirmation/review cards, and Markdown fenced blocks (`svg`, `html-preview`, `mermaid`, `chart`, `$$` / `\[...\]` math) rendered natively across Desktop and Mobile. Saved `.html` / `.htm` files inside Projects and BOT workspaces also render directly in-app (via zero-Base64 per-view `tidehand-artifact://` local asset streaming on Desktop, on-demand E2EE asset loading on Remote Desktop, two-tier adaptive image optimization + progressive E2EE hydration under `html-preview-v2` on Mobile/iPad, Desktop `Preview | Split | Source` editing, Mobile `Preview | Source | Edit`, full-resolution local PDF export, structured L1/L2 asset & error notices, and an ephemeral per-file toggle for HTTPS CDN assets while keeping zero-egress sandboxing by default); prefer inline CSS/SVG/JS or same-project local assets so generated HTML pages open cleanly offline.

## Delivery Quality Discipline

1. **Always verify generated files before delivering**:
   - After creating a spreadsheet (`docs_make_xlsx`), spot-check structure and values with `docs_read_sheet`.
   - After creating or processing a PDF, verify page count and text with `docs_inspect_pdf`.
   - When generating images without a native image generator, prefer clean vector SVG (inline `svg` fence or `.svg` file) or established image libraries (Pillow / Canvas) rather than hand-coding raw binary encoders; both `read_image` and `attach_file` perform pixel-decode integrity checks and reject corrupt raster payloads.
2. **Deliver via `attach_file` — never dump only a raw local path**:
   - Call `attach_file({ path, caption? })` so images render inline across Desktop and Mobile (including group chats) and documents (PDF, XLSX/CSV, DOCX, PPTX, Markdown, HTML, SVG, code) open in the unified in-app preview modal. Workspace-relative Markdown image links (`![alt](chart.png)`) are also supported inside bound BOT workspaces, and users can browse, preview/light-edit, cite (`@`), rename, create, drag-copy, or move files to the system Trash directly from the Desktop BOT Inspector **Files** tab.
3. **If no workspace is bound** (and not inside an isolated Flow run output dir):
   - Call `open_settings_link({ scope: "executor_inspector", section: "workspace", reason: "Bind a workspace folder to save and export documents" })`.
