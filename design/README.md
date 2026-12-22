# TideHand Design Assets (`design/`)

This directory is the **single source of truth** for TideHand's visual brand identity (**Clasp Tide / 双潮搭手**), platform icon masters, splash screens, desktop installer graphics, and store/social reference materials.

> **Never hand-edit derived files** in `build/icons/`, `build/dmg-background*.png`, `public/favicon.svg`, `public/tidehand.png`, or `apps/mobile/assets/`. Edit the master artwork here and run `pnpm sync:assets`.

## Directory Layout

| Path             | Contents                                                                                                                                                                                                                 |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `brand/`         | Master SVGs (`tidehand-icon-master.svg`, dark/tinted variants, light/dark/mono standalone marks, tray template & color icons, Android notification mark, EN/ZH horizontal lockups) and lossless 1024×1024 reference PNG. |
| `splash/`        | Dual-mode minimalist Stone splash screen mark SVGs (`splash-mark-light.svg` for `#F5F3F0`, `splash-mark-dark.svg` for `#1C1B1A`).                                                                                        |
| `installer/`     | macOS DMG drag-to-Applications minimalist background SVG (`dmg-background.svg`, 580×360 base viewport).                                                                                                                  |
| `readme/`        | Light & Dark WebP product captures embedded in `README.md` and `docs/README.zh.md` (sanitized demo data, optimized for fast GitHub rendering).                                                                           |
| `store/`         | App Store, Google Play, and GitHub Social Preview (`social-preview.svg` / `social-preview.png`) reference materials and size guidelines.                                                                                 |
| `manifest.json`  | Declarative mapping of master sources to platform derivatives.                                                                                                                                                           |
| `generated.json` | Recorded SHA-256 digests used by `pnpm check:assets` to catch out-of-sync or stray assets.                                                                                                                               |

## Brand Mark Rules (Clasp Tide)

- **Geometry**: Two 180° rotationally symmetric rounded arms (`stroke-width: 84` on a `1024×1024` canvas, uniform `76px` negative-space channel, `564×564` centered bounding box).
- **Flat minimalism**: Never apply gradients, bevels, neon colors, or heavy drop shadows to the mark.
- **Clear space**: Keep at least `25%` of the mark's width clear on all sides in standalone lockups and splash screens.
- **Colors**:
  - Default App Icon: Warm Charcoal `#1C1B1A` tile + Coral `#E35A42` (upper-left) & Warm White `#FAF9F7` (lower-right).
  - Dark App Icon: Deep Obsidian `#141312` tile + Coral `#EB654D` & Warm White `#FAF9F7`.
  - Light Stone Surface (`#F5F3F0`): Coral `#C94630` & Primary Ink `#181818`.
  - Dark Stone Surface (`#1C1B1A`): Coral `#E85C43` & Warm White `#FAF9F7`.
  - Monochrome / Template: Single solid ink (`#000000` for macOS menu bar template, `#FFFFFF` for Android notification & themed icon).

## Commands

```sh
# Regenerate all Desktop, Web, and Mobile derived assets from design/
pnpm sync:assets

# Verify hashes and ensure no stray image files exist outside allowed asset directories
pnpm check:assets
```
