# TideHand Mobile Guidelines (`apps/mobile`)

## Native Fingerprint & Cold-Update Discipline

- Keep native plugins strictly bounded to the minimal approved set (including `expo-updates` for signed OTA delivery).
- Maintain `apps/mobile/fingerprint.config.cjs` (`preset: 'strict'`) and keep all local native module sources (such as `modules/tidehand-glass`) explicitly listed in `extraSources` so any native change bumps `runtimeVersion` automatically.
- Never embed official OTA signing private keys in the repository or worker runtime; binaries verify manifests strictly against the bundled public RSA certificate (`codeSigningCertificate`) and never relax signature verification for custom update sources.
- Do NOT add heavy native modules (WebRTC, Skia, home-screen widgets, custom C++ crypto) without an explicit design update and EAS fingerprint bump.
- Keep `app.config.ts` URL scheme (`tidehand://`), iOS `NSAllowsLocalNetworking`, `NSBonjourServices: ["_tidehand._tcp"]`, and permission usage descriptions stable across JS/TS updates.
- Request every OS permission **Just-in-Time (JIT)** right before the user invokes the feature (never on cold launch).

## Security & Pairing URI Handling

- Never pass `pairSecret`, `joinCode`, or `relayToken` through Expo Router URL parameters, Redux/Zustand persisted storage, or console logs.
- All incoming `tidehand://pair` deep links must be intercepted in `app/+native-intent.ts`, parsed into the ephemeral in-memory `pairIntentStore`, and redirected to `/pair`.

## Visual & Token Discipline

- Mirror TideHand Desktop semantic tokens (`stone`, `paper`, `slate`, `sage`, `high-contrast`, 6 accents, 4 font sizes, Geist font weights, 4px spacing grid).
- Never hardcode raw color hex values inside feature screens; consume `useMobileTheme()` exclusively.
- Default language is English (`TideHand`); Simplified Chinese displays `搭把手`.
- Keep Phone and iPad Assistant (`bots.tsx`, `TabletBotsMasterPane.tsx`) and Flow (`flows.tsx`, `TabletFlowsMasterPane.tsx`) lists aligned with the Desktop sidebar grammar: render pinned entities in a frameless, responsive `48px` Pinned Companion Dock directly on `theme.colors.background` (`4` columns on Phone, `3` columns on iPad; no white rounded card wrapper) with top-right unread count overlays, tap-to-open, and long-press action sheets; render a horizontal Group Filter Pill strip (`All` + user groups with `decide`/`fix`/unread semantic dots) above the list whenever groups exist, switching into a focused single-group view when a group pill is active; enforce strictly uniform row heights (`minHeight: 72` with `42px`/`40px` avatars on Phone; `minHeight: 62` with `40px` avatars, elevated selected cards, and a `3px` left accent bar on iPad) with two-row co-aligned typography (Line 1: title + right-aligned timestamp or Wait Chip with zero vertical drift; Line 2: subtitle + right-aligned unread count pill, omitting redundant trailing `>` chevrons on BOT/Group rows), optically centered single-line titles, and collapsed-group unread pills.
- Maintain strict mobile chat floating chrome stacking across BOT and Group chats via `MOBILE_CHAT_CHROME_Z` (`topScrim: 8 < floatingHeader: 12 < composerDock: 14 < scrollToBottom: 15 < navPill: 18`) so `MobileChatTopScrim` always sits behind the Liquid Glass header controls, the right-aligned `40×40` Liquid Glass `MobileScrollToBottomButton` (with a `6px` accent cutout dot for unread tail arrivals or live streaming while scrolled away, hysteresis show/hide thresholds `>200px` / `<=72px`, sibling `KeyboardStickyView` + TTS bar avoidance, and bounded post-jump landing verification) sits cleanly above the composer dock without clipping touches on Android, and composer overlays never clip behind the top bar.
- Keep mobile chat message actions aligned with Desktop at the bottom of each settled message instead of wrapping rows in `<Pressable onLongPress>` action-sheet triggers: render a borderless `MessageActionBar` with `15px` muted Reicon glyphs and `>=34px` touch targets (optically edge-aligned to message prose/bubbles), fold secondary/destructive 1:1 BOT actions (`Inspect run`, `Fork`, `Side question`, `Rewind`, `Delete`) into `BotMessageActionSheet`, expose a two-choice `Share` sheet (`Share text` via `Share.share` or `Share as long image` via multi-message selection + offscreen `<WebView>` 2× PNG + `expo-sharing`), and enable native `selectable` on settled message text (keeping `selectable={false}` during live streaming and while long user messages are collapsed).
