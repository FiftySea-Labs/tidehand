# P0-4: Desktop Screen Ask, Enhanced Regional Crop Annotation, Global Deep Links & Pinned `Cmd+1..9` Switcher

## 1. Overview & Motivation

This document specifies TideHand **P0-4**, a cohesive desktop productivity and security-hardened workflow release spanning three pillars:

1. **Desktop Screen Ask (`Option+Shift+S` / `Alt+Shift+S`)**: System-wide interactive screen-region capture that stages the screenshot directly into the floating **Quick Mini Dock** without forcing a switch to the main window, while strictly respecting Desktop App Lock.
2. **Enhanced Image Annotation & "Send Annotated Region Only"**: Expanded non-destructive vector annotation tooling (`select`, `freehand`, `rect`, `ellipse`, `line` with 0°/45°/90° Shift-snap, `arrow`, auto-increment numbered `badge`, `text`; 6 curated high-contrast colors; 3 stroke weights; mark selection/move/resize/restyle/delete; Undo/Redo; temporary hide via hold `H` or Eye button; Copy/Save with rendered marks) plus an interactive **"Send annotated region only"** crop box that burns marks onto a high-resolution sub-image and injects normalized original-image crop coordinates into the multimodal prompt hint.
3. **Global Deep Links (`ask`, `project`, `mcp/install`) & `Cmd+1..9` Pinned Switcher**:
   - `tidehand://ask?prompt=<text>&botId=<id>&projectId=<id>` (prefill-only, never auto-sends).
   - `tidehand://project/<projectId>[/file?path=<relPath>]` (safe relative-path navigation).
   - `tidehand://mcp/install?name=<name>&config=<base64-json>` (strict fail-closed Streamable HTTP parser compatible with Cursor/LM Studio/Smithery conventions; opens Settings → MCP prefilled with untrusted-link review notice; never saves or connects automatically).
   - `Cmd+1..9` (macOS) / `Ctrl+1..9` (Windows/Linux) keyboard shortcut to jump directly to the 1st–9th pinned sidebar entity.

---

## 2. Pillar 1: Desktop Screen Ask (`screenAsk`)

### 2.1 Global Shortcut & Configuration

- Add `'screenAsk'` to `GlobalShortcutId` (`src/shared/overlay.ts`), `ALLOWED_SHORTCUT_IDS`, and `SETTINGS_PLACE_ANCHORS.shortcuts` (`src/shared/settings-places.ts`).
- Default chord: `'Alt+Shift+S'` (rendered as `⌥⇧S` on macOS, `Alt+Shift+S` on Windows/Linux).
- Exposed in **Settings → Shortcuts** (`src/renderer/app/shortcuts.ts`, `ShortcutsSettings.tsx`, and Settings Search catalog `preferences.search.ts`) with full recording, disable, reset, and OS-conflict detection.

### 2.2 App Lock Boundary

- When Desktop App Lock (`app-lock.ts`) is active, triggering `screenAsk` MUST NOT execute any screen capture process and MUST NOT open Quick Mini Dock.
- Instead, TideHand focuses the main window so the Desktop App Lock unlock screen is shown cleanly.

### 2.3 Screen Capture Contract (`src/main/desktop/screen-ask.ts`)

- Re-entrancy guard: ignore duplicate triggers while an interactive capture is already in flight.
- **macOS (`darwin`)**:
  - Generates a unique temporary file path in `os.tmpdir()` (`tidehand-screen-ask-<uuid>.png`).
  - Spawns `/usr/sbin/screencapture` with fixed argument array `['-i', '-x', tmpPath]` via `execFile` (no shell interpolation).
  - **Clean cancellation**: If the user presses `Esc` (no output file or 0-byte file), returns `{ status: 'cancelled' }` with zero error toast and without opening Mini Dock.
  - **Success**: Reads PNG bytes, removes the temporary file unconditionally in `finally`, enforces `MAX_ATTACHMENT_BYTES`, and returns `{ status: 'captured', name, mimeType: 'image/png', base64, bytes }`.
  - **Error**: Returns `{ status: 'error', reason }` (e.g., permission denied or binary error).
- **Windows / Linux**:
  - Safely degrades without shell interpolation by returning `{ status: 'unsupported', platform }` and opening Quick Mini Dock with a calm localized notice prompting the user to paste a screenshot with `Ctrl+V`.

### 2.4 Quick Mini Dock Intake & In-Dock Annotation

- `OverlayWindowsController` stores a single-use `MiniDockIntakePayload` (`screen_ask` | `ask_prefill` | `notice`) and increments `miniDockIntakeSeq` on `OverlayStateSnapshot`.
- `OverlayMiniDock` pulls and atomically clears pending intake via IPC action `overlay.consumeMiniDockIntake` (avoiding large base64 payloads inside `OverlayStateSnapshot` broadcasts and surviving cold-window startup).
- On `screen_ask` intake:
  - Stages the captured PNG on the selected BOT via `attachments.stageFromData`, attaches it to the Mini Dock composer strip with a direct **Annotate / Crop** trigger (`edit` Reicon), and focuses the Mini Dock input immediately without focusing or switching to the main window.
  - Users can annotate/crop the staged screenshot directly in Mini Dock and send; burn-in and crop region metadata run identically to the main chat composer.

---

## 3. Pillar 2: Enhanced Image Annotation & "Send Annotated Region Only"

### 3.1 Backward-Compatible Data Model (`src/shared/image-annotation.ts`)

- **Colors (6 curated high-contrast colors)**:
  - Preserves existing 3: `'red'` (`#FF3B30`), `'amber'` (`#F59E0B`), `'cobalt'` (`#2563EB`).
  - Adds 3: `'emerald'` (`#10B981`), `'violet'` (`#8B5CF6`), `'ink'` (`#18181B`).
  - Matching CSS swatch tokens `--ann-swatch-*` live exclusively in `src/renderer/theme/tokens.css` (zero raw color literals in renderer stylesheets/TSX).
- **Stroke Weights (3 levels)**:
  - `AnnotationWeight = 'thin' | 'medium' | 'bold'` with multipliers `0.65`, `1.0`, `1.55`.
  - Optional `weight?: AnnotationWeight` on every `ImageAnnotationItem` (defaults to `'medium'` for 100% backward compatibility).
- **Mark Kinds**:
  - Existing: `freehand`, `rect`, `arrow`, `text`.
  - Added:
    - `ellipse`: `{ id, kind: 'ellipse', color, weight?, x0, y0, x1, y1 }`
    - `line`: `{ id, kind: 'line', color, weight?, x0, y0, x1, y1 }` — holding `Shift` while drawing or resizing snaps endpoint angles to 0°/45°/90° increments in natural pixel space (`snapLineEndpoint`).
    - `badge`: `{ id, kind: 'badge', color, weight?, x, y, number }` — auto-increment numbered circles (`1`, `2`, `3`, ..., up to `99` via `nextBadgeNumber`).
- **Selection & Manipulation**:
  - Pure geometry helpers (`src/shared/image-annotation-geometry.ts`) provide hit-testing (`hitTestAnnotationItem`), bounding box calculation (`getAnnotationItemBounds`), translation (`translateAnnotationItem`), and corner/endpoint resizing (`resizeAnnotationItem`) while keeping all coordinates clamped in `[0..1]`.
  - Selecting an existing mark highlights it with calm handles, allows drag-move, handle-resize, live color/weight restyling, and deletion (`Delete` / `Backspace` or toolbar button).
- **Visibility Toggle & History**:
  - Undo/Redo stack (`Cmd/Ctrl+Z`, `Cmd/Ctrl+Shift+Z`, up to 40 snapshots) and Clear.
  - Hold `H` key (when not typing in a text input) OR click the Eye button (`eye` / `eyeOff` Reicon) to temporarily hide marks while inspecting the underlying image.
- **Copy & Save with Rendered Marks**:
  - Copy button renders the current image + marks (and active crop region when enabled) to PNG and writes it to the clipboard (`copyPngBlobToClipboard`).
  - Save button renders the current image + marks (and active crop region when enabled) to PNG and saves/downloads it (`downloadPngBlob`).
- **Toolbar Row Grouping**:
  - `.annotator-toolbar` organizes controls into explicit semantic rows (`Tools | Colors`, `Weights | Visibility & History`, and `Crop/Export + Cancel/Done`) so vertical separators only sit between same-row groups and never dangle orphaned at wrapped row edges.

### 3.2 "Send Annotated Region Only" (`cropRegion`)

- `ImageCropRegion = { x0: number; y0: number; x1: number; y1: number }` in normalized original-image `[0..1]` coordinates.
- `computeAutoCropRegion(items, paddingRatio = 0.12)`:
  - Computes the union bounding box of all annotation items.
  - Applies `12%` padding around the mark span (with a minimum `0.03` normalized margin so compact badges/points retain readable context), clamped to `[0..1]` and enforcing `MIN_CROP_SPAN = 0.04`.
- User interaction:
  - Toggling **"Send annotated region only"** computes the initial auto-crop box around existing marks (or a centered `[0.2, 0.2, 0.8, 0.8]` box if no marks exist yet), renders a calm dimmed mask outside the crop box, and exposes draggable body + 8 corner/edge resize handles.
  - Adding new marks outside the current auto-crop box does not clobber manual adjustments; a compact reset/auto-fit button re-fits to marks on demand.
- Burn-in & Multimodal Prompt Hint:
  - `burnAnnotationsToPng(sourceDataUrl, items, { cropRegion })` renders marks onto the full natural-resolution canvas first (preserving crisp adaptive stroke widths), then extracts the clamped pixel sub-rectangle onto a cropped PNG canvas when `isSubImageCrop(cropRegion)` is true.
  - `ImageAnnotationSummary` extends cleanly with optional `cropRegion`, `originalDimensions`, and `croppedDimensions` (all validated by `sanitizeAnnotationSummary`).
  - `formatAnnotationPromptHint(fileName, summary)`:
    - When `cropRegion` is omitted: preserves the exact existing format.
    - When `cropRegion` is present: appends the normalized original-image crop box (`x 0.xx-0.xx, y 0.yy-0.yy`) and original/cropped pixel dimensions so multimodal vision models retain full spatial context while inspecting the high-resolution crop.

---

## 4. Pillar 3: Global Deep Links & `Cmd+1..9` Pinned Switcher

### 4.1 Deep Link Threat Model & Security Boundaries

All external `tidehand://` URLs are treated as **untrusted attacker-controlled input**:

| Route                                                  | Security Boundary                                                                                       | Fail-Closed Rules                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tidehand://ask?prompt=...&botId=...&projectId=...`    | **Prefill only — NEVER auto-sends.**                                                                    | Rejects malformed `botId`/`projectId` segments, rejects null bytes, rejects `prompt.length > 4096` (raw URL capped at `16384`). Always lands in editable draft composer awaiting explicit human Send.                                                                                                                                                                                                                                                                                                                                              |
| `tidehand://project/<projectId>[/file?path=<relPath>]` | **Safe project-relative navigation only.**                                                              | Validates `projectId` against `SAFE_SEGMENT_RE`. Strictly rejects `..`, `.`, leading `/`, backslashes `\`, Windows drive prefixes (`C:`), null bytes, control chars, or paths > 512 chars. Fails closed (`null`) if `/file` has an invalid `path`.                                                                                                                                                                                                                                                                                                 |
| `tidehand://mcp/install?name=<name>&config=<base64>`   | **Streamable HTTP only; review-only prefill — NEVER auto-saves, auto-connects, or writes credentials.** | Rejects outer URL credentials/port/fragment, duplicate params, `config > 8192` chars, invalid base64/JSON, `mcpServers` wrapper, `stdio`/`command`/`args`/`cwd`, `env`/`headers`/`secretHeaders`/`secretEnv`/`authorization`/`apiKey`/`token`, `sse` or unknown transport types, unknown extra keys, invalid server names, non-HTTPS non-loopback URLs, URL credentials, cloud metadata IPs/hosts, private/reserved non-loopback IPv4/IPv6 (including decimal/hex/octal and IPv4-mapped IPv6), and non-loopback local/intranet/single-label hosts. |

- **App Lock Interaction**: All deep links arriving while Desktop App Lock is active are queued in main-process memory and NEVER dispatched to the renderer or Mini Dock until the user successfully unlocks TideHand.

### 4.2 Shared Pure MCP Install Link Parser (`src/shared/mcp-install-link.ts`)

- Zero Node/Electron/DOM dependencies so main process, renderer, and tests share one source of truth.
- Accepts standard Base64 and URL-safe Base64url (`-`, `_`, optional `=` padding) for `config`.
- Allowed `config` JSON keys: `url` (required) and optional `type` (`'http' | 'streamable-http' | 'streamableHttp' | 'streamable_http'`).
- Returns:

  ```ts
  export type McpInstallRefusalReason = 'config' | 'name' | 'stdio' | 'transport' | 'credentials' | 'url';
  export type McpInstallLinkResult =
    | { status: 'ready'; server: { name: string; url: string } }
    | { status: 'refused'; reason: McpInstallRefusalReason; name: string | null };
  ```
- Desktop Settings → MCP (`McpSettings.tsx` + `McpEditorModal.tsx`):
  - On `status === 'ready'`: navigates to `settings/mcp` and opens `McpEditorModal` prefilled with `{ name, transport: 'http', url, authKind: 'oauth', fromUntrustedLink: true }`, showing a calm L2 untrusted-link warning notice verifying the endpoint URL and confirming nothing has been saved or connected yet.
  - On `status === 'refused'`: navigates to `settings/mcp` and surfaces a clear localized rejection notice explaining the exact security reason (`stdio`, `credentials`, `transport`, `url`, `name`, or `config`).

### 4.3 `Cmd+1..9` / `Ctrl+1..9` Pinned Sidebar Switcher (`src/renderer/app/pinned-switcher.ts`)

- Pressing `Cmd+1`..`Cmd+9` (macOS) or `Ctrl+1`..`Ctrl+9` (Windows/Linux) without `Alt`/`Shift` jumps directly to the 1st–9th pinned sidebar entity in the exact visible pinned order:
  - Uses `pinOrder` for active non-archived entities (`bot`, `group`, `flow`, `project`), matching the active sidebar view (`flows` when viewing Flows with pinned flows, otherwise pinned roster items, falling back across pinned entities when applicable).
- Guardrails:
  - Disabled while Desktop App Lock is active.
  - Disabled while recording shortcuts (`dataset.shortcutRecording === 'true'`) or when any `<dialog open>` modal is open.
  - Respects active text input focus boundaries (`INPUT`, `TEXTAREA`, `SELECT`, `[contenteditable]`, `.cm-content`, or IME `isComposing`) so typing or editing is never disrupted.

---

## 5. Acceptance Criteria

1. **Screen Ask**:
   - `screenAsk` (`Alt+Shift+S`) registers globally via `GlobalShortcutManager`, appears in Settings → Shortcuts and Settings Search, and can be customized/disabled/reset.
   - Triggering while locked never invokes `screencapture` or opens Mini Dock; shows unlock screen instead.
   - Pressing `Esc` during macOS `screencapture -i -x` cancels cleanly with zero error toast and no Mini Dock popup.
   - Capturing a region stages the PNG into Quick Mini Dock focused and ready to type or click Annotate/Crop without switching to the main window.
2. **Image Annotation & Regional Crop**:
   - Backward compatibility preserved for existing `freehand`, `rect`, `arrow`, `text` items and 3 original colors.
   - New `ellipse`, `line` (Shift 0°/45°/90° snap), and auto-increment `badge` (`1`, `2`, `3`...) marks work end-to-end in preview, burn-in, and region summaries.
   - 6 colors and 3 stroke weights supported; selecting a mark allows move, resize, color/weight change, and delete; Undo/Redo and hold-`H`/Eye temporary hide work cleanly; Copy & Save export rendered marks.
   - "Send annotated region only" computes tight mark bbox + 12% padding, allows drag/resize crop handles, burns annotations onto the cropped high-resolution sub-image on send, and appends normalized original-image crop coordinates & dimensions to the prompt hint.
3. **Deep Links & `Cmd+1..9`**:
   - `tidehand://ask` prefills Mini Dock or target BOT/Project draft and NEVER auto-sends; validates segments and `prompt.length <= 4096`.
   - `tidehand://project/<id>[/file?path=<relPath>]` navigates safely and rejects `..`, leading `/`, backslashes, drive prefixes, and null bytes.
   - `tidehand://mcp/install` passes 40+ unit tests (valid Streamable HTTP + adversarial rejections), opens Settings → MCP prefilled with untrusted-link notice, and NEVER saves or connects until Owner clicks Save.
   - `Cmd+1..9` / `Ctrl+1..9` switches to the 1st–9th pinned sidebar entity while respecting App Lock, modal dialogs, and text input focus boundaries.
4. **Quality Gates**:
   - System Skills (`resources/system-skills/` + `_versions/2026-12-23-p0-4-screen-ask-crop-deeplinks.md`), `product-catalog.ts`, and `en` + `zh-CN` i18n catalogs updated in sync.
   - All repo checks pass: `pnpm lint`, `pnpm typecheck`, `pnpm check:theme`, `pnpm check:i18n`, `pnpm check:terminology`, `pnpm check:test-hygiene`, `pnpm check:code-health`, `pnpm check:agent-context`, `pnpm check:system-skills`, `pnpm test`, `pnpm test:ui`, and `pnpm build:desktop`.
