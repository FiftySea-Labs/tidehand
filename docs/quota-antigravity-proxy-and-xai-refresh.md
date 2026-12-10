# Antigravity Quota Proxy Parity, Official `usage` Subcommand, xAI Billing Auth & Quota Error Diagnostics

## Background

Production forensics on desktop `v0.1.10` (and verified present on `main` including PR #306) identified three compounding defects behind simultaneous quota refresh failures for **Google · Antigravity** and **xAI**, plus a diagnostic blind spot where users only saw the generic _"Quota refresh failed — try again"_ message with zero main-process error logs:

1. **Google · Antigravity quota probes bypassed system proxy resolution and timed out at 18s (`src/main/models/antigravity-quota.ts`)**:
   - Every other model CLI spawn in TideHand (`antigravity.ts`, `codex.ts`, `claude.ts`, `claude-profile.ts`, `opencode.ts`, `pi.ts`, `acp-plugins.ts`) calls `buildModelProxyEnv(...)` to resolve macOS/OS system proxies (`session.defaultSession.resolveProxy` / `scutil --proxy`) when Electron is launched from Finder/Dock without shell `HTTP_PROXY`/`HTTPS_PROXY` environment variables.
   - `antigravity-quota.ts` was the sole omission: it used a private `inheritedNetworkEnv()` helper reading only `process.env`. On machines using a local system proxy (e.g. `127.0.0.1:7897`), Finder-launched TideHand spawned the Antigravity CLI without proxy variables, causing every quota probe to hang until `ANTIGRAVITY_QUOTA_TIMEOUT_MS` (`18_000ms`) and fail silently as `MODEL_QUOTA_UNAVAILABLE`.
   - Additionally, `antigravity-quota.ts` always invoked `-p /usage --output-format json --print-timeout 15s` (~8.1s), whereas Antigravity CLI `>= 1.5.22` ships the dedicated official `antigravity usage --json` subcommand that outputs the identical JSON schema in ~4.4s without booting a conversation turn.

2. **xAI SuperGrok OAuth billing probe omitted required CLI auth headers, lacked 401 refresh retry, and missed Unified Billing payload fields (`src/main/models/quota-providers.ts`, `src/main/models/settings.ts`)**:
   - `readExternalConnectionQuota()` called `GET https://cli-chat-proxy.grok.com/v1/billing?format=credits` with only `Authorization: Bearer <token>` and `Accept: application/json`, omitting `x-xai-token-auth: xai-grok-cli` (and Grok CLI client identification headers). Without `x-xai-token-auth`, the proxy rejects requests with HTTP 401 (`x_xai_token_auth=none, upstream=Unauthenticated`).
   - `createExternalQuotaRuntime()` did not retry once with `forceRefresh: true` when an OAuth access token returned HTTP 401, nor did it surface `MODEL_AUTH_REQUIRED` or `MODEL_RATE_LIMITED` from HTTP status codes.
   - `parseXaiSuperGrokBilling()` only parsed `creditUsagePercent` (plus proto3 0% weekly omission) and returned `null` for xAI Unified Billing payloads (`onDemandUsed`/`onDemandCap`, `creditsUsed`/`creditsLimit`, or `isUnifiedBillingUser: true` with `prepaidBalance`).

3. **Silent error swallowing and generic UI fallback (`antigravity-quota.ts`, `quota-providers.ts`, `claude.ts`, `QuotaStrip.tsx`, `UsageOverviewModal.tsx`)**:
   - External quota readers returned `null` for all non-2xx HTTP statuses and timeouts, collapsing 401/403 auth expiry, 429 rate limits, and network/proxy timeouts into `MODEL_QUOTA_UNAVAILABLE` with zero runtime logs.
   - `antigravity-quota.ts` also mapped hard timeouts to `MODEL_QUOTA_UNAVAILABLE` without logging sanitized failure metadata.
   - Desktop `QuotaStrip.tsx` and Mobile `UsageOverviewModal.tsx` had no dedicated copy for quota timeouts (`MODEL_QUOTA_TIMEOUT`), collapsing timeouts into the generic retry copy.

## Requirements & Contracts

### 1. Antigravity Quota Reader (`src/main/models/antigravity-quota.ts`)

- **Strict anti-ban guardrail preserved**:
  - Continue invoking **only** the official Antigravity CLI binary (`usage --json` with legacy fallback to `-p /usage --output-format json --print-timeout 15s`); never call private Google HTTP endpoints (`cloudcode-pa.googleapis.com` / `daily-cloudcode-pa.googleapis.com`) or custom Google OAuth refresh APIs.
  - Keep strict multi-account credential isolation (`file-isolated` vs `system-default` Keychain symlink), `noop-bin` browser suppression, single-flight deduplication per `scopeKey`, immediate `Authentication required` abort, and child process termination on timeout/shutdown.
- **System proxy injection via `buildModelProxyEnv`**:
  - Replace `inheritedNetworkEnv()` with `await resolveProxyEnv({ targetUrl: ANTIGRAVITY_PROXY_TARGET_URL })` (`https://accounts.google.com/o/oauth2/v2/auth`), defaulting to `buildModelProxyEnv` from `./proxy-env` and accepting an optional `buildProxyEnv` override in `AntigravityQuotaReaderOptions` for deterministic unit tests.
- **Primary official `usage --json` subcommand with safe legacy fallback**:
  - Export `ANTIGRAVITY_USAGE_SUBCOMMAND_ARGS = ['usage', '--json'] as const` as the primary invocation and retain `ANTIGRAVITY_QUOTA_ARGS = ['-p', '/usage', '--output-format', 'json', '--print-timeout', '15s'] as const` as the legacy fallback.
  - When `usage --json` exits non-zero with an unrecognized-subcommand error (matching `/\b(?:unexpected argument|unknown (?:sub)?command)[:\s]+["']?usage\b/iu`, e.g. Antigravity CLI `1.5.18`), record a `stat()` fingerprint (`${binary}:${mtimeMs}:${size}`) in an in-memory fallback cache so in-place binary upgrades immediately invalidate the fallback, and retry immediately with `ANTIGRAVITY_QUOTA_ARGS`.
  - Never fall back on `MODEL_AUTH_REQUIRED`, `MODEL_RATE_LIMITED`, `MODEL_RUNTIME_MISSING`, or `MODEL_QUOTA_TIMEOUT`.
- **Timeout code, stdout/stderr error parity & unified redaction**:
  - Throw `HostError('MODEL_QUOTA_TIMEOUT')` when the subprocess exceeds `timeoutMs`.
  - On `close`, when JSON/text parsing yields `null`, inspect `${stderr}\n${stdout}` for `AUTH_REQUIRED_RE` (`MODEL_AUTH_REQUIRED`) and `RATE_LIMIT_RE` (`MODEL_RATE_LIMITED`) so JSON error envelopes printed to `stdout` are classified accurately.
  - Log sanitized warnings via `createLogger('models:antigravity-quota', { stream: 'runtime' })` using TideHand's unified `redactText(..., { maxLength: 160 })` (after stripping ANSI and URLs) so Bearer/JWT tokens, emails, home paths, and registered secrets are never written to logs.

### 2. xAI & External Quota Providers (`src/main/models/quota-providers.ts`, `src/main/models/settings.ts`, `src/main/models/claude.ts`)

- **xAI Grok CLI billing headers**:
  - Export `XAI_SUPERGROK_CLIENT_HEADERS` containing `x-xai-token-auth: xai-grok-cli`, `x-grok-client-identifier: grok-shell`, `x-grok-client-version: 1.0.106`, and `user-agent: xai-grok-cli`, sent alongside `authorization: Bearer <token>` and `accept: application/json` to `XAI_SUPERGROK_BILLING_URL` (`https://cli-chat-proxy.grok.com/v1/billing?format=credits`).
- **Unified Billing & proto3 zero-object parsing (`parseXaiSuperGrokBilling`)**:
  - Preserve existing `creditUsagePercent` and proto3 0% `USAGE_PERIOD_TYPE_WEEKLY` handling.
  - Treat explicit proto3 empty amount objects `{}` (zero-valued nested protobuf messages such as `prepaidBalance: {}` or `onDemandUsed: {}`) as `0` in `readNestedAmount()` so exhausted balances report `0%` / `blocked: true` and unused on-demand caps report `100%` remaining.
  - Support `billingPeriod` (`endTime` / `endAt`) alongside `currentPeriod` for `resetsAt`.
  - When `creditUsagePercent` is omitted, derive `usedPct` from `onDemandUsed` / `onDemandCap` (supporting `{ val }` objects or numeric values) or `creditsUsed` / `creditsLimit` (`usedCredits` / `totalCredits` / `monthlyCreditLimit`).
  - When `isUnifiedBillingUser === true` and no percentage window is present, fall back to prepaid balance availability (`prepaidBalance` / `prepaidBalanceCents`); only apply the active-period 0% fallback when neither `prepaidBalance` nor `prepaidBalanceCents` is present in the payload.
- **Typed HTTP error classification, body cancellation, timeout mapping, and OAuth 401 single retry**:
  - In `readExternalConnectionQuota()`:
    - On non-OK HTTP responses, extract a sanitized hint from `www-authenticate` via `redactText(..., { maxLength: 160 })`, cancel `res.body` to release pooled sockets, log `{ provider, httpStatus, authHint }`, and map `401`/`403` → `MODEL_AUTH_REQUIRED`, `429` → `MODEL_RATE_LIMITED`, other non-2xx → `MODEL_QUOTA_UNAVAILABLE`.
    - Classify `TimeoutError` / `AbortError` during both `fetch()` and `res.json()` body reads as `HostError('MODEL_QUOTA_TIMEOUT')`.
    - Log sanitized warnings via `createLogger('models:quota', { stream: 'runtime' })` on timeouts, invalid JSON, and unrecognized 200 JSON payloads (`provider`, `topLevelKeys`).
  - Extend `createExternalQuotaRuntime`'s `resolveCredentials` signature to accept `(connection: Connection, options?: { forceRefresh?: boolean }) => Promise<Credentials>` and wire `forceRefresh` through `credentialsFor(...)` in `src/main/models/settings.ts`.
  - When an `authMode === 'oauth'` external connection (excluding raw-token Copilot probes) fails with `MODEL_AUTH_REQUIRED`, retry once with `resolveCredentials(conn, { forceRefresh: true })`; if the token is unchanged or the retry still fails with `MODEL_AUTH_REQUIRED`, propagate `MODEL_AUTH_REQUIRED`.
  - Apply matching `www-authenticate` redacted logging, `res.body?.cancel()`, `res.json()` timeout/JSON `try/catch`, `401/403` → `MODEL_AUTH_REQUIRED`, `429` → `MODEL_RATE_LIMITED`, and timeout → `MODEL_QUOTA_TIMEOUT` in `src/main/models/claude.ts`.

### 3. Desktop, Mobile & Global Host Error Copy Parity (`QuotaStrip.tsx`, `UsageOverviewModal.tsx`, `@tidehand/i18n`)

- Add `desktop.usage.quotaRefreshTimedOut` (`Quota refresh timed out — check network or proxy` / `额度刷新超时，请检查网络或代理`), `mobile.bots.quotaRefreshTimedOut` (`Quota refresh timed out — check Mac network or proxy` / `额度刷新超时，请检查电脑网络或代理`), and `errors.host.MODEL_QUOTA_TIMEOUT` (for `ProviderDetail.tsx` and global `formatHostError` callers) to `@tidehand/i18n` (`en` and `zh-CN`).
- Map `MODEL_QUOTA_TIMEOUT` in both Desktop `src/renderer/features/usage/charts/QuotaStrip.tsx` and Mobile `apps/mobile/src/components/UsageOverviewModal.tsx`.

## Failure Handling & Impact

- **Zero credential leakage**: Origin pinning in `quota-providers.ts` and account isolation in `antigravity-quota.ts` remain strictly enforced; diagnostic logs strip credentials, tokens, cookies, and auth URLs.
- **Backward compatibility**: Older Antigravity CLI installs (`< 1.5.22`, e.g. `1.5.18`) seamlessly fall back to `-p /usage --output-format json --print-timeout 15s` on the first probe and cache the fallback for that binary path.
- **Existing tests**: Update existing timeout expectations in `antigravity-quota.test.ts` where `MODEL_QUOTA_TIMEOUT` is now returned, and add comprehensive unit tests covering proxy injection, `usage --json` primary & `1.5.18` fallback, xAI headers + Unified Billing parsing + 401 refresh retry, HTTP status classification, and Desktop/Mobile timeout error copy.

## Acceptance Criteria

1. `createAntigravityQuotaReader` invokes `buildModelProxyEnv` (injecting resolved `HTTPS_PROXY`/`HTTP_PROXY`/`NO_PROXY` into the CLI subprocess even when `process.env` has no proxy variables), runs `usage --json` first, and automatically falls back to `-p /usage --output-format json --print-timeout 15s` when an older CLI rejects `usage`.
2. `createAntigravityQuotaReader` throws `MODEL_QUOTA_TIMEOUT` on timeout (never falling back to `-p /usage` after a timeout) and continues preserving `MODEL_AUTH_REQUIRED`, `MODEL_RATE_LIMITED`, single-flight deduplication, and multi-account isolation.
3. `readExternalConnectionQuota` sends `x-xai-token-auth: xai-grok-cli`, `x-grok-client-identifier: grok-shell`, and `user-agent: xai-grok-cli` for `xai-api` OAuth billing probes, parses standard weekly, proto3 0%, on-demand, and Unified Billing payloads, and maps 401/403 → `MODEL_AUTH_REQUIRED`, 429 → `MODEL_RATE_LIMITED`, and timeout → `MODEL_QUOTA_TIMEOUT`.
4. `createExternalQuotaRuntime` retries once with `forceRefresh: true` when an OAuth external provider returns `MODEL_AUTH_REQUIRED`, then surfaces `MODEL_AUTH_REQUIRED` if still unauthorized.
5. Desktop `QuotaStrip.tsx` and Mobile `UsageOverviewModal.tsx` render localized timeout copy for `MODEL_QUOTA_TIMEOUT` in both `en` and `zh-CN`.
6. Real-binary verification against local TideHand `antigravity 1.5.24` (with proxy resolved from `scutil --proxy` and empty `process.env`) and `1.5.18` (fallback path) succeeds cleanly.
7. `pnpm check` and `pnpm test:mobile` pass cleanly with zero regressions.
