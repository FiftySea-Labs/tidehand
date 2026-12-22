# Landing Page Hero Scenario Entries & Dedicated Scenario Usage Pages

## Overview

This feature introduces user-scenario entry points directly inside the TideHand landing page Hero section (`apps/site`) and adds dedicated bilingual scenario usage pages (`/use-cases/<slug>/` and `/zh/use-cases/<slug>/`, plus overview hubs at `/use-cases/` and `/zh/use-cases/`). Instead of introducing TideHand solely through architectural layers, first-time visitors can immediately select the workflow that matches their daily life or role and explore concrete pain-point resolutions, interactive Desktop micro-theaters, copyable real prompts, and a 3-minute quick-start recipe before downloading.

## Scope & Scenarios

Six built-in-aligned scenarios cover TideHand's core target audiences while staying 100% grounded in shipped capabilities:

| Slug                   | English Label        | Chinese Label        | Grounded Product Capabilities                                                                                                                                                                                                               |
| :--------------------- | :------------------- | :------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `software-engineering` | Software Engineering | 研发与代码协作       | `software-engineering-v1`, Dynamic Subagents, Worktree diffs, Split Browser & PTY Terminal, `workspace_auto` sandbox + Git Savepoints, Outbound MCP, Quota Reserve Floors & Step-Relay                                                      |
| `research-investing`   | Research & Investing | 投研与学术深研       | `investing-v1` / `academic-research-v1`, Folder-Backed Projects, `immutableDirs`, PDF.js `[p.N]` bidirectional citations & Vision OCR, `*.notes.md`, Frontmatter smart tables, Mobile/iPad E2EE light editing                               |
| `automation-briefings` | Automated Briefings  | 自动情报与工作流     | Visual DAG Flows, AI Flow Builder drawer, zero-token `checkScript` & `conditionExpr`, Unified Inbox approvals, Top Status Island, iOS Live Activities / Android Live Updates, Workspace Library & IM push                                   |
| `family-wechat`        | Family & WeChat      | 家庭共享与微信随行   | Household Sharing (4-layer default-deny Host ACL, isolated per-member histories, stripped memory receipts, member budgets), Personal WeChat QR full-duplex, mDNS LAN direct & E2EE relay, Offline Demo Mode                                 |
| `content-knowledge`    | Content & Knowledge  | 内容创作与知识库     | `content-studio-v1` / `personal-ops-v1`, Live Preview Markdown with `[[wiki-link]]`, dual-track long-audio `[mm:ss]` transcription, FTS5 pinyin search, inline AI Diff rewrite, local/cloud Read Aloud TTS, 2x long-image & HTML/PDF export |
| `hardware-lab`         | Hardware & 3D Lab    | 硬件创客与 3D 实验室 | `maker-hardware-v1`, offline 3D Mesh (STL/OBJ) & KiCad/Gerber Viewers, CAD/EDA FTS5 metadata extractor, `immutableDirs` datasheet companion notes, Trusted LAN allowlist for 3D printers/bench tools, Vault, Mobile Live Activities         |

## Interaction & Visual Design

### 1. Hero Scenario Entry Strip (`HeroScenarioStrip.astro`)

- Positioned cleanly below `.hero-trust` and above `HeroStage` so primary headline, subtitle, Download CTA, and GitHub CTA remain unobstructed above the fold.
- Uses semantic `<a>` pill links styled with TideHand's calm Stone glass tokens (`--glass-surface`, `--line-strong`, `--action`) — zero nested boxes and 0 KB client JS.
- Desktop (`>= 1024px`, fine pointer): pointer-reactive hover sheen, icon micro-lift, trailing arrow nudge, and staggered hero entrance choreography.
- Mobile Lite (`< 768px`): 2-column grid of >= 44px touch-target pills with zero backdrop blur or heavy visual FX.

### 2. Shared Navigation & Dynamic SEO (`SiteHeader.astro`, `SiteFooter.astro`, `BaseLayout.astro`)

- Extracts sticky header and footer from `LandingPage.astro` so homepage, hub pages, scenario pages, and 404 share one source of truth.
- Adds `Use Cases` / `使用场景` to primary navigation (`site-nav`) and footer links.
- Automatically prefixes homepage hash anchors (`/#features`, `/zh/#projects`, etc.) on subpages while keeping `#download` targeting the current page's download section.
- Preserves the active route slug across language switches (`/use-cases/<slug>/` <-> `/zh/use-cases/<slug>/`).
- Extends `BaseLayout.astro` with `canonicalPath`, `alternateEnPath`, `alternateZhPath`, and optional `extraJsonLd` (`BreadcrumbList`) so every static route emits exact canonical, `hreflang`, and Open Graph URLs.

### 3. Dedicated Scenario Usage Pages (`ScenarioPage.astro` & `ScenarioPreviewStage.tsx`)

Each scenario page follows a 6-part user-centric narrative:

1. **Top Scenario Cross-Switcher**: Breadcrumb (`Home / Use Cases`) + horizontal pill bar for 1-click switching across all 6 scenarios.
2. **Scenario Hero**: Outcome-focused headline, pain-point subtitle, primary download + quick-start CTAs, 3 concrete outcome metrics (`tabular-nums`), and scenario-calibrated atmospheric ambient lighting on Desktop.
3. **Interactive Scenario Micro-Theater (`ScenarioPreviewStage.tsx`)**:
   - **Desktop (`>= 1024px`, `client:media="(min-width: 1024px)"`)**: 3-step interactive product preview tailored per scenario (custom visual chrome for Software Subagents/Browser, Research PDF/Notes, Live animated SVG Flow DAG + Status Island/Dynamic Island, Family 4-layer ACL topology switcher, Content Live Preview/Audio/Diff/Share, and Hardware interactive 3D STL wireframe + KiCad + LAN printer telemetry) with scroll-linked subtle perspective flattening, progress indicator, and interactive controls.
   - **Mobile Lite (`< 1024px`)**: Zero-framework `data-lite-tabs` static 3-step switcher paired with existing bilingual product captures (`/captures/*-{lang}.png`).
4. **Before vs. With TideHand**: 3 scannable hairline-separated pain-point comparison rows (zero competitor bashing).
5. **A Day in Your Workflow**: 3–4 chronological moments featuring one-click copyable real prompts, explanation of behind-the-scenes TideHand orchestration, concrete local deliverables, and explicit security guardrails.
6. **3-Minute Quick-Start Recipe + Cross-Scenario Links + Direct `DownloadMatrix`**: Concrete Scenario Pack / Smart Routing / Permission / Device setup followed by other scenario links and the full `DownloadMatrix` conversion block.

## Failure Handling & Constraints

- **Cloudflare Workers routing**: `wrangler.jsonc` `run_worker_first` only intercepts `/download*` and `/api/release*`; all 14 new static routes (`/use-cases/`, `/zh/use-cases/`, and 12 scenario pages) serve directly from static assets with `auto-trailing-slash`.
- **Unknown slugs**: Handled by Cloudflare `404-page` (`404.astro`), updated with quick recovery links to home and `/use-cases/`.
- **Clipboard fallback**: Copy-prompt buttons degrade gracefully without unhandled exceptions when `navigator.clipboard` is unavailable.
- **Reduced motion & theming**: All animations collapse under `prefers-reduced-motion: reduce`; all colors consume `tokens.css` variables across Light/Dark, 5 neutral presets, and 6 accents.
- **Terminology & i18n**: Strictly passes `pnpm check:terminology` and isolates `*-en.png` / `*-zh.png` assets per locale.

## Acceptance Criteria

1. `pnpm --dir apps/site typecheck` and `pnpm --dir apps/site build` pass cleanly and emit static HTML for `/`, `/zh/`, `/use-cases/`, `/zh/use-cases/`, and all 12 EN/ZH scenario routes.
2. Root `pnpm check:terminology` and `pnpm lint` pass with zero errors.
3. Every scenario page emits accurate `<title>`, `<meta name="description">`, `<link rel="canonical">`, `hreflang` alternates, `og:url`, and `BreadcrumbList` JSON-LD.
4. Language switch preserves the exact scenario slug in both directions; subpage header anchors route back to homepage sections cleanly; `#download` scrolls to the on-page `DownloadMatrix`.
5. Desktop (`1440px`, `1280px`) and Mobile (`375px`) render with zero horizontal overflow, clean Light/Dark contrast, >= 44px mobile tap targets, and zero `ScenarioPreviewStage` JS hydration below `1024px`.
