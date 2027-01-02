# Desktop Activity Rail & Dual-Column Sidebar

TideHand Desktop uses a two-column left navigation architecture that aligns with the iPad Navigation Rail while keeping the Stone minimalist hierarchy intact:

1. **Primary Activity Rail (`72px` on macOS, `60px` on Windows/Linux)**
   - Frames macOS traffic lights centered inside the rail (`trafficLightPosition: { x: 10, y: 18 }`).
   - Top slot hosts the foreground-only TideHand Clasp Tide mark (`24px`, single-host) or compact multi-host scope switcher (`⌘⇧H`) with a 4-state `<ConnectionDot>` status indicator.
   - Middle slot defaults to six primary destinations in order (**BOTs**, **Flows**, **Projects** always visible, **Sessions**, **Schedules**, and **Inbox** with two-tier badge) plus an overflow **`···`** menu initially housing **Runs**, **Library**, and **New Window**. Every destination can be drag-reordered vertically on the rail and freely moved in or out of **`···`** via drag-and-drop, inline action buttons, or context menus (persisted locally with one-click reset to defaults).
   - Bottom slot houses the conditional update indicator, the context-list collapse toggle (`⌘\`), and **Settings** (`⌘,`).
   - **Optical Icon Sizing, Warm-Group Hover Tooltips & Click Motion**:
     - Rail triggers size to `42×42px` (`12px` radius) on macOS `72px` rails and `40×40px` (`11px` radius) on `60px` Windows/Linux rails, rendering `22px` (`xl`) glyphs optically calibrated via per-icon scale factors (`0.94×–1.08×`) together with a full-keyline `Bot` glyph (Outline & Filled) so visual weight stays uniform across all destinations.
     - Replaces slow native `title` hints with a zero-dependency right-anchored warm-inverse Portal tooltip (`180ms` initial hover delay, `0ms` vertical warm-group glide across sibling icons, `300ms` cooldown, keyboard `:focus-visible` support, and automatic dismissal on pointer down, menu/popover open, drag start, `Escape`, scroll, or window blur/hide).
     - Active selection transitions combine tactile press compression (`scale(0.91)`), a shared spring-gliding `.rail-active-pill` backdrop across the middle nav items (`--ease-spring-calm`, graceful cross-zone fade/bloom when entering or leaving bottom Settings, instant alignment on first paint/drag/resize), Outline-to-Filled icon state transition, and restrained single-shot per-icon micro-animations (collapsing cleanly to `0ms` under Reduce Motion).

2. **Context List Pane (`256px` default, resizable `210–420px`)**
   - Renders for **Sessions** and entity browsing domains (**BOTs**, **Flows**, **Projects**) with a streamlined header: domain title, quiet multi-host status line (only when remote hosts are paired), inline live filter input (`Enter` / `⌘K` to jump to global search), and conditional group filter pills.
   - Removes the legacy bottom utility footer so entity lists extend cleanly to the bottom edge.
   - Automatically collapses on standalone destinations (**Inbox**, **Schedules**, **Runs**, **Library**, **Settings**) and inside an active Project (`#/projects/:id`, which owns its internal file/conversation rail) to prevent nested double-sidebar crowding, while keeping the primary Activity Rail always accessible.
