# Desktop Activity Rail & Dual-Column Sidebar

TideHand Desktop uses a two-column left navigation architecture that aligns with the iPad Navigation Rail while keeping the Stone minimalist hierarchy intact:

1. **Primary Activity Rail (`72px` on macOS, `60px` on Windows/Linux)**
   - Frames macOS traffic lights centered inside the rail (`trafficLightPosition: { x: 10, y: 18 }`).
   - Top slot hosts the TideHand Clasp Tide mark (single-host) or compact multi-host scope switcher (`⌘⇧H`) with a 4-state `<ConnectionDot>` status indicator.
   - Middle slot defaults to five primary destinations in order (**BOTs**, **Flows**, **Projects** always visible, **Schedules**, and **Inbox** with two-tier badge) plus an overflow **`···`** menu initially housing **Runs**, **Library**, and **New Window**. Every destination can be drag-reordered vertically on the rail and freely moved in or out of **`···`** via drag-and-drop, inline action buttons, or context menus (persisted locally with one-click reset to defaults).
   - Bottom slot houses the conditional update indicator, the context-list collapse toggle (`⌘\`), and **Settings** (`⌘,`).

2. **Context List Pane (`256px` default, resizable `210–420px`)**
   - Renders for entity browsing domains (**BOTs**, **Flows**, **Projects**) with a streamlined header: domain title, quiet multi-host status line (only when remote hosts are paired), inline live filter input (`Enter` / `⌘K` to jump to global search), and conditional group filter pills.
   - Removes the legacy bottom utility footer so entity lists extend cleanly to the bottom edge.
   - Automatically collapses on standalone destinations (**Inbox**, **Schedules**, **Runs**, **Library**, **Settings**) and inside an active Project (`#/projects/:id`, which owns its internal file/conversation rail) to prevent nested double-sidebar crowding, while keeping the primary Activity Rail always accessible.
