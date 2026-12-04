# TideHand Project Guidelines

## Language

Write this file and all code comments in English to support TideHand's international open-source audience.

## Product Principles

- Let users configure the AI models and providers they use directly.
- Treat value-added features as a longer-term consideration. Provide them exclusively through capabilities built into the AI models, and give users direct access to those capabilities.
- Design each interaction carefully. Keep interactions simple and direct while preserving the full functionality.

## Core Applications

- Desktop client.
- Mobile client.
- Relay server for desktop-to-desktop and mobile-to-desktop connections.

## Feature Design and Implementation

- Document new features before changing code. For changes to existing functionality, update the relevant documentation first. Record the expected behavior, impact, and acceptance criteria.
- Develop a complete design covering requirements, interactions, contracts, failure handling, and acceptance criteria before implementation.

## Code Organization

- Group related code by domain and feature. Give each module a clear responsibility and define its boundaries.
- Introduce domain abstractions where they clarify domain concepts or encapsulate domain rules.
- Keep each file focused and easy to maintain. Split it into cohesive files when its responsibilities broaden or its size makes it difficult to navigate.

## Git Worktrees

Create all additional Git worktrees under `.worktree/` at the project root. Keep that directory ignored in the root `.gitignore`.

## Default Frontend Design Requirements

Apply these defaults to TideHand's frontend. Update this section as additional design requirements are confirmed.

### 1. Layout and Information Hierarchy

- Exclude visible boxes within boxes, nested cards, and unnecessary dividers.
- Omit taglines, subtitles, secondary labels, and explanatory interface copy.
- Establish information hierarchy through alignment and spacing.
- Structure the Mac home without a separate full-width top title bar: let the primary workspace and inspector extend to the top of the window, place the foreground-only TideHand Clasp Tide vector mark (no dark rounded-square background tile, adapting cleanly to Light and Dark surface tokens) at the top-left of the collapsible sidebar beside Search and New (avoid plain text titles in the sidebar header), and place the sidebar collapse/expand button (`⌘\` / `Ctrl+\`) at the top-left corner of the primary workspace when expanded. When collapsed or at compact desktop widths, smoothly animate the button via layout coordinates (`left`/`top`, never CSS `transform` so Electron `-webkit-app-region` hit-testing stays aligned) to directly below the macOS traffic lights in the brand icon's position (`left: 14px`, `top: 50px`), keeping Settings and workspace actions at the bottom of the sidebar.
- Keep a continuous frameless window drag strip across the top of the desktop shell (ordered first in the DOM before interactive surfaces) covering workspace, inspector, and settings top padding, and place floating `no-drag` chrome controls such as the sidebar toggle after workspace content in DOM order so Electron's pre-order draggable-region calculation never swallows clicks on BOT, Flow, or Settings views.
- Keep BOT conversations and their floating command-dock composers in the primary workspace. Render desktop chat transcripts exclusively in an editorial document-first layout (without a Bubble/Document style toggle in Settings): assistant prose, Markdown tables, code blocks, and inline cards breathe directly on the primary `--surface` canvas without a wrapping gray bubble, while user prompts appear as compact right-aligned neutral pills (`18px` radius, subtle `1px` hairline border, max-width `74%` / `540px`). Keep cold-start setup notices (such as missing AI model providers) as a slim, centered pill strip with an inline accent link rather than a full-width heavy banner box.
- Present failed or interrupted BOT turns on both Desktop and Mobile as a calm inline error card anchored inside the conversation stream (`--quiet` surface, `1px` hairline border, `14px` radius, neutral primary/secondary copy with semantic `--status-danger` reserved strictly for the leading alert icon), preserving any pre-failure reasoning/tool activity rail above it, unifying primary recovery actions (`Retry` or contextual `Model settings`, plus `Edit & resend`) inside the card, and folding raw error codes, references, and protocol details behind an expandable `Technical details` disclosure with direct `Run details` and `Diagnostics` links.
- Keep desktop message hover actions focused and scannable: show at most four primary actions (Copy, Reply, Retry/Edit, and More `⋯`) on hover or focus-within, folding secondary actions (Read aloud, Side question, Fork, Rewind, Run details, Delete) into the More popover.
- Design the desktop floating composer as a calm elevated command dock (`20px` radius, soft bottom canvas fade edge so scrolled messages never hard-clip, and a subtle coral focus halo). Dock reply quotes and queued-message strips flush onto the top of the composer as an attached collar rather than disconnected floating boxes. Keep secondary left-hand toolbar triggers (`+`, model/effort, permission policy) bare at rest with hover pill reveals, align right-hand circular controls (context gauge, dictation, send/stop) to a uniform `32px` baseline, and keep the primary send/stop control mounted as a single button that smoothly transitions states without losing keyboard focus.
- Use a restrained, purposeful motion grammar defined through semantic CSS tokens (`--motion-instant: 80ms`, `--motion-fast: 150ms`, `--motion-base: 220ms`, `--motion-enter: 260ms`, `--motion-exit: 140ms`, with `--ease-out`, `--ease-in`, and `--ease-move`) on Desktop and a matching centralized motion module (`apps/mobile/src/theme/motion.ts` using `react-native-reanimated` with zero extra native dependencies) on Mobile: animate streaming wait states with a subtle wave indicator and shimmer text on both platforms, render active thinking traces in a compact rolling auto-following viewport (`144px` Desktop / `120px` Mobile, pausing immediately on manual scroll-up with a floating `Latest` pill and auto-collapsing once answer prose begins unless manually pinned), expand/collapse reasoning and tool rails smoothly via `grid-template-rows: 0fr ↔ 1fr`, reveal dialogs, bottom sheets, popovers, and newly appended messages gently on compositor-only properties (`opacity`/`transform`) without replaying entrances on session switch, and collapse all motion to zero under `prefers-reduced-motion: reduce` or the Reduce Motion setting.
- Keep collapsed long messages strictly contained within their transcript column (`grid-template-columns: minmax(0, 1fr)`, `width: 100%; max-width: 100%; min-width: 0; overflow: hidden`), single-line ellipsized with a non-wrapping expand control and full-card tap/click target on both Desktop and Mobile.
- Use the same workspace columns for Flows with a single unified top header (left `Canvas | Runs` segmented switcher, centered floating entity pill, right `Run` / `Stop` CTA with live step progress) and zero secondary action bar. In `Canvas` view, render an edge-to-edge full-bleed SVG+HTML visual Flow canvas with a top-left Run Overlay pill, left entry inputs pill, external `Yes`/`No` port labels, dynamic `ResizeObserver` port alignment, a compact 4-action bottom-center authoring pill (`+ Add step`, `Tidy`, `Undo`, `Redo`), and an independent bottom-left zoom corner HUD (lifting cleanly above the toolbar via container query at narrow widths). Persist pure node drags and tidy layouts via `flows.saveLayout` without bumping semantic Flow versions. In `Runs` view, render a Master-Detail split pane (`268px` filterable run rail with transparent active rows and a `6px` coral indicator dot beside a borderless editorial result stage with collapsible step trace, stacking smoothly below `880px`). Organize the right Flow Inspector as a calm zero-tab, three-section Overview aligned with BOTs (Description with 3-line clamped goal and `Steps & definition` summary row, `Runtime & capabilities` summary rows, and `Automation` with `Notifications & guard` summary row) with four in-inspector drill-down subpages (`Steps & definition` with ellipsized step index and read-only version snapshots, `Workspace & folders`, `Apps & skills`, and `Notifications & guard`), switching seamlessly to the selected Node Inspector with a step-numbered `← N. Step Title` back bar in the inspector header and retiring competing legacy step lists from the basics modal. On Mobile, present Flows portrait-first as a vertical step pipeline with an optional full-viewport topology graph toggle, on-demand run input bottom sheets, and a dedicated Run Detail screen (`/flows/[flowId]/runs/[runId]`) with full Assistant/Group handoff parity.
- Keep the left navigation compact (~256px by default, user-resizable between 210px and 420px via a vertical edge drag handle with double-click reset) and the right inspector quiet and scannable (~320px by default, user-resizable between 280px and 480px via a left-edge drag handle with double-click reset, toggled smoothly via `⌘I` / `Ctrl+I`, the centered floating entity title pill, or the header inspector control). Keep the Desktop entity menus 100% consistent across sidebar right-click, sidebar hover `···`, and right-inspector `···` for BOTs, Flows, and Group Chats via a shared menu and host-level action controller, folding `Move to group` into a submenu with opening/closing delays and a safety triangle; support independent collapsible grouping for Flows alongside BOTs across Desktop and Mobile without bumping semantic Flow versions on group assignment. Structure the right inspector with a compact sticky identity header (`26px` avatar + title + muted subtitle, avoiding oversized centered avatar blocks and duplicate top-bar actions), a sticky underline tab strip, and three calm, borderless Overview groups (Runtime, Capabilities summary, and Automation) with `min-width: 0` flexible labels and `flex: none` trailing controls so switches and pickers never clip. Summarize Apps & Skills as a single status row (all enabled capabilities active by default on an opt-out basis unless explicitly turned off) that drills into an in-inspector subpage for per-executor capability or workspace management, collapse empty webhook placeholders under the Automation `+` menu, keep low-frequency actions such as starting a group chat in the inspector `···` menu, and reveal secondary row actions on hover or focus. At compact widths, reveal navigation and the inspector on demand as smooth overlays and keep only one overlay open at a time.
- Surface the Unified Inbox on Desktop as a quiet icon button with a compact coral badge in the top-left sidebar toolbar (between Search and New) paired with the customizable `⌘⇧I` / `Ctrl+Shift+I` toggle shortcut, keeping outer navigation badges across Desktop and Mobile scoped strictly to actionable items (`Your call` + `Needs a fix`, excluding non-blocking suggestions) while macOS Dock counts `actionable + unread`. Render the Unified Inbox across Desktop and Mobile in three top-level tabs (`Pending`, `Unread`, `Handled`) with zero nested card boxes: group pending items in deterministic priority order (`Your call` amber, `Needs a fix` red, `Suggestions & follow-ups` info-blue), enforce individual review for every `Your call` decision (never exposing batch checkboxes or bulk approval on approvals, inputs, handoffs, pairing, or switch offers), reveal a contextual bottom floating batch action bar with 5-second undo (`⌘Z` / `Ctrl+Z`) only for non-high-risk batch-eligible selections, and hold list order steady on hover with a gentle `900ms` post-action grace settle so rapid triage never misclicks.

### 2. Visual Style, Color, and Whitespace

- Use the minimalist style of the [Apple website](https://www.apple.com/) and a calm, distraction-free workspace layout polish as visual references.
- Use neutral black, white, and gray for 90% of the interface area. Use one accent color for the remaining 10% to highlight primary actions or key data.
- Default to TideHand Stone (a warm light stone shell, a crisp white primary surface, and a subtly warm inspector with coral reserved for primary CTAs and subtle active indicators, translated cleanly into dark mode). Offer a curated set of calm dual-mode neutral theme presets (Stone, Paper, Slate, Sage, High Contrast) and curated dual-mode accent overrides (Coral, Cobalt, Forest, Amber, Violet, Graphite) while keeping status semantics (success, warning, danger, info) independent and WCAG-verified.
- Express remote connection status identically across every Desktop and Mobile surface through a single shared resolver and `<ConnectionDot>`: static gray (`--muted` / `theme.colors.muted`) for disconnected, pulsing yellow (`--status-warning` / `theme.colors.warning`, static under Reduce Motion) for connecting/reconnecting, static green (`--status-success` / `theme.colors.success`) for LAN connected, and static blue (`--status-info` / `theme.colors.info`) for Relay connected.
- Use fine neutral rules between adjacent surfaces and related rows. Give the workspace and conversation panels larger corner radii than list rows, with pill shapes for search and compact actions.
- Exclude gradients, highly saturated colors, neon colors, decorative wallpapers, and cards with complex shadows.
- Give headings a heavier weight and darker color. Use a lighter weight and color for body text.
- Set component padding and margins to 1.5 times those of a conventional page. Leave space open wherever possible.

### 3. Typography, Spacing, and Icons

- Use Geist throughout the interface by default, with curated monospace fallbacks for code blocks.
- Default headings to 18px at weight 600 or 700 and body text to 14px (16px for editorial sections) at weight 400 or 500, while supporting bounded user font-size presets (13px, 14px, 15px, 16px) and three density presets (Compact, Standard, Spacious) aligned to the 4px grid.
- Default primary text to `#181818` and secondary text to `#6A6A6A` in Stone light mode; define all UI colors through semantic CSS tokens rather than raw literals in feature stylesheets.
- Set all spacing values to multiples of 4px.
- Use corner radii from 8px to 40px based on component size and hierarchy. Use smaller radii for small buttons and larger radii for large dialogs.
- Use [Reicon](https://reicon.dev/docs) icons with a unified `1.5px` stroke across a 4-tier semantic size scale (`xs`: `12px` in `14px` box for inline carets and micro pills; `sm`: `14px` in `16px` box for menus, badges, and leading pill icons; `md`: `16px` in `20px` box for composer tools and message hover bars; `lg` default: `18px` in `24px` box for primary navigation and header controls). Keep `.icon` containers `inline-flex`, `flex: none`, vertically centered, and SVG-scaled (`width: 100%; height: 100%`) so icons never overflow or misalign with adjacent text. Render toggleable favorite (`star`) and pin (`pin`) icons as crisp `Filled` accent glyphs when active and `Outline` neutral glyphs when inactive.

### 4. Interaction and Desktop Menus

- Keep secondary actions hidden by default. Reveal them when the user hovers over the area, moves focus into it, scrolls near it, or begins interacting with it.
- Implement opening and closing delays and a safety triangle for multi-level desktop menus. When the pointer leaves a parent menu item toward its submenu, form the triangle from the pointer's departure position and the top and bottom endpoints of the submenu edge facing the parent. While the pointer stays inside the triangle, keep the submenu open and defer switching to other menu items the pointer passes over.

### 5. Visual Acceptance

- Base acceptance on the browser's actual visual rendering. After implementing a UI change, inspect the rendered interface for alignment, line wrapping, whitespace, and visual obstruction. Computed CSS values alone are insufficient for acceptance.

### 6. Language and Appearance

- Default to English and display the product name as TideHand. Offer Simplified Chinese in Settings and display the product name as 搭把手.
- Place Appearance in its own Settings section with Auto, Light, and Dark modes (defaulting to Auto and following the system appearance), curated dual-mode theme presets, curated accent overrides, selectable Clasp Tide App Icon variants (Classic Charcoal default plus Porcelain Light, Abyssal Tide, Coral Signal, Brushed Copper, Frosted Glass, and Minimal Line across Desktop and Mobile), font-size and layout-density presets, High Contrast boost, and Reduce Motion controls.
- Persist appearance preferences authoritatively in the desktop host with a lightweight pre-window snapshot so cold launch never flashes the wrong color scheme, and apply changes immediately across restarts.

### 7. Brand Mark and Unified Design Assets

- Use the flat geometric **Clasp Tide** mark (two 180° symmetric interlocking rounded arms in coral `#E35A42` and warm white `#FAF9F7` on warm charcoal `#1C1B1A`, zero gradients or drop shadows) as TideHand's unified brand icon across Desktop (macOS, Windows, Linux), Web, and Mobile (iOS, Android).
- Treat `design/` at the repository root as the sole authoritative home for master brand vectors, splash screen masters, desktop installer graphics, lockups, and store reference assets. Derive all platform runtime and packaging outputs (`build/icons/`, `build/dmg-background*.png`, `public/`, `src/renderer/assets/`, `apps/mobile/assets/`, and native iOS `Images.xcassets`) via `pnpm sync:assets` and keep `pnpm check:assets` passing so stray or drifted image files never enter the repository.
- Keep mobile splash screens minimalist: use the TideHand Stone neutral canvas (`#F5F3F0` in Light mode, `#1C1B1A` in Dark mode) with the centered Clasp Tide mark and no taglines or subtitles, matching the desktop pre-window background color for flash-free launches.
- Use pure monochrome template icons (`trayTemplate.png` / `@2x` with `setTemplateImage(true)`) for the macOS menu bar and pure white transparent-background silhouettes for Android notifications and monochrome adaptive icons.
- Differentiate BOT and Flow avatars across Desktop and Mobile through silhouette grammar and the shared `@tidehand/avatar-kit` package: BOTs use full circular frames with flat geometric **Tidekin** companions (zero gradients, deterministic per-ID defaults across 8 dual-mode semantic tones, plus optional Pixel, Emoji, Initials, and static 256×256 WebP custom images), Flows use rounded-square engineering badges (`28%` radius + 1px hairline border) with non-anthropomorphic 1.5px geometric symbols, and Group Chats use 2×2 miniature member mosaics.
- Express live entity state (`waiting > error > working > thinking > done > idle > offline`) through a decoupled three-layer avatar system (perimeter status ring, restrained inner expression/symbol, and 2px-cutout corner badge) that works consistently across companions, symbols, and custom images: keep idle list rows strictly static (`0 FPS`), reserve occasional gentle blinking and poke feedback for focused hero avatars, and fall back to static high-contrast ring/expression encoding under `prefers-reduced-motion` and TideHand's `Reduce Motion` setting.

## Internal Guidelines

- Read and follow `.internal/AGENTS.internal.md` before starting work. If `.internal/AGENTS.internal.md` does not exist, ask the user for confirmation before executing any command.
