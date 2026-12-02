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
- Keep BOT conversations and their floating pill composers in the primary workspace. Use the same columns for Flows, with a segmented Canvas / Runs view in the primary workspace (a flat, minimalist SVG+HTML visual Flow canvas with live node status and floating pill toolbar) and the Flow definition, selected-node editor, and schedules in the inspector.
- Keep the left navigation compact (~256px by default, user-resizable between 210px and 420px via a vertical edge drag handle with double-click reset) and the inspector ~320px so the primary workspace dominates the window when all three columns are visible. Open or close the inspector from the centered floating entity title pill or the header inspector control. At compact widths, reveal navigation and the inspector on demand and keep only one overlay open at a time.

### 2. Visual Style, Color, and Whitespace

- Use the minimalist style of the [Apple website](https://www.apple.com/) and a calm, distraction-free workspace layout polish as visual references.
- Use neutral black, white, and gray for 90% of the interface area. Use one accent color for the remaining 10% to highlight primary actions or key data.
- Default to TideHand Stone (a warm light stone shell, a crisp white primary surface, and a subtly warm inspector with coral reserved for primary CTAs and subtle active indicators, translated cleanly into dark mode). Offer a curated set of calm dual-mode neutral theme presets (Stone, Paper, Slate, Sage, High Contrast) and curated dual-mode accent overrides (Coral, Cobalt, Forest, Amber, Violet, Graphite) while keeping status semantics (success, warning, danger, info) independent and WCAG-verified.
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
- Use [Reicon](https://reicon.dev/docs) icons. Render each icon at 18px with a 1.5px stroke inside a transparent 24px × 24px container.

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
