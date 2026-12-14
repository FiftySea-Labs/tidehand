# ACP Controlled Native-Tool Architecture & Antigravity Alignment

## 1. Problem & Incident Context

On 2026-12-14, an Owner 1:1 BOT conversation running on `Google · Antigravity` (`claude-opus-5-5`, `harness: antigravity`, `permissionPolicy: trusted`, `allowShell: true`) failed in 4.3s with `MODEL_TOOL_DENIED` (`ACP_PERMISSION_REJECTED: run_command (unauthorized_tool)`):

1. TideHand exposed 24 controlled tools through its in-process HTTP MCP server (`tidehand`), while `antigravity` was marked `supportsNativeCliTools: false` and ran in an isolated temp `cwd`.
2. Upstream Antigravity CLI (`agy`) lazy-loads MCP server definitions into `<geminiDir>/<appDataDir>/mcp/tidehand/*.json` and instructs the model to inspect schema files before calling `call_mcp_tool`.
3. `antigravity.ts` only passed `disabledTools: ['schedule', 'run_workflow']` (a minimal list suited for native-enabled ACP hosts) and left `allowedNativeTools: undefined`.
4. The model invoked `agy`'s native `run_command` to inspect `mcp/tidehand/`. `AcpPermissionGate` rejected it as `unauthorized_tool`, `agy` ended the turn with empty text, and `executeAcpTurn` surfaced a non-retryable `MODEL_TOOL_DENIED`.

The root cause was an architectural mismatch: TideHand enforced a strict host-tools-only permission gate while advertising native CLI tools to the model without aligning workspace `cwd`, execution-profile gating, or redundant MCP tool deduplication.

## 2. ACP Architecture Patterns & Design Rationale

- **Two-mode ACP contract**: Well-behaved ACP hosts separate execution into two explicit, non-overlapping modes:
  1. _Local controlled native sessions_: native CLI file/shell tools remain enabled in the bound workspace, and permission prompts route through the host's unified permission policy.
  2. _Host-tools-only / strict isolation mode_: native file/shell/subagent tools are disabled prior to launch, session `_meta` is enforced across `session/new`, `session/load`, and `session/resume`, and any out-of-scope tool call fails closed.
- **Session-restore `_meta` consistency**: Native-enabled ACP flavors propagate `_meta.antigravity.disabledTools` across all three session lifecycle methods (`session/new`, `session/load`, and `session/resume`) so tool-filter policies never drift after session restoration.
- **TideHand** already supports controlled native CLI file/shell tools for `claude` and `codex` via `HARNESS_DESCRIPTORS.supportsNativeCliTools`, `resolveExecutionProfile`, `evaluateNativeToolDecision`, and `filterRedundantHostTools`, and already includes an `executionProfile` evaluation branch inside `createAcpPermissionGate`.

## 3. Empirical Findings on Local Antigravity CLI (`agy 1.5.30`)

Verified in isolated directories using TideHand's managed `antigravity` `1.5.30` binary:

1. **Permission prompt coverage on real (non-`$TMPDIR`) workspaces**:
   - In `mode: "default"`, `write_file` (inside or outside `cwd`), `edit_file` (inside or outside `cwd`), `run_command`, and outside-`cwd` `read_file` all emit `session/request_permission` before executing.
   - `read_file` inside `cwd` executes directly without prompting.
   - Note: `agy` auto-allows writes inside OS `$TMPDIR` without prompting; real BOT workspaces reside outside `$TMPDIR`.
2. **Session `configOptions` includes `mode`**:
   - Advertised values: `["default", "accept-edits", "auto", "plan"]`.
   - Keeping `mode` on `"default"` (never `"auto"` / `"accept-edits"`) preserves host permission prompts; switching to `"plan"` when `executionProfile.planMode === true` reinforces read-only Plan Mode at the CLI layer.
3. **`session/load` accepts `_meta.antigravity.disabledTools`**:
   - Both `session/new` and `session/load` accept `_meta` cleanly. `driver.ts` previously sent `newSessionParams` only on `session/new`, omitting it on `session/resume` and `session/load`.
4. **`disabledTools` is advisory, not a sole security boundary**:
   - In `agy 1.5.30`, several native tools remained visible in the model's tool declaration despite `_meta.antigravity.disabledTools`. Therefore, `AcpPermissionGate` (`disallowedNativeTools` + `allowedNativeTools` + `executionProfile`) MUST remain the authoritative fail-closed enforcer.
5. **Antigravity `edit_file` payload shape**:
   - Sends `{ Path, Target, Replacement }` (or `{ Path, Edits: [{ Target, Replacement }] }`), where `Target` is a text snippet to replace, not a filesystem path. `extractRawPathsFromInput` previously treated every `target` key as a path, risking false positives in path guards and sensitive-path checks.

## 4. Target Architecture

### 4.1 Common ACP Native-Tool Layer (Reusable Across ACP Harnesses)

Designed so `antigravity` lands first and `opencode` / `deepseek-harness` can opt in later with minimal harness-specific configuration while unknown third-party `acp-plugin` runtimes remain strictly `supportsNativeCliTools: false` by default:

1. **`src/main/models/acp/native-tools.ts`** (new focused helper):
   - `resolveAcpNativeWorkspaceMode(executionProfile)`: enables native workspace mode **only** when `executionProfile` is present, `mode !== 'host_controlled_strict'`, `!nonOwner`, `allowNativeFileTools === true`, and `workspacePath` is a non-empty path. Returns `{ enabled, workspacePath, allowWrites, allowShell, planMode }`.
   - `resolveAcpSessionCwd(tempDir, executionProfile, supportsNativeCliTools)`: returns `workspacePath` when native workspace mode is enabled, otherwise `join(tempDir, 'work')`.
   - `resolveAcpDesiredSessionMode(executionProfile)`: returns `'plan'` when `planMode === true`, otherwise `'default'`.
   - `acpNativeModePoolSuffix(executionProfile, supportsNativeCliTools)`: encodes `native|strict`, `plan|exec`, `shell|noshell`, `write|nowrite`, and `permissionPolicy` into the warm session pool key so sessions never leak across security modes or `cwd` boundaries.
2. **`src/main/models/acp/driver.ts` & `protocol.ts` & `session-pool.ts`**:
   - Propagate `spawnSpec.newSessionParams` across `session/new`, `session/resume`, and `session/load` (placed **before** host-owned protocol fields `sessionId`, `cwd`, `mcpServers` so metadata can never overwrite host control fields).
   - Parse `modeConfigId`, `currentMode`, and advertised `modes` in `parseAcpSessionOptions`, refresh them whenever `session/set_config_option` (model or effort) returns updated `configOptions`, and persist them on `WarmAcpSession`.
   - Support optional `desiredSessionMode` on `AcpTurnProfile`: when advertised in `modes` and differing from `currentMode`, apply `session/set_config_option` (best-effort, non-fatal if unsupported).
   - Support optional `extraDisallowedNativeTools` on `AcpTurnProfile`, merged with `routingDecision.disallowedNativeTools` when constructing `AcpPermissionGate`.
   - Support optional `protectedRuntimeDirs` on `AcpSpawnSpec` / `WarmAcpSession` / `AcpPermissionGateOptions` so host-staged private runtime directories (e.g., `geminiDir`) remain blocked for native file tools even under `trusted` Owner policy while still allowing strictly scoped `spilloverReadOnlyDirs` regular-file reads.
3. **`src/main/models/acp/protocol.ts` & `permission-gate.ts` & `sensitive-paths.ts`**:
   - In `extractRawPathsFromInput`, skip `target` **only** when `typeof value === 'string'`, the enclosing object has a string `replacement` key (case-insensitive), and either the parent key is `edits` or the enclosing object also carries an explicit non-`target` path key from `ACP_PATH_INPUT_KEYS` — preventing `edit_file` snippets from triggering false positives while blocking `replacement: undefined`, appended empty `replacement`, and nested object spoofing.
   - Add `'replacement'` to `MUTATING_INPUT_KEYS` so edit calls are always classified as writes even when `kind` is omitted.
   - Expand `WEB_SEARCH_NAME_RE` to `/^(?:web[_-]?search|search[_-]?web)$/iu` and enforce pure web-search anti-spoofing (`!isShell && (kind === 'search' || kind === 'fetch') && !hasWriteOrLocalFields`) regardless of whether `executionProfile` is supplied.
   - Add `antigravity-oauth-token`, `acp_token.json`, and `.gemini` credential patterns to `sensitive-paths.ts` (`SENSITIVE_FILE_PATTERN`, `SENSITIVE_CREDENTIAL_DIR_AND_DB_PATTERNS`, `SENSITIVE_SHELL_RE`) and unconditionally block runtime OAuth tokens in `evaluateNativeToolDecision` shell checks even for `trusted` Owner runs.
   - In `pathsAllowed`:
     - Fail closed on unresolvable/dangling symlinks via `resolveTargetPathFailClosed`, `isSensitiveCredentialPath`, and `protectedRuntimeDirs` unconditionally (including `trusted` Owner runs).
     - Align `isWrite` fail-closed semantics with downstream `executionProfile` (missing or non-readonly `kind` is treated as write).
     - Allow `allowedReadFiles` fallback strictly when `!isWrite`, `decision.reason === 'OUTSIDE_ALLOWED_DIRS'`, and `resolveTargetPathFailClosed(allowed, cwd) === decision.resolvedPath`.
     - For genuine Owner `trusted` runs (`isTrustedOwnerExecutionProfile(executionProfile)`), defer remaining non-sensitive outside-workspace path checks to `evaluateNativeToolDecision` (which still hard-denies `isSensitivePath` and `dataRoot`), achieving parity with `claude` and `codex` while keeping strict `AcpDirectoryGuard` enforcement for `workspace_auto`, `ask`, and profile-less runs.

### 4.2 Antigravity First-Class Integration

1. **`src/main/models/harness-descriptors.ts` & `execution-profile.ts`**:
   - Set `HARNESS_DESCRIPTORS.antigravity.supportsNativeCliTools = true` and `nativeSupersededFileTools = ['read_file', 'write_file', 'edit_file']`.
   - Update `filterRedundantHostTools` to honor `descriptor.nativeSupersededFileTools` so `antigravity` deduplicates `read_file`, `write_file`, `edit_file` (plus `run_shell` when `allowNativeShell` is true) during Owner native runs — freeing room inside Antigravity's 12 KB eager MCP tool budget — while **retaining** TideHand's `list_files` and `search_files` (since `agy` has no dedicated Glob/Grep file-search tools and disables `run_command` in Plan Mode / `allowShell: false`), and retaining all TideHand MCP tools in `host_controlled_strict` runs.
2. **`src/main/models/antigravity.ts`**:
   - Define and export `ANTIGRAVITY_CONFLICTING_NATIVE_TOOLS` (`schedule`, `run_workflow`, `swarm`, `invoke_subagent`, `define_subagent`, `manage_subagents`, `send_message`, `ask_question`, `update_steps`, `manage_task`) with `ANTIGRAVITY_DISABLED_TOOLS` aliased to it, enforced in both `_meta.antigravity.disabledTools` and `extraDisallowedNativeTools`.
   - Derive `allowWebSearch` consistently from `executionProfile ? executionProfile.allowNativeWeb && input.allowWebSearch !== false : input.allowWebSearch === true`.
   - Pass `protectedRuntimeDirs: [geminiDir]` into `AcpSpawnSpec` so staged credentials and `settings.json` / `mcp_config.json` are unreachable by native file tools even under `trusted` Owner policy.
   - Compute `nativeMode = resolveAcpNativeWorkspaceMode(input.executionProfile)`:
     - **Owner native mode (`nativeMode.enabled === true`)**:
       - `cwd = nativeMode.workspacePath`.
       - `allowedNativeTools`: `read_file`, plus `write_file` / `edit_file` when `nativeMode.allowWrites`, plus `run_command` when `nativeMode.allowShell`, plus `search_web` when `input.allowWebSearch !== false`.
       - `disabledTools`: conflicting native tools, plus `search_web` when `allowWebSearch === false`, plus `run_command` when `!nativeMode.allowShell`, plus `write_file` / `edit_file` when `!nativeMode.allowWrites`.
       - `desiredSessionMode`: `resolveAcpDesiredSessionMode(input.executionProfile)` (`'plan'` in Plan Mode, `'default'` otherwise).
     - **Strict mode (`nativeMode.enabled === false`, e.g., non-owner, group chat, memory review, workspace-less)**:
       - `cwd = join(dir, 'work')` (isolated ephemeral directory).
       - `allowedNativeTools`: `input.allowWebSearch === true ? [/^search[_-]?web$/iu] : undefined` (still gated by `executionProfile.allowNativeWeb` inside `permission-gate.ts`).
       - `disabledTools`: conflicting native tools + `run_command`, `write_file`, `edit_file` (+ `search_web` when `allowWebSearch === false`).
       - `desiredSessionMode`: `'default'`.
   - Update `poolKeySuffix` to include `acpNativeModePoolSuffix(input.executionProfile, true)` so strict/native/plan/shell/policy sessions never share warm processes.
   - Extend `buildAntigravitySpilloverRoots(geminiDir, appDataDir, activeSessionId)` to include both:
     - `<appDataDir>/brain/<sessionId>/.system_generated/steps`
     - `<appDataDir>/mcp/tidehand` (strict read-only regular files; blocks symlinks, traversal, directories, and denied credential basenames).

## 5. Security Invariants & Failure Handling

- **Non-owner / group chat / internal meta runs / workspace-less runs**: Always resolve to `host_controlled_strict` (`allowNativeFileTools: false`, `allowNativeShell: false`), run in isolated temp `cwd`, retain full TideHand MCP tools, and hard-reject any native file/shell permission request.
- **Plan Mode**: Sets ACP `mode: "plan"` (best-effort), omits `write_file`/`edit_file`/`run_command` from `allowedNativeTools`, adds them to `disabledTools`, and hard-denies writes/shell in `evaluateNativeToolDecision`.
- **`allowShell: false`**: Omits `run_command` from `allowedNativeTools`, adds `run_command` to `disabledTools`, retains TideHand's `run_shell` guard parity, and hard-denies any `run_command` permission request.
- **Sensitive paths & TideHand `dataRoot`**: Always blocked unconditionally across `trusted`, `workspace_auto`, `ask`, and strict modes.
- **Product-conflicting native tools**: Always rejected with `suppressed_tool` in `AcpPermissionGate` even if upstream `agy` keeps them in the model's declaration.

## 6. Acceptance Criteria

1. Owner `trusted` Antigravity run with bound workspace and `allowShell: true` binds `cwd` to `workspacePath`, deduplicates redundant TideHand MCP file/shell tools, permits `read_file`/`write_file`/`edit_file`/`run_command` inside policy bounds, and never fails with `MODEL_TOOL_DENIED: run_command (unauthorized_tool)`.
2. Owner `ask` / `workspace_auto` Antigravity runs route `write_file`/`edit_file`/`run_command` through `evaluateNativeToolDecision` and `askApproval`, while blocking sensitive paths and protected `.agents/skills` writes without approval.
3. Non-owner / `host_controlled_strict` / `allowShell: false` / `planMode: true` Antigravity runs fail closed on disallowed native write/shell tools and isolate `cwd` in strict mode.
4. `edit_file` calls with `{ Path, Target: "../not-a-path", Replacement: "..." }` do not trigger false `path_guard_denied` or sensitive-path denials on `Target`.
5. `session/resume` and `session/load` propagate `newSessionParams` (`_meta.antigravity.disabledTools`), and `mcp/tidehand` regular JSON files are readable via `spilloverReadOnlyDirs` even in strict mode.
6. All unit/integration tests, `pnpm check` (Biome, typecheck, terminology, test-hygiene, code-health, system-skills, build), and a live `agy 1.5.30` smoke test pass.
