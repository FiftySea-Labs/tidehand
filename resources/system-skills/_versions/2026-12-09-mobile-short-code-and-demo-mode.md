# 2026-12-09 · Mobile Short Pairing Code & Offline Demo Mode

- Added `mobile-pairing` help entry to `src/main/capabilities/product-catalog.ts` documenting QR code, 8-character short pairing code (`XXXX-XXXX`) with 6-digit SAS verification, custom relay/LAN override, and offline Mobile Demo Mode.
- Updated `tidehand-secrets-and-integrations/SKILL.md` to reference `open_settings_link({ scope: "settings", page: "remote" })` and `app_capabilities({ scope: "help", capabilityId: "mobile-pairing" })` for mobile pairing guidance.
