# TideHand Landing Page (`apps/site`)

Official marketing landing page for **TideHand** (`https://tidehand.app`, English `/` and Simplified Chinese `/zh/`), built with **Astro 5** and **SolidJS Islands** and deployed statically on **Cloudflare Pages**.

## Architecture

- **Desktop Full Tier (`≥ 1024px`, fine pointer)**: Interactive SolidJS playgrounds (Hero 3-mode stage, Launchpad & Smart Routing failover simulator, scrollable long-reply reader, 4-cell interactive Bento, LAN/E2EE & Family Sharing topology switcher, telemetry contract inspector, and live full-page theme + icon playground) hydrated selectively via `client:media="(min-width: 1024px)"`.
- **Mobile Lite Tier (`< 768px`)**: Automatically strips heavy ambient backdrops, blur layers, pointer spotlights, and desktop interactive island JavaScript for fast small-screen loading and touch-first layouts.
- **Brand Single Source of Truth**: `scripts/sync-brand.mjs` copies authoritative Clasp Tide vectors and social preview assets directly from `../../design/`.

## Commands

```sh
pnpm --dir apps/site install --ignore-workspace
pnpm --dir apps/site dev
pnpm --dir apps/site typecheck
pnpm --dir apps/site build
```

## Cloudflare Workers Static Assets Deployment

`wrangler.jsonc` deploys the static `dist/` directory as a Cloudflare Worker (`tidehand-site`) bound to `tidehand.app` and `www.tidehand.app`:

```sh
pnpm --dir apps/site run build
wrangler deploy --config apps/site/wrangler.jsonc
```
