# 2026-12-23 · Project Settings Information Architecture & Dual-Platform Redesign

## Summary

- Migrated host-global extensions (`plugins.catalog.*`, `toolPacks.catalog.*`, custom scenario pack library import/delete) out of per-project settings into Desktop Global Settings under `Settings -> Apps & MCP -> Extensions` (`mcp.projectExtensions`), and relocated Trusted LAN Endpoints (`trustedLan.*`) into `Settings -> Permissions -> Access & Grants` (`permissions.trustedLan`).
- Redesigned Project Settings into six isomorphic sections (`General`, `Members`, `Memory`, `Workflow & Templates`, `Sharing & Security`, and `Maintenance`) across Desktop (centered dual-pane L3 modal with identity popover and floating dirty-save bar) and Mobile (adaptive `KeyboardAwareBottomSheet` + `SettingsPrimitives` push stack on iPhone and centered dual-pane FormSheet on iPad).
- Extended `projects.update` manifest patching with validated `instructionsFile`, `assetsDir`, `dailyNote`, and `documentTemplates` fields, closed Desktop/Mobile feature parity gaps (Flows binding, multi-file topic memory, FTS5 index rebuild, `focusMode`, `allowCloudEmbeddingsOnIsolated`, and `removeMetadataDir` on delete), and unified Owner / Manager / Read-only Project Info / Offline access boundaries.

## Updated Surfaces

- `src/main/capabilities/product-catalog.ts` (added `permissions.trustedLan` and `mcp.projectExtensions` settings deep-link references)
- `AGENTS.md` (documented the six-section Project Settings layout and host-scope migration)
