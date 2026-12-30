# Shell Tool Limits & Legacy Workspace Path Hint

## Background & Production Forensics

Production forensics on desktop `v0.1.42` (`2026-12-28` – `2026-12-30`) uncovered repeated avoidable `run_shell` tool failures during engineering and CAD workflows:

1. **Overly tight `run_shell` argument caps (`INVALID_TOOL_ARGUMENTS`)**:
   - `runShellSchema` capped `command` at `4,000` chars and `timeoutMs` at `120,000` ms (2 minutes), while `compactSchemaNode` strips `maxLength` and `compactEagerSchema` strips `maximum > 100` from advertised schemas, and field descriptions (`'Shell command.'`, `'Timeout ms.'`) omitted the bounds.
   - As a result, models repeatedly hit `command: Too big: expected string to have <=4000 characters` (inline Python/heredoc scripts) and `timeoutMs: Too big: expected number to be <=120000` (longer CAD/build/fetch steps), wasting tool turns.
2. **Confusing `SENSITIVE_PATH_BLOCKED` on legacy migrated BOT workspace paths**:
   - Older BOT memories still referenced pre-migration paths under `<dataRoot>/bots/<botId>` (e.g. `~/Library/Application Support/TideHand/workspace/bots/...`), whereas active BOT workspaces live under `~/.local/share/tidehand/bots/<botId>`.
   - Blocking access to `<dataRoot>` is a required fail-closed security boundary (`SENSITIVE_PATH_BLOCKED`), but returning only the generic internal-storage refusal left the model unsure why its remembered workspace path was blocked.

## Design Rationale

Across established desktop agent runtimes and local shell runners:

- Foreground shell tools commonly default to 30–120s while allowing explicit timeouts up to `600,000` ms (10 minutes) for local builds, CAD generation, and package installations, with background terminals reserved for longer-lived jobs and dev servers.
- Oversized explicit timeout integers are clamped to the upper bound rather than failing the turn, while sub-second values (`< 1,000` ms) are rejected with an explicit milliseconds unit error instead of silently guessing seconds vs. milliseconds.
- Inline shell commands are not restricted to a 4,000-character ceiling (which breaks common heredoc and diagnostic scripts); raising the cap to `32,000` characters (`maxInputChars: 65,536`) avoids spurious validation failures while retaining bounded input protection.
- Strict fail-closed separation between internal application data (`dataRoot`) and user/BOT workspaces remains essential, and actionable migration guidance helps agents self-correct when referencing pre-migration paths.

## Requirements & Contracts

### 1. Bounded Shell Command & Timeout Expansion (`src/main/domains/shell-tool.ts`, `src/main/domains/terminal-tool-specs.ts`)

- Raise `MAX_SHELL_COMMAND_CHARS` from `4,000` to `32,000` characters for both `run_shell` (`runShellSchema`) and `terminal_start` (`terminalStartSchema`).
- Set `maxInputChars: 65_536` (`MAX_SHELL_INPUT_CHARS`) on `RUN_SHELL_SPEC` and `TERMINAL_START_SPEC` so JSON-escaped commands up to 32,000 raw characters do not prematurely fail the outer 32,000-char payload guard in `tools.ts`.
- Raise `MAX_SHELL_TIMEOUT_MS` on `run_shell` from `120,000` ms (2 minutes) to `600,000` ms (10 minutes), keeping `DEFAULT_SHELL_TIMEOUT_MS = 30_000` ms unchanged.
- Add `normalizeRunShellInput(rawInput: Data): Data`:
  - Returns a shallow copy clamping finite integer `timeoutMs > MAX_SHELL_TIMEOUT_MS` down to `MAX_SHELL_TIMEOUT_MS` (`600_000`).
  - Does **not** coerce `< 1000` (unit slips such as `60` seconds remain explicitly rejected by Zod with a clear milliseconds unit message), non-integers, `NaN`, `Infinity`, or non-numbers.
- Surface concise bounds in field descriptions (`Shell command (<=32000 chars).`, `Timeout ms (1000-600000, def 30000).`) without exceeding the 12 KB eager tool schema budget.

### 2. Actionable Legacy Workspace Hint on `SENSITIVE_PATH_BLOCKED` (`src/main/domains/shell-tool.ts`)

- Keep fail-closed `SENSITIVE_PATH_BLOCKED` enforcement on `dataRoot` completely unchanged (zero security relaxation).
- When `shellReferencesHostStateDir(...)` blocks an unsandboxed command and `shellTargetsDirectory(command, realCwd, join(dataRoot, 'bots'))` is true (while `realWorkspace` is outside `dataRoot`), enrich `error.details.reason` to explain that BOT workspaces migrated out of TideHand internal storage and instruct the model to use its current working directory / workspace path instead.

### 3. Built-In System Skills Alignment (`resources/system-skills/`)

- Update `resources/system-skills/tidehand-bot-orchestrator/SKILL.md` to reflect `run_shell`'s `600s` synchronous cap (previously `120s`).
- Record a monotonic version entry in `resources/system-skills/_versions/2026-12-30-a-shell-tool-limits-and-protocol-errors.md` and verify with `check:system-skills`.

## Failure Handling & Safety Invariants

- All existing shell security boundaries remain intact: `dataRoot` protection (`SENSITIVE_PATH_BLOCKED`), Seatbelt sandboxing, unattended fail-closed approvals (`TOOL_APPROVAL_UNATTENDED_BLOCKED`), Vault redaction, and `allowShell` gating are untouched.
- Commands exceeding `32,000` characters or invalid `timeoutMs` (`< 1000`, negative, float, non-numeric) still fail cleanly with `INVALID_TOOL_ARGUMENTS`.
- Eager tool schema payload remains within Antigravity's 12 KB eager budget (`check:system-skills` + tool-registry tests verify).

## Acceptance Criteria

1. `runShellSchema` and `terminalStartSchema` accept valid commands up to `32,000` chars (e.g., 8,000-char heredoc scripts) and reject `32,001`-char commands with `INVALID_TOOL_ARGUMENTS`.
2. `RUN_SHELL_SPEC.maxInputChars` and `TERMINAL_START_SPEC.maxInputChars` are `65_536`.
3. `normalizeRunShellInput` leaves valid `timeoutMs` (`1000`–`600000`) unchanged, clamps finite integer `timeoutMs > 600000` (e.g. `900000`) to `600000`, and leaves `< 1000` / floats / negative values untouched so Zod rejects them with a clear milliseconds message.
4. `executeRunShell` still throws `SENSITIVE_PATH_BLOCKED` when referencing `<dataRoot>/bots/<id>`, and includes the legacy-workspace migration hint in `details.reason` while keeping the standard reason for other internal paths (e.g. `<dataRoot>/workspace.sqlite`).
5. `check:system-skills`, `check:code-health`, `biome check`, `tsc --noEmit` (on modified files), and targeted + model/shell test suites pass.
