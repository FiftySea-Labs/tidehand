# Unattended Browser Auth Fallback Suppression, Inbox Guardrail Attribution & Sidebar Badge Selection Hardening

## Background

Production forensics on a scheduled desktop BOT run (`f87a277b-2a25-4a86-8ccb-8c4a5a9704b2`, BOT `阿斗爱古文`) and a concurrent desktop sidebar screenshot exposed two distinct user-facing defects:

1. **Succeeded scheduled BOT turns falsely reported as "Failed turn" / "Failed" after bypassing a single-site login wall (`run-guardrails.ts`, `browser-runner.ts`, `bots/run-lifecycle.ts`, `flows.ts`, `entity-attention.ts`, `InboxTriageCard.tsx`, `InboxItemBody.tsx`, `MobileInboxTriageCard.tsx`)**:
   - While verifying classical text sources across multiple websites, the model opened `https://so.gushiwen.cn/search.aspx?value=...`, which 302-redirected to `https://www.guwendao.net/user/login.aspx?...`.
   - `browser-runner.ts` detected `signals.loginWall === true` and staged `browserAuthRequired` (`www.guwendao.net`, `Default`) in `run_guardrail_stage`.
   - The model immediately skipped that login-walled candidate site, read full verified texts from alternate non-login sites (`www.shidianguji.com` and `zh.wikisource.org`), and completed the run cleanly with `status: 'succeeded'`, zero errors, and a complete 5,463-character response containing zero mention of `guwendao.net` or any sign-in blocker.
   - Because `clearRunBrowserAuthForOrigin()` only clears staged `browserAuthRequired` on a subsequent **same-origin** non-login navigation, settlement unconditionally persisted `run.result.browserAuthRequired`.
   - Downstream surfaces compounded the confusion across three layers:
     - **Inbox card kind label**: `inbox-sources.ts` and `inbox-group-and-flow-failures.ts` emit `kind: 'failed_bot_turn'` for guardrail notices on succeeded BOT runs, causing Desktop (`InboxTriageCard.tsx`) and Mobile (`MobileInboxTriageCard.tsx`) to display **"Failed turn" / "对话失败"**.
     - **Sidebar Wait Chip**: `classifyInboxItemChip()` in `packages/remote-protocol/src/entity-attention.ts` mapped `browserAuthRequired` -> `'browser_auth'` and `unattendedBlocked` -> `'unattended_blocked'` only for `failed_flow_run`, omitting those checks for `failed_bot_turn` and always returning `'failed'` (**"Failed" / "失败"**).
     - **Missing recovery action**: `InboxItemBody.tsx` gated the **"Open browser" / "打开浏览器"** action behind `isFlowFailure()`, leaving BOT `browserAuthRequired` cards with only a **"Dismiss" / "忽略"** button.

2. **Top-left sidebar Inbox count badge sliced by a light rectangle with dark text (`shell-and-sidebar.css`, `base.css`)**:
   - Pixel inspection of the rendered badge (`#faede9` background with `#181818` digit `1` between two `--action` red arcs) confirmed it is global text selection highlighting (`::selection { background: var(--accent-wash); color: var(--text); }` in `src/renderer/ui/base.css`).
   - Unlike the adjacent Search and New `<button>` controls (natively non-selectable in Chromium), `#workspace-inbox` is an `<a class="icon-button outlined sidebar-inbox-btn">` whose only text node is `<span class="sidebar-inbox-badge">1</span>`.
   - `.sidebar-inbox-badge` set `pointer-events: none` without `user-select: none`, and neither `.icon-button` nor `.sidebar` set `user-select: none`. Any micro-drag click, double-click on the anchor, or `⌘A` selected `"1"` inside the badge, painting the selection rectangle over the center of the pill while leaving `padding: 0 4px` red on both sides.

## Reference Architecture Assessment

- **Same-origin SSO clearing vs. cross-origin fallback recovery**: Same-origin non-login navigation (`clearRunBrowserAuthForOrigin`) remains immediate and unconditional because the target domain itself resolved past login. Cross-origin non-login navigation must **not** clear `browserAuthRequired` unconditionally during the run, because multi-site monitoring Flows/BOTs may legitimately hit an expired login on Site A, proceed to read public Site B, and still report Site A's login expiry in their final output. Suppressing `browserAuthRequired` at settlement only when **all** recovery criteria hold (succeeded status, non-silent output, no explicit unattended `browser_handoff` attempt, subsequent non-login page read after the login wall, and final text mentions neither the blocked domain nor auth/login blockers) eliminates false positives without ever masking genuine auth-wall failures.
- **Backward-compatible Inbox protocol**: Keeping `UnifiedInboxItem.kind` (`failed_bot_turn` / `failed_flow_run`) and item IDs (`failed_bot_turn:<sessionId>`) unchanged preserves existing triage ledgers, remote protocol schemas, and legacy host/client compatibility while deriving accurate display kind labels (`Browser sign-in` / `Action blocked`) and entity attention chips (`browser_auth` / `unattended_blocked`) from `item.payload`.
- **Desktop navigation chrome ergonomics**: Native macOS sidebars and icon buttons treat chrome labels and notification badges as non-selectable UI controls (`user-select: none; -webkit-user-drag: none`), reserving text selection for content canvases (transcripts, run results, diagnostics, inputs).

## Requirements & Contracts

### 1. Unattended Browser Auth Fallback Suppression (`src/main/policy/run-guardrails.ts`, `src/main/browser/driver/page-tools.ts`, `src/main/domains/tools/browser-runner.ts`, `src/main/domains/bots/run-lifecycle.ts`, `src/main/domains/flows.ts`, `src/main/domains/object-calls.ts`)

- **Stage tracking (`src/main/policy/run-guardrails.ts`)**:
  - Extend `RunGuardrailStageRow` with two transient stage-only fields (never persisted to `run.result`):
    - `browserAuthAlternateNavAfter?: boolean` — reset to `false` whenever `recordRunBrowserAuthRequired()` records a login wall or handoff refusal; set to `true` when `recordRunBrowserNonLoginProgress(store, runId, currentUrl)` observes a subsequent non-login `http:` / `https:` navigation or read on a different origin (while same-origin non-login continues to clear `browserAuthRequired` immediately).
    - `browserAuthExplicitHandoff?: boolean` — set to `true` when `recordRunBrowserAuthRequired()` is invoked with `{ explicitHandoff: true }` (when an unattended run explicitly attempts `browser_handoff` or propagates `browserAuthRequired` from a child run in `object-calls.ts`).
  - Keep `clearRunBrowserAuthForOrigin()` exported and behaviorally identical for existing callers/tests.
  - Export `recordRunBrowserNonLoginProgress(store, runId, currentUrl)`:
    - If `existing?.browserAuthRequired` is absent, no-op.
    - If `currentOrigin && recordedOrigin && currentOrigin === recordedOrigin`, delegate to `clearRunBrowserAuthForOrigin()` (clears `browserAuthRequired` immediately).
    - Otherwise, if `currentOrigin` is a valid `http:`/`https:` origin, set `browserAuthAlternateNavAfter: true` on the staged row.
  - Export `consumeRunGuardrailNotices()` returning the existing notices plus optional transient settlement hints (`browserAuthAlternateNavAfter`, `browserAuthExplicitHandoff`).
  - Export pure helper `shouldSuppressRecoveredBrowserAuth(params)`:

    ```ts
    export function shouldSuppressRecoveredBrowserAuth(params: {
      status: Run['status'];
      text?: string;
      hasNoUpdateSignal: boolean;
      browserAuth?: RunBrowserAuthRequiredRecord;
      alternateNavAfter?: boolean;
      explicitHandoff?: boolean;
    }): boolean
    ```

    Returns `true` **if and only if** all of the following hold:
    1. `params.browserAuth` is present.
    2. `params.status === 'succeeded'`.
    3. `params.hasNoUpdateSignal === false` (quiet `noUpdate` runs still surface login walls).
    4. `params.explicitHandoff !== true`.
    5. `params.alternateNavAfter === true`.
    6. `params.text` has non-empty trimmed content, is **not** a bare `[[no-update]]` marker, does **not** reference the blocked domain (exact `domain`, `www.`-stripped host, or registrable eTLD+1 domain across sibling subdomains such as `sso.company.com` ↔ `app.company.com` and two-part public suffixes like `.com.cn`/`.co.uk`, matching cleanly even before sentence-ending punctuation like `.`), AND does **not** contain sign-in / login / auth-blocker phrases (EN or ZH, including `sign in`, `sign-in`, `signed out`, `not logged in`, `not signed in`, `log in`, `logged out`, `unauthenticated`, `unauthorized`, `access denied`, `auth/credentials/token/session expired|required|invalid`, `captcha`, `re-auth`, `需要登录`/`要求登录`/`需登录`/`请登录`/`扫码登录`/`登录后`/`登录页`/`登录墙`/`登录失效`/`登录已过期`/`未登录`/`会话过期`/`需要认证`/`身份验证`/`授权失效`/`验证码` and `登陆` variants).
- **Browser `browser_read` signal parity (`src/main/browser/driver/page-tools.ts`)**:
  - Run `probeVisibleSensitiveForms(page)` and `detectPageSignals({ url, title, text, hasPasswordInput })` inside `executeBrowserRead()` and attach `signals` whenever non-empty, matching `executeBrowserNavigate`, `executeBrowserSnapshot`, and `executeBrowserEvaluate`. This guarantees reading a login-walled or challenge page emits `signals.loginWall` / `signals.challenge` and can never accidentally clear or bypass `browserAuthRequired`.
- **Browser runner hook (`src/main/domains/tools/browser-runner.ts`)**:
  - When `name === BROWSER_HANDOFF_SPEC.name && unattended`, call `recordRunBrowserAuthRequired(..., { explicitHandoff: true })`.
  - When `signals?.loginWall !== true` **and** `!signals?.challenge` and `resultUrl` is present on page-reading/navigation tools (`browser_open`, `browser_navigate`, `browser_snapshot`, `browser_read`, `browser_evaluate`), call `recordRunBrowserNonLoginProgress(store, execution.run.id, resultUrl)`.
- **Child run propagation (`src/main/domains/object-calls.ts`)**:
  - Propagate child `browserAuthRequired` including `url` (when present) and `{ explicitHandoff: true }` so an already-settled child login-wall notice is preserved conservatively on the parent run unless the parent clears the same origin directly.
- **Concurrent browser call ordering (fail-closed trade-off)**:
  - If a turn invokes `browser_open(normalSite)` and `browser_open(loginWallSite)` concurrently and `normalSite` completes before `loginWallSite`, `recordRunBrowserNonLoginProgress` is a no-op (no staged login wall yet) and the subsequent `recordRunBrowserAuthRequired` resets `browserAuthAlternateNavAfter = false`. This is intentionally fail-closed so an ambiguous concurrent race never suppresses a genuine login wall.
- **Settlement (`src/main/domains/bots/run-lifecycle.ts`, `src/main/domains/flows.ts`)**:
  - Compute `effectiveBrowserAuth`: omit `guardrailNotices.browserAuthRequired` when `shouldSuppressRecoveredBrowserAuth(...)` returns `true` (using `hasNoUpdateSignal = Boolean(noUpdateStage || isBareNoUpdate)` in BOT settlement and `Boolean(noUpdateStage || quietMarker)` in Flow settlement).

### 2. Unified Inbox Guardrail Kind Labels & Entity Attention Chip Parity (`packages/remote-protocol`, `packages/i18n`, Desktop & Mobile)

- **`packages/remote-protocol/src/entity-attention.ts`**:
  - Update `classifyInboxItemChip()` so `failed_bot_turn` checks `item.payload?.browserAuthRequired -> 'browser_auth'` and `item.payload?.unattendedBlocked -> 'unattended_blocked'`, matching `failed_flow_run`.
- **`packages/remote-protocol/src/inbox.ts` & Host triage history (`inbox-types.ts`, `inbox.ts`, `inbox-sources.ts`)**:
  - Add optional `kindLabelKey?: string` to `ResolvedInboxItem` (and `InboxTriageRecord`), persisted only when a dismissed item's resolved label key differs from `inbox.kind.${kind}` (e.g. `inbox.kind.browser_auth_required` / `inbox.kind.unattended_blocked`) and forwarded in `collectResolvedHistory()` so Handled rows preserve the exact guardrail label across Desktop and Mobile.
  - Export `resolveInboxItemKindLabelKey(item: Pick<UnifiedInboxItem, 'kind'> & { payload?: Record<string, unknown>; kindLabelKey?: string }): string`:
    - If `item.kindLabelKey` is a non-empty string -> return `item.kindLabelKey.trim()`.
    - When `item.kind === 'failed_bot_turn' || item.kind === 'failed_flow_run'`:
      - If `item.payload?.browserAuthRequired` -> `'inbox.kind.browser_auth_required'`
      - If `item.payload?.unattendedBlocked` -> `'inbox.kind.unattended_blocked'`
    - Otherwise -> `` `inbox.kind.${item.kind}` ``.
- **`packages/i18n/src/catalogs/en/inbox.ts` & `packages/i18n/src/catalogs/zh-CN/inbox.ts`**:
  - Add:
    - `'inbox.kind.browser_auth_required'`: `'Browser sign-in'` (EN) / `'需浏览器登录'` (zh-CN)
    - `'inbox.kind.unattended_blocked'`: `'Action blocked'` (EN) / `'操作被拦截'` (zh-CN)
- **Desktop & Mobile Inbox consumers**:
  - Use `resolveInboxItemKindLabelKey(item)` in:
    - `src/renderer/features/operations/inbox/InboxTriageCard.tsx`
    - `src/renderer/features/operations/inbox/InboxPage.tsx` (Handled list)
    - `apps/mobile/src/components/MobileInboxTriageCard.tsx`
    - `apps/mobile/app/(tabs)/inbox.tsx` (Handled list)
- **Desktop BOT "Open browser" action (`src/renderer/features/operations/inbox/InboxItemBody.tsx`)**:
  - Render the **"Open browser" / "打开浏览器"** recovery button for **both** `failed_bot_turn` and `failed_flow_run` items whenever `browserAuth()?.profileKey && !props.remoteActive`.

### 3. Sidebar Inbox Badge & Icon Button Selection Hardening (`src/renderer/ui/base.css`, `src/renderer/app/styles/shell-and-sidebar.css`)

- **`src/renderer/ui/base.css`**:
  - Add `user-select: none; -webkit-user-select: none; -webkit-user-drag: none;` to `.icon-button`.
- **`src/renderer/app/styles/shell-and-sidebar.css`**:
  - Add `user-select: none; -webkit-user-select: none;` to `.sidebar`.
  - Add `display: inline-flex; align-items: center; justify-content: center; user-select: none; -webkit-user-select: none;` to `.sidebar-inbox-badge` (`.sidebar-inbox-btn` inherits `-webkit-user-drag: none;` from `.icon-button`).

## Failure Handling & Impact

- **Zero missed genuine login walls**:
  - Any run that fails/interrupts/partially settles keeps `browserAuthRequired`.
  - Any quiet/no-update run keeps `browserAuthRequired` and continues to suppress `noUpdate`.
  - Any run that stops after hitting a login wall (without reading alternate non-login pages) keeps `browserAuthRequired`.
  - Any multi-site run that reads another site after a login wall **and mentions the login-walled domain or a sign-in/auth blocker in its output** keeps `browserAuthRequired`.
  - Any unattended run that explicitly calls `browser_handoff` keeps `browserAuthRequired`.
- **No protocol or schema migration required**: Stored `runs`, `inbox_triage`, and remote sync payloads remain fully backward-compatible.
- **No regression to text selection in content surfaces**: `.sidebar` and `.icon-button` scope `user-select: none` strictly to navigation chrome and icon buttons; chat transcripts, code blocks, Inbox card copy, and inputs remain freely selectable.

## Acceptance Criteria

1. A scheduled/unattended BOT or Flow run that hits `signals.loginWall` on a candidate site, skips it, reads an alternate non-login site, and settles `succeeded` with a substantive response mentioning neither the blocked domain nor sign-in/auth issues does **not** persist `run.result.browserAuthRequired` and does **not** create an Inbox `fix` item or sidebar badge.
2. A scheduled/unattended BOT or Flow run that hits `signals.loginWall` and either stops there, invokes `browser_handoff`, reports `noUpdate`, or mentions the blocked domain / sign-in requirement in its output **still** persists `run.result.browserAuthRequired` and surfaces in Inbox.
3. For any `failed_bot_turn` carrying `browserAuthRequired` or `unattendedBlocked`:
   - Sidebar & Mobile entity attention chip resolves to `browser_auth` ("Auth" / "需登录") or `unattended_blocked` ("Blocked" / "已拦截") instead of `failed` ("Failed" / "失败").
   - Desktop and Mobile Inbox cards display `Browser sign-in` / `需浏览器登录` or `Action blocked` / `操作被拦截` instead of `Failed turn` / `对话失败`.
   - Desktop Inbox card shows the **Open browser / 打开浏览器** recovery button alongside **Dismiss / 忽略**.
4. Clicking, drag-clicking, double-clicking `#workspace-inbox`, or pressing `⌘A` in the Desktop app never highlights or selects the digit inside `.sidebar-inbox-badge`; the badge renders as a clean solid `--action` pill with crisp `--on-action` text at all times (verified visually in rendered browser output).
