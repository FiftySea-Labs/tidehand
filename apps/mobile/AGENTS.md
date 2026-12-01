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
