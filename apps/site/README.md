# TideHand Landing Page (`apps/site`)

Official marketing landing page for **TideHand** (`https://tidehand.app`, English `/` and Simplified Chinese `/zh/`), built with **Astro 5** and **SolidJS Islands** and deployed on **Cloudflare Workers Static Assets**.

## Architecture

- **Desktop Full Tier (`≥ 1024px`, fine pointer)**: Interactive SolidJS playgrounds (Hero 3-mode stage, Launchpad & Smart Routing failover simulator, scrollable long-reply reader, 4-cell interactive Bento, LAN/E2EE & Family Sharing topology switcher, telemetry contract inspector, and live full-page theme + icon playground) hydrated selectively via `client:media="(min-width: 1024px)"`.
- **Mobile Lite Tier (`< 768px`)**: Automatically strips heavy ambient backdrops, blur layers, pointer spotlights, and desktop interactive island JavaScript for fast small-screen loading and touch-first layouts.
- **Brand Single Source of Truth**: `scripts/sync-brand.mjs` copies authoritative Clasp Tide vectors and social preview assets directly from `../../design/`.
- **Always-Latest Edge Download Redirector (`worker/`)**: `wrangler.jsonc` runs `worker/index.ts` exclusively for `/download/*` and `/api/release` (`run_worker_first`) while serving all static pages directly from Cloudflare's asset layer:
  - `/download/mac-arm64` (alias `/download/mac`) → `302` to the latest stable Apple Silicon `.dmg`
  - `/download/mac-x64` (alias `/download/mac-intel`) → `302` to the latest stable Intel `.dmg`
  - `/download/win-x64` (aliases `/download/win`, `/download/windows`) → `302` to the latest stable Windows x64 `.exe`
  - `/download/sha256` → `302` to the latest stable `SHA256SUMS.txt`
  - `/download/ios` (alias `/download/testflight`) → `302` to the public Apple TestFlight invite
  - `/download/android` → `302` to the latest signed Android `.apk` (or GitHub Releases fallback)
  - `/api/release` → edge-cached JSON metadata for hydrating the live version badge without browser-side GitHub API rate limits
  - Resolution prefers `releases/latest/download/latest-mac.yml` (macOS) and `releases/latest/download/latest.yml` (Windows) with zero GitHub REST API rate limit, falls back to `releases.atom` and the GitHub Releases API (`per_page=100`), and finally falls back to `releases/latest` so downloads never 404. Android `/download/android` queries `mobile-v*` tags directly via Git Smart HTTP v2 `ls-refs` (`ref-prefix refs/tags/mobile-v`, zero REST API rate limit and immune to desktop/relay release volume pushing mobile tags out of `releases.atom`), resolves the newest SemVer tag's `.apk` via `releases/expanded_assets/<tag>` (preferring `production-apk` / production direct-install APKs over staging `preview` APKs both within a release and across recent tags), falls back to `releases.atom`, GitHub `git/matching-refs/tags/mobile-v` + `releases/tags/<tag>`, and `releases?per_page=100`, and finally falls back to `releases`. Edge cache TTL (5 min / 60 s fallback) is decoupled from client `Cache-Control` (`no-store` for `/download/*`, `no-cache` for `/api/release`) so browsers never cache stale redirect targets across releases.

## Commands

```sh
pnpm --dir apps/site install --ignore-workspace
pnpm --dir apps/site dev
pnpm --dir apps/site typecheck
pnpm --dir apps/site build
```

## Cloudflare Workers Static Assets Deployment

`wrangler.jsonc` deploys the static `dist/` directory and edge download redirector as a Cloudflare Worker (`tidehand-site`) bound to `tidehand.app` and `www.tidehand.app`:

```sh
pnpm --dir apps/site run build
wrangler deploy --config apps/site/wrangler.jsonc
```
