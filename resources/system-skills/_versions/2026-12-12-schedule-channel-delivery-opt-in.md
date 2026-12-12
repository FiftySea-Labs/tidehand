# 2026-12-12 · Opt-In Per-Schedule External IM Delivery & Channel Session Mirroring

- Updated `tidehand-automation-triggers/SKILL.md` to document opt-in external IM schedule pushes (channels default to off on creation/QR binding; desktop/mobile schedules default to TideHand-only and support explicit per-schedule `pushToChannelIds` across BOTs and Flows; schedules created inside an IM DM bind and push back to that DM; successful external pushes mirror into the target channel session and persist structured delivery receipts).
- Updated `tidehand-secrets-and-integrations/SKILL.md` to align `channel_list_targets`, `channel_send_message`, and per-schedule external IM authorization.
- Updated `src/main/capabilities/product-catalog.ts` (`flows-vs-schedules`) to note explicit per-schedule external IM delivery and channel delivery receipts across Desktop and Mobile.
