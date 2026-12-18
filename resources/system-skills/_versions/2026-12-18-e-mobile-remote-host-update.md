# 2026-12-18e — Mobile Remote Desktop Host App Update (`host-update-v1`)

- **Updated Product Catalog**:
  - `src/main/capabilities/product-catalog.ts` (`mobile-pairing`)
- **Summary of Changes**:
  - Added Owner-only `host-update-v1` remote protocol capability and `hostUpdates.*` RPC actions (`getState`, `check`, `download`, `install`, `cancelPendingRestart`) with strict `OWNER_ONLY_ROLE` ACL enforcement, Owner-scoped `host:status` push events (`host.update_state`, `host.restarting`), and sanitized audit trail logging.
  - Added `HostUpdateDrainCoordinator` (`src/main/desktop/host-update-drain.ts`) supporting `expectedVersion` optimistic locking, auto-chained download-to-install, graceful `when_idle` drain with `scheduler.pause()` admission control and quiet-window verification across runs/transfers/runtime downloads/PTY terminals/browser takeover, a 400 ms pre-quit ACK grace delay, and structured `unsupportedReason` reporting for dev, unsigned, non-`/Applications`, and package-manager host installs.
  - Added Mobile Settings -> Host update controls (`HostUpdateSection`), clickable `HostOverviewCard` update attention row, Updates & About host version shortcut, calm restarting reconnect transition state, 180 s timeout detection, and post-reconnect version verification toasts.
