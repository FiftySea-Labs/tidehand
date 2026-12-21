# Inline Link Website Favicons

## Overview

Conversation inline web links across Desktop and Mobile render the target website's real favicon (`https://<origin>/favicon.ico`) by default instead of relying exclusively on TideHand's built-in hand-drawn brand icons. Built-in local brand marks and semantic icons remain as zero-jank fallbacks while loading, while an active streaming tail block is still mutating, when a site has no `/favicon.ico`, or when a link is ineligible for remote favicon requests.

## Scope & Icon Priority

| Link Type                                                                                                      | Visual Behavior                                                                                                                                                                |
| -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Public `https:` web links (including the 34 built-in brand domains and GitHub repository root / generic pages) | Prefer real website favicon (`https://<origin>/favicon.ico`); fall back to built-in local brand mark (`webBrand`) or neutral Globe icon while loading, streaming, or on error. |
| GitHub semantic subtypes (`pull`, `issue`, `discussion`, `commit`, `file`, `folder`, `release`)                | Keep dedicated semantic icons (PR, Issue, Commit, File type, etc.) because they convey richer domain meaning than a single site icon.                                          |
| Local / workspace file & folder paths (with optional `:line`), remote PDF chips                                | Keep 12-kind file / folder semantic icons; never request a favicon.                                                                                                            |
| `mailto:` and internal TideHand entity routes (`flows/`, `bots/`, `runs/`, `groups/`, `settings/`)             | Keep semantic mail / flow / entity icons; never request a favicon.                                                                                                             |
| Non-`https:` (`http:`), non-443 ports, credentials, non-ASCII unnormalized hosts, or private / reserved hosts  | Never request a favicon; render the local fallback icon directly.                                                                                                              |

## Shared Eligibility Contract (`@tidehand/composer-kit`)

`resolveLinkFaviconTarget(classified)` in `packages/composer-kit/src/link-favicon.ts` is the single source of truth shared by Desktop and Mobile (alongside `createLinkFaviconCache()` for bounded LRU tracking):

1. Requires `classified.action === 'external'`, `classified.kind === 'web'`, and no `fileVisualKind`.
2. Excludes non-repo GitHub semantic subtypes (`githubSubkind && githubSubkind !== 'repo'`).
3. Parses `classified.href`, requires `parsed.protocol === 'https:'`, rejects embedded credentials (`username` / `password`), and restricts requests to the default HTTPS port (`''` or `'443'`).
4. Applies fail-closed strict ASCII LDH hostname validation so runtimes without UTS#46 IDNA normalization (such as Expo's `whatwg-url-without-unicode`) cannot bypass checks via full-width dots (`。` / `．`) or full-width digits/letters:
   - Rejects any non-ASCII or non-`[a-z0-9.-]` characters, double trailing dots, leading/trailing hyphens, empty labels, and hostnames > 253 chars.
   - Canonicalizes a single trailing dot (`example.com.` -> `example.com`) before constructing `origin`.
   - Rejects single-label hostnames, `localhost`, and private/reserved TLD suffixes (`localhost`, `local`, `internal`, `lan`, `localdomain`, `corp`, `home`, `intranet`, `private`, `arpa`, `onion`, `test`, `invalid`, `example`).
   - Rejects leading-zero IPv4 octets, IPv4 loopback (`127.0.0.0/8`), RFC1918 (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), link-local (`169.254.0.0/16`), CGNAT (`100.64.0.0/10`), unspecified (`0.0.0.0/8`), IETF/TEST-NET/6to4 (`192.0.0.0/24`, `192.0.2.0/24`, `192.88.99.0/24`, `198.18.0.0/15`, `198.51.100.0/24`, `203.0.113.0/24`), and multicast/reserved (`224.0.0.0/4`).
   - Rejects IPv6 literals and requires a valid public-looking TLD (`>= 2` ASCII letters or `xn--...` Punycode), preventing partial-token single-character TLD requests.
5. Returns `{ origin: "https://<canonicalHost>", url: "https://<canonicalHost>/favicon.ico" }`.

## Platform Rendering & Failure Handling

### Desktop (`src/renderer/shared/execution/`)

- **DOM Structure**: Eligible links wrap the fallback SVG and favicon `<img>` in a fixed `13×13px` `<span class="md-link-icon-wrap" data-favicon-origin="..." aria-hidden="true">`:
  - Fallback `<svg class="md-link-icon md-link-icon-fallback">` always renders visible initially (static HTML never pre-writes `is-favicon-loaded`, preventing blank icon holes when `loading="lazy"` meets offline/evicted caches).
  - Overlay `<img class="md-link-favicon" src="..." alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" />` sits on top (`position: absolute; inset: 0; object-fit: contain; border-radius: 2.5px; opacity: 0`).
- **CSP-Safe Runtime Listeners (`link-favicon-runtime.ts`)**: Because Desktop CSP enforces `script-src 'self'`, no inline `onload`/`onerror` HTML attributes are used. A singleton capture-phase listener on `document` handles `load` and `error` events on `img.md-link-favicon`:
  - `load` with `naturalWidth > 0 && naturalHeight > 0`: adds `.is-favicon-loaded` to `.md-link-icon-wrap` (hiding the fallback SVG so transparent favicons never ghost over the fallback) and records `origin` in the bounded LRU cache.
  - `error` (or `0×0` dimensions): records `origin` in the bounded negative cache, removes the `<img>`, and triggers **targeted eviction** of only cached prose/cell HTML entries referencing that `data-favicon-origin` (keeping unrelated cached paragraphs and KaTeX blocks intact).
- **Streaming Stability**: Active streaming tail blocks (`isActiveTail && revealing`, including tail tables) pass `enableLinkFavicons: false` so half-typed bare URLs (e.g. `https://github.co`) never trigger junk requests or churn in-flight `<img>` nodes across `innerHTML` updates. `md-link-icon-wrap` is also listed in `SKIP_CLASS_RE` in `markdown-blocks.ts` so `th-stream-chunk` word-fade annotation never splits icon containers.
- **Dark Mode Readability**: Under `[data-theme="dark"]`, `.md-link-favicon` applies a dual-layer subtle light outline (`drop-shadow` using `color-mix(in srgb, var(--text) ...)`) with increased weight under `[data-contrast="high"]` so dark monochrome transparent favicons (e.g. GitHub, Notion, Vercel, X) remain legible without boxing colorful icons.
- **Standalone Exports & Rich-Text Copy**: `createMarkdownParser(allowRemoteImages, options)` defaults `enableLinkFavicons` to `false`. Standalone offline HTML exports (`img-src data:`), clipboard rich-text copies (`projectExportActions.ts`), and Share-as-long-image SVG exports remain strictly self-contained with zero remote `<img>` injection.

### Mobile (`apps/mobile/src/components/InlineLinkFavicon.tsx`)

- Uses `expo-image` (`contentFit="contain"`, `cachePolicy="memory-disk"`, `key={faviconUrl}`, `recyclingKey={faviconUrl}`) inside the fixed `13×13` icon slot in `RichMessageContent.tsx`.
- Tracks per-mount loading state via a single `{ url, status }` state machine guarded by `activeUrlRef` so recycled list items and URL changes (`A -> B -> A`) never display stale bitmaps, never let late `A` errors poison `B`, and never hide the fallback before the mounted instance confirms `onLoad` (`opacity: 0` while loading).
- Defers favicon requests on active streaming tail blocks (`deferFavicons={showDot}`) so half-typed URLs stay on local fallback icons until settled.
- In dark mode, wraps loaded favicons in a subtle light neutral pill (`theme.colors.faviconDarkBacking`, achieving `>= 15:1` contrast for `#000000` monochrome favicons across all 5 dark presets and high contrast).

## Privacy & Phase 1 Security Boundaries

- Enabled by default for public `https:` web links with `referrerpolicy="no-referrer"` and strict local/private-network host blocking, without depending on the off-by-default `remoteChatContentEnabled` toggle.
- **Known Phase 1 direct-fetch limitations**: Because Phase 1 issues direct client `<img>` / `expo-image` requests to `${origin}/favicon.ico`, an adversarial public `https:` host could respond with an HTTP `302` redirect or `Set-Cookie` header (Desktop CSP blocks `http:` downgrades, while Mobile native image stacks follow redirects and use platform cookie handling). If Phase 2 introduces a host-side favicon resolver/cache (for `<link rel="icon">` discovery), it should resolve DNS and validate every redirect hop against private IPs while stripping cookies.

## Acceptance Criteria

1. Public `https:` prose and bare-URL web links on Desktop and Mobile render the website's `/favicon.ico` when available, with zero text reflow, no blank holes, and no ghosting behind transparent icons.
2. Sites whose `/favicon.ico` fails (404 / network error / `0×0` image) fall back cleanly to the built-in local brand SVG or Globe icon and are negatively cached with targeted cache eviction.
3. GitHub PR, Issue, Discussion, Commit, File, Folder, and Release links, plus local file/folder paths, PDFs, `mailto:`, and internal TideHand routes continue using their dedicated semantic icons without issuing favicon requests.
4. `http:` URLs, non-443 ports, credentialed URLs, non-ASCII/full-width hostnames (including under `whatwg-url-without-unicode`), `localhost`, reserved/intranet TLDs, single-letter TLDs, and private IPv4/IPv6 addresses never emit favicon `<img>` tags or network requests.
5. Active streaming tail blocks defer remote favicon fetches until settled; standalone HTML exports and clipboard rich-text copies never inject remote favicon `<img>` elements.
6. Desktop renders strictly CSP-clean HTML (zero inline `onload`/`onerror` handlers), and dark-mode monochrome favicons maintain clear contrast on both Desktop and Mobile.
