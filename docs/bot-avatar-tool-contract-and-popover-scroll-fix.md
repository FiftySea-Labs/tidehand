# BOT Avatar Tool Contract, Discriminated-Union Schema Integrity, Tool-Loop Attribution & Desktop Popover Scroll Resilience

## Background

Production diagnostics surfaced two user-facing issues across TideHand's built-in BOT lifecycle tools and Desktop UI:

1. **`create_bot` failing with `avatar.version: Invalid input: expected 2` and misleading loop-abort attribution**:
   - In `src/main/domains/bot-lifecycle-tools.ts`, `botAvatarConfigSchema` exposed internal persistence schema tag `version: z.literal(2)` as a required field on the `emoji`, `initials`, and `image` branches, while `preset` had no `version` field.
   - `compactSchemaNode()` -> `mergeDiscriminatedObjects()` (`src/main/domains/tool-registry.ts`) flattened the 4-branch `z.discriminatedUnion('kind', [...])` into a single JSON object whose `required` list was the **intersection** across all branches (`["kind", "tone"]`). As a result, `version` (and branch-specific fields like `id`, `emoji`, `assetId`, `mimeType`) appeared optional in the advertised JSON Schema—and `version: { type: "number", const: 2 }` was buried beneath a 128-entry `id.enum`.
   - Models following the advertised schema passed `{ kind: "emoji", emoji: "...", tone: "..." }` without `version` (or guessed `version: 1` when ignoring `const: 2`), immediately failing Zod runtime validation with `avatar.version: Invalid input: expected 2`.
   - A full audit of all 127 built-in tool specs in `src/main/domains/tools/builtin-catalog.ts` found the same schema issues on `update_bot` (sharing `botAvatarConfigSchema`) and `offer_mobile_actions` (`src/main/domains/mobile-action-tools.ts`, where `mergeDiscriminatedObjects` similarly dropped branch-specific required fields such as `query`, `startAt`, `endAt`, and `text`).
   - When `ToolLoopGuard` tripped after 3 distinct turns of invalid `create_bot` arguments across different BOT names (`程序猿`, `运维狮`, `洛托姆`, `瓦里斯`), `resolveToolLoopLabel()` (`src/main/runtime/run-error-detail.ts`) picked the last step's instance-specific English label (`Create BOT: 瓦里斯`) and inserted it verbatim into the localized Chinese error card (`因连续 3 次向「Create BOT: 瓦里斯」传入无效参数未修正`), misattributing a tool-wide contract failure to the last BOT name and mixing English into Chinese copy.

2. **Desktop Avatar Picker popover closing automatically during streaming output**:
   - `AvatarPickerPopover` (`src/renderer/shared/avatar/AvatarPicker.tsx`) renders inside `AnchoredMenuPortal` (`src/renderer/ui/AnchoredMenuPortal.tsx`).
   - `AnchoredMenuPortal` registered `window.addEventListener('scroll', onScroll, true)` in the capture phase and unconditionally called `props.onClose()` whenever any non-menu element scrolled.
   - During model streaming output, `BotPage`'s `scrollController.update()` auto-scrolls `.entity-scroll` (the chat transcript), firing capture-phase `scroll` events completely unrelated to the inspector header anchor—instantly dismissing the open Avatar Picker (and any other open `AnchoredMenuPortal` menu/popover).

## Reference Assessment

- **Persistence vs. tool-boundary separation**: `packages/avatar-kit` (`normalizeEntityAvatarConfig`) enforces strict storage integrity (`version: 2`, canonical 8 tones, single-grapheme emoji) for persisted BOT/Flow records and remote sync snapshots. Tool boundaries (`create_bot` / `update_bot`) should accept concise, semantic LLM inputs and normalize them onto the canonical persisted shape rather than forcing models to pass internal migration tags.
- **Lossless JSON Schema export**: `mergeDiscriminatedObjects` was intended as a token-compaction pass for discriminated object unions, but flattening heterogeneous branches with differing `required` sets or conflicting property schemas is lossy. Preserving Draft-7 `oneOf` whenever branches differ in required keys or property schemas keeps deferred tool schemas exact (with zero impact on eager schema byte budgets).
- **Portal scroll semantics (`SelectMenu.tsx` vs. `AnchoredMenuPortal.tsx`)**: Capture-phase `scroll` listeners on `window` intercept scroll events from sibling panes. Only scroll events originating from an ancestor of `anchorEl` (or the root document/window) can move the anchor; unrelated scroll containers must be ignored, and dialog-role popovers (`role="dialog"`) should reposition rather than dismiss on viewport resize or ancestor scroll while their anchor remains visible.

## Requirements & Contracts

### 1. Model-Friendly BOT Avatar Tool Contract (`src/main/domains/bot-lifecycle-tools.ts`)

- Remove internal `version` from the advertised `botAvatarConfigSchema` variants (`preset`, `emoji`, `initials`, `image`) so LLM schemas never expose `version` or `const: 2`, and omit redundant `tone` from the `preset` branch (presets always own their palette via `presetAvatar(id)`).
- Backward compatibility (`src/main/domains/bots/avatar-tool-input.ts`): `prepareBotAvatarToolArgs()` runs before strict Zod parsing to:
  - Parse stringified JSON at either the top-level tool arguments or nested `avatar` level if needed, transparently strip compatible `avatar.version === 2` (or `"2"`), and reject unsupported explicit version values (e.g., `version: 1` or `99`) with a clear `INVALID_TOOL_ARGUMENTS` error.
  - Strip redundant `tone` when `kind === 'preset'`.
  - Normalize legacy tone aliases (`slate` -> `cobalt`, `forest` -> `sage`, `graphite` -> `ink`) on both `avatar.tone` and `avatarColor` so the advertised schema stays compact on the canonical 8 tones (`AVATAR_TONE_IDS`) while remaining backward-compatible.
- Make `tone` optional on `emoji`, `initials`, and `image`, falling back to normalized `avatarColor` or `'coral'` on `create_bot`, and to the existing BOT's resolved tone on `update_bot`.
- Inject `version: 2` host-side before calling `normalizeEntityAvatarConfig(candidate, 'bot')`, and translate any `INVALID_AVATAR` error (such as multi-grapheme `emoji`) into a structured `HostError('INVALID_TOOL_ARGUMENTS', { toolName, field: 'avatar', reason, hint })` instead of a bare `Error('INVALID_AVATAR')`.
- Keep `packages/avatar-kit`'s strict persistence contract (`normalizeEntityAvatarConfig` requiring `version: 2` for stored records / `bots.save` RPC) completely unchanged.

### 2. Lossless Discriminated-Union Compaction (`src/main/domains/tool-registry.ts`)

- Update `mergeDiscriminatedObjects(branches)` so it returns `undefined` (preserving the original Draft-7 `oneOf` / `anyOf` branches) whenever:
  1. Any branch has a `required` key not present in every other branch's `required` list (preventing per-branch required fields from silently becoming optional, protecting `create_bot`, `update_bot`, and `offer_mobile_actions`), OR
  2. Two branches define the same non-tag property with conflicting schemas (preventing synthetic `anyOf` property bloat like `offer_mobile_actions`'s 4-way `label` `anyOf`).
- Ensure `coerceToolArguments()` continues to coerce stringified nested values across `oneOf` / `anyOf` branches (already supported via `schemaBranches()`).

### 3. Accurate, Localized Tool-Loop Attribution (`src/main/runtime/run-error-detail.ts`, `packages/i18n/src/execution-format.ts`, `packages/i18n/src/error-mapper.ts`)

- In `src/main/runtime/run-error-detail.ts`, `resolveToolLoopLabel(toolName, explicitLabel, steps)`:
  - Preserve any explicit `toolLabel`.
  - Look up `step.label` from `steps` when `toolName` is an MCP tool identifier (`/^mcp_[0-9a-f]{16,}$/iu` or `mcp__<server>__<tool>`), preserving human-readable MCP server/tool labels such as `Notion · notion-create-file-upload`.
  - Do NOT substitute an instance-specific `step.label` (e.g., `Create BOT: 瓦里斯`, `Read README.md`) for non-MCP built-in tool names.
- Export `lookupBuiltinToolLabel(rawName, locale)` from `packages/i18n/src/execution-format.ts` backed by `BUILTIN_TOOL_LABELS` (including `invoke_flow_tool`, `start_side_task`, `session_start_new`, `session_manage`, `propose_skill_learning`) plus `browser_*`, `cua_*`, and `mcp__<server>__<tool>` formatting.
- In `packages/i18n/src/error-mapper.ts`, update `resolveReadableToolLoopLabel(toolLoop, locale, options)` so that when `toolLabel` is absent:
  - Known built-in tool names resolve to their localized human-readable label (e.g., `create_bot` -> `创建助手` in `zh-CN`, `Create BOT` in `en`), while unknown raw tool identifiers still respect `allowRawToolName: false`.
  - Explicit/MCP `toolLabel` continues to take precedence.

### 4. Desktop `AnchoredMenuPortal` Scroll & Resize Resilience (`src/renderer/ui/anchored-menu-position.ts`, `src/renderer/ui/AnchoredMenuPortal.tsx`)

- Extract pure decision helpers in `src/renderer/ui/anchored-menu-position.ts`:
  - `resolveAnchoredPortalScrollAction(...)`:
    - Returns `'ignore'` when the scroll event originates inside `menuRef`.
    - Treats `target === event.currentTarget` (as well as `window` / `document` / `documentElement` / `body`) as a root scroll so cross-realm / Vitest jsdom `window` scroll events are classified accurately.
    - When `anchorEl` is present: returns `'ignore'` whenever `target` is a non-root DOM node that does NOT contain `anchorEl` (e.g., `.entity-scroll` auto-scrolling during streaming while `anchorEl` sits in `.inspector-header`). When an ancestor of `anchorEl` or the root document scrolls, returns `'reposition'` for `role === 'dialog'` (closing if the anchor is disconnected, inside `[inert]`, `visibility: hidden`, zero-area, or scrolled out of bounds) and `'close'` for `role === 'menu'`.
    - When only `anchorPoint` is present (context menu): returns `'ignore'` when `target` is a non-root element whose bounding rect does not contain `anchorPoint`, and `'close'` otherwise.
  - `resolveAnchoredPortalResizeAction(...)`: returns `'reposition'` when `role === 'dialog'` and `anchorEl` is connected (subject to the same anchor visibility / non-zero viewport intersection check so collapsing the inspector closes the popover cleanly), otherwise `'close'`.
- Wire these helpers into `src/renderer/ui/AnchoredMenuPortal.tsx`.

### 5. System Skills Synchronization

- Update `resources/system-skills/tidehand-bot-orchestrator/SKILL.md` to reflect that `avatar` no longer requires `version: 2` (and `preset` does not require `tone`).
- Add a monotonic version record under `resources/system-skills/_versions/` and verify with `pnpm check:system-skills`.

## Failure Handling & Impact

- **Zero breaking changes to persistence or remote sync**: `packages/avatar-kit` and `bots.save` continue persisting canonical `version: 2` avatars.
- **Backward compatibility for existing callers/prompts**: Passing `{ kind: 'emoji', version: 2, emoji: '🧭', tone: 'amber' }` to `create_bot` or `update_bot` remains valid.
- **No eager schema budget impact**: `create_bot`, `update_bot`, and `offer_mobile_actions` are all `exposure: 'deferred'`; eager tool payload stays unchanged.
- **Desktop portal stability**: Unrelated pane auto-scrolling during model streaming never dismisses `AvatarPickerPopover` or sibling `AnchoredMenuPortal` menus, while ancestor scrolling of anchored menus still dismisses cleanly.

## Acceptance Criteria

1. `create_bot` and `update_bot` succeed with `{ kind: 'emoji', emoji: '💻', tone: 'cobalt' }` (omitting `version`), `{ kind: 'emoji', emoji: '💻' }` (omitting `version` and `tone`), `{ kind: 'preset', id: 'fox' }` (omitting `tone`), legacy tone aliases (`slate`/`forest`/`graphite`), and legacy/round-tripped `{ kind: 'emoji', version: 2, emoji: '🧭', tone: 'amber' }`.
2. `CREATE_BOT_SPEC.inputSchema.properties.avatar` and `UPDATE_BOT_SPEC.inputSchema.properties.avatar` contain no `version` property or `const: 2` and preserve exact per-branch `required` constraints via `oneOf`.
3. `OFFER_MOBILE_ACTIONS_SPEC.inputSchema` preserves per-branch `required` constraints (`query`, `title`/`startAt`/`endAt`, `text`) via `oneOf` with zero redundant `anyOf` property wrappers.
4. Invalid multi-grapheme emoji passed to `create_bot` / `update_bot` throws structured `HostError('INVALID_TOOL_ARGUMENTS', { field: 'avatar', ... })` rather than bare `Error('INVALID_AVATAR')`.
5. `buildRunErrorDetail` + `formatHostError` render `create_bot` loop aborts with localized tool name (`创建助手` / `Create BOT`) instead of the last step's instance label (`Create BOT: 瓦里斯`), while preserving MCP `toolLabel` (`Notion · notion-create-file-upload`) and existing tests.
6. `resolveAnchoredPortalScrollAction` and `resolveAnchoredPortalResizeAction` ignore unrelated container scrolls (e.g. streaming `.entity-scroll`), reposition `role="dialog"` popovers on resize/ancestor scroll (closing only if anchor leaves viewport or disconnects), and close `role="menu"` popovers when their own ancestor scrolls.
7. `pnpm check:system-skills`, `pnpm check:code-health`, `pnpm check:i18n`, `pnpm check:agent-context`, `pnpm typecheck` / `tsc --noEmit`, and targeted + renderer test suites all pass.

## Preset discovery for the expanded avatar library

Both BOT tools advertise a required string ID with an example. For the full list by style, request `app_capabilities({scope:"help", capabilityId:"entity-avatars"})`. The guide and runtime validation use the same avatar directory. Unknown IDs and Flow badges fail validation before any change. The complete list stays out of both tool schemas so the expanded library fits the existing context budget.
