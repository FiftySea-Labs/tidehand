# 2026-12-16c — Desktop Sidebar Top-Left Host Switcher & Slim Utility Footer

- **Updated Product Catalog**:
  - `src/main/capabilities/product-catalog.ts` (`remote-mobile-pairing`)
- **Summary of Changes**:
  - Moved the Desktop multi-host switcher from the bottom of the left sidebar into the top-left sidebar brand slot (staying zero-chrome as the Clasp Tide vector mark when no remote hosts are paired, and evolving in place into a bare-at-rest host scope switcher once paired) while surfacing a compact clickable remote-host chip beside the sidebar expand button whenever the sidebar is collapsed on a remote host.
  - Replaced stacked bottom sidebar pill boxes with a single slim, bare-at-rest utility footer (`Workspace ⌄` on the left without duplicating Inbox or its badge, and `Settings` on the right), lightened top-left sidebar tool buttons to bare-at-rest chrome, and folded the sort-order menu button inline beside `BOTs | Flows` when zero custom groups exist.
