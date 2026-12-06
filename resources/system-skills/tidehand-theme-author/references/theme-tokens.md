# TideHand Semantic Theme Tokens & Appearance Guide

## Built-in Presets & Accents

- **Appearance modes**: `auto` (default, follows OS), `light`, `dark`.
- **Neutral theme presets**: `stone` (default TideHand Stone), `paper`, `slate`, `sage`, `high_contrast`.
- **Curated accents**: `coral` (default), `cobalt`, `forest`, `amber`, `violet`, `graphite`.
- **App icon variants** (Clasp Tide): Classic Charcoal default plus Porcelain Light, Abyssal Tide, Coral Signal, Brushed Copper, Frosted Glass, and Minimal Line.
- **Typography & layout**: `fontSize` presets (`13`, `14`, `15`, `16`), `density` (`compact`, `standard`, `spacious`), `contrast` boost, and `motion` (`default`, `reduced`).

## Design Rules for Custom Themes

- Keep ~90% of the canvas calm neutral surfaces (`--shell`, `--surface`, `--surface-l2`, `--surface-l3`, `--line`, `--text`, `--muted`) and reserve the accent strictly for primary triggers, active status dots, focus rings, and navigation highlights.
- Never override protected semantic status tokens (`--status-success`, `--status-warning`, `--status-danger`, `--status-info`) with low-contrast or decorative colors; TideHand's theme validator enforces WCAG 2.1 contrast thresholds and strips protected status overrides.
- Avoid gradients, neon fills, and heavy drop shadows; maintain clean 4px spacing multiples and crisp 1px hairlines.
