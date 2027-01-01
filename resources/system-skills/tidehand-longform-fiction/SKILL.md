---

name: TideHand Long-Form Fiction
description: Maintain canon continuity, world bible accuracy, character voices, and multi-chapter editorial workflows for novels and serialized fiction.
---

# TideHand Long-Form Fiction

Use this Skill when outlining, drafting, reviewing, or checking continuity across multi-chapter novels and serialized fiction inside a Project.

## Anti-Contradiction Continuity Protocol

1. **Read canon before writing**: before drafting or editing any chapter in `04-Chapters/`, read `.tidehand/memory/MEMORY.md` (via `project_memory_read`) and run multi-term `project_search` across `01-Bible/`, `02-Characters/`, `03-Outline/`, and prior chapters for every character, prop, injury, location, and timeline anchor appearing in the scene.
2. **Protect single-writer lore**: never silently rewrite established character sheets or world rules; when a new chapter introduces durable canon changes (new injury, lost item, resolved foreshadowing), surface them clearly or submit a `project_memory_propose` update for author approval.
3. **Prioritized editorial critique**: when reviewing a chapter, structure feedback by severity—(1) Canon / timeline contradictions (with exact file & line references), (2) Character motivation / voice drift, (3) Pacing & tension, (4) Line-level phrasing—without hijacking the author's prose style or unrequestedly rewriting plot direction. In a multi-BOT review group with BOT-to-BOT `@mention` collaboration enabled, build on earlier reviewers' findings instead of repeating them, and `@mention` the next specialist (or `@mention` the requesting Lead to synthesize) when specific follow-up is needed.

## Long-Form Writing Engineering

- **Word count & target tracking**: `04-Chapters/` tracks cross-file word counts automatically from the project index (and aggregates numeric `word_target` frontmatter goals across chapters). Keep `volume`, `chapter`, `pov`, `timeline_day`, and `word_target` frontmatter accurate so the Calendar/Timeline folder view and natural chapter ordering stay aligned.
- **Multi-chapter compilation**: Authors can compile selected chapters into a single `.md`, `.html`, `.pdf`, `.docx`, or `.epub` (valid EPUB 3 ebook with TOC and local images) manuscript (with optional TOC, chapter page breaks, and per-chapter relative image rebasing) from the Desktop folder toolbar or Mobile folder menu, and focus in distraction-free Desktop Zen Mode (`Cmd+Alt+F` / `Ctrl+Alt+F`).

## Project editing

Use New chapter to allocate the next file in the chapter folder. Keep the title on one line. In local desktop capture, paste body paragraphs into the optional body field. For an older remote host without body support, open the created chapter before adding the body. File-level templates that need a sequence number cannot be inserted as a paragraph.

Desktop project search requires an explicit create selection. Confirm the destination and resolve unsaved changes before moving or renaming files. Use the tab menu for recently closed documents. Insert meeting notes or an excerpt with `/meeting` or `/excerpt`. Choose Save snippet to keep text in this window or explicitly save a named copy on the project host. My project snippets is private to the same user on that host and project. Reopen the library on a paired device to retrieve the latest list. While offline or using an older host, use built-in snippets. An unavailable library does not mean its contents were deleted. Mobile provides meeting and excerpt buttons and a destination picker for ordinary new documents.

On phone and iPad, open Projects → Files and tap the current file type below search. Choose All to clear the filter. A folder with no matches can still contain files of other types. Project search spans the project independently of this filter. In a narrow tablet pane, choose the sort order in the same picker. If another device saves a different version while you edit, review the differences and choose Save copy to keep both versions.

In Desktop Projects, click the file type below search to filter the tree or search results. Right-click a document tab or press Shift+F10 on the focused tab to open its saved version in a new window or beside the editor, reveal it in the file tree, copy its relative path, or close tabs. A new file window starts from the saved file and keeps its own tabs and drafts. If the host changes before opening, choose the file again on the correct host. Saving there can trigger a conflict prompt in the original editor. Close Other Tabs keeps the targeted tab. Close All Tabs applies to this window's project and prompts before closing an unsaved draft.

For tab-separated notes, select multiple lines and choose Convert to table. The first line becomes the header. The editor preserves pinned files when making room for new tabs and removes discarded paths from navigation after successful trash operations.

Desktop writers can extract a selection into a new Markdown file. Keep the original by default. Only replace it with a wiki link after successful creation and a matching selection. In a project with daily journaling enabled, preview the date and path before appending a quote to the Highlights section. The source stays open. Creating a note, appending a quote and saving a snippet require no model call.

When transferring selected text across directories, verify project-relative links in the destination preview. Leave the source intact for incomplete links and review any unresolved references. For templates, honor an explicit project root and retain unsaved body text when a name is taken. Use intersecting directory scopes for search, keep folder references typed as directories, and wait for move results before changing paths.

After moving a file or folder, look for saved conflict copies under the new path. If local storage is full, keep the original recovery data until the move can be verified.

On compatible hosts, check the project write receipt before repeating an interrupted creation, edit or append. Only undo an append if the host still confirms the same file version. If a newer change exists, compare the file instead.

Use Recent file activity in the project switcher to review changes, undo eligible moves and appends, clear saved positions or turn off document restoration. A move skips duplicate names by default. Preview Keep both or type a new name to avoid a collision. Restored tabs only include verified paths for this host and identity. If a moved document or a linked file changes, review it instead of forcing a reversal.

## Finding a draft on desktop

- Press Cmd+P (Ctrl+P on Windows or Linux) to switch drafts by path, file name or pinyin; duplicate file names show their parent folder path on the right, and Tab cycles search modes. Append `:42` to jump to line 42. With an empty query, Enter returns to the previous file. Cmd+Shift+F searches file contents. Select All for conversations and metadata.
- Opening Projects on Desktop resumes your last active project on the current host automatically. Select folders with Cmd/Ctrl or Shift, then use the folder button beside search → Save search scope. Scopes are local to this account, host and project. Each project allows 20 scopes of up to 12 folders. These narrow search only. Choose Whole project to clear a scope. Pinned folders and pinned files appear together in the collapsible Pinned section where folders expand in place; clicking any folder row expands or collapses it without leaving the editor (use Open folder view in the folder menu or Alt+Click for wide List, Table, Gallery, or Calendar folder views switched from the header mode pill). Click any parent folder segment in the header breadcrumb to browse sibling files, reveal it in the tree or start a new file there.
- Find project commands with Cmd/Ctrl+K. Customize shortcuts in Settings → Shortcuts. In Sessions, use Search message history for older text and choose the appropriate archive filter. Retry partial results before assuming that a passage is absent.

## Reusable Markdown

Search with a slash in the Desktop editor to insert a window snippet, private snippet or inline project template. Enter confirms a command. Tab and Shift+Tab navigate fields. Esc leaves the text in place. On Mobile use Previous field, Next field and Done. Only explicit field ranges are substituted. An author must be supplied by the user. Save a private snippet on a compatible host to edit, categorize or favorite it across devices. If the version changed, reload or save under another name.

Desktop New can copy the current draft or start with pasted plain text after an explicit clipboard action. Preview the destination and check unsaved changes. On compatible hosts include an optional body when creating a chapter. Resolve a name collision by renaming, inspecting the existing document or explicitly appending the pending body. Preview whole-line edits. Drag sibling headings in the outline or use Alt+Up/Down to move a section with its descendants.

For Append to or Move to, review the target path, section and links. The editor removes the original only after a confirmed target write and a matching source selection. Keep the original when the write is uncertain. Check the operation status before trying again.

Never remove source text after an uncertain transfer or a replayed receipt. Moving a selection does not allow undoing only its destination in file activity. Review a changed snippet before trying to remove it again. A mismatched draft remains pending until the user chooses a version.

Use the command list or configure project shortcuts to duplicate the current Markdown document or create one from clipboard text. Review the destination and contents before confirming.

For linked documents moved together, undo the batch from Recent file activity. The host checks each restored link before continuing in reverse order. If an outside edit blocks a step, keep that edit and review the remaining operations.

On phone and tablet, creating a writable blank Markdown note opens its editor after the title. Use Sync beside file search for pending notes, recent work and reading handoff. When offline, drafts target the current known folder. If a name is already taken, compare both versions and choose a new filename. A cached listing may be stale, so retry when the host is online. On Desktop, editable Markdown auto-saves by default, switches modes via the compact mode pill, tucks block insertions under `+ Insert` on the borderless formatting strip, and exposes Quote in chat (`Cmd/Ctrl+Shift+L`), inline AI rewrite (`Cmd/Ctrl+J`), line organization, snippet saving, and note extraction from the zero-shift right-click context menu across Read, Live Preview, Split, and Source views. Share the reading position under Cross-device reading sync in the document `···` menu after edits are saved.
