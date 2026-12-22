# DAG Flow Bounded `map` Node (Map-Reduce Batch Orchestration)

## Overview

The bounded `map` step kind (`kind: 'map'`) enables declarative Map-Reduce batch orchestration inside TideHand DAG Flows without spawning separate background daemons or exceeding remote relay frame limits. It executes an isolated per-item prompt across up to **50** items with bounded concurrency (`1..4`), tracks live progress inside a single `RunStep` and `FlowStepExecutionState.mapProgress`, and emits a strictly valid, size-bounded JSON summary for downstream Reduce steps.

## Constants & Bounds

Defined in `packages/remote-protocol/src/flow-graph.ts` (single source of truth):

- `FLOW_MAP_MAX_ITEMS = 50`
- `FLOW_MAP_DEFAULT_MAX_ITEMS = 50`
- `FLOW_MAP_MIN_CONCURRENCY = 1`
- `FLOW_MAP_DEFAULT_CONCURRENCY = 2`
- `FLOW_MAP_MAX_CONCURRENCY = 4`
- `FLOW_MAP_MAX_ITEM_RETRIES = 2`

## Data Contract

### `FlowGraphStep` / `FlowStep` extensions

- `kind: 'map'`
- `mapSource?: FlowMapSource`
  - `{ kind: 'upstream_array'; field?: string; fromStepId?: string }`
  - `{ kind: 'project_glob'; glob: string; baseDir?: string }`
- `mapConcurrency?: number` (`1..4`, default `2`)
- `mapMaxItems?: number` (`1..50`, default `50`)
- `mapErrorPolicy?: 'continue_on_error' | 'fail_fast'` (default `'continue_on_error'`)
- `mapItemRetries?: number` (`0..2`, default `0`)
- `mapOutputKey?: string` (default `${step.id}_items`, valid field identifier)

### `FlowStepExecutionState` extension

```ts
export interface FlowMapItemStatus {
  index: number; // 0-based
  label: string; // <= 80 chars, relative POSIX path or item key (never abs path)
  status: 'pending' | 'running' | 'succeeded' | 'failed' | 'skipped' | 'cancelled';
  durationMs?: number;
  retries?: number;
  error?: string; // <= 160 chars, redacted
}

export interface FlowMapProgress {
  total: number;
  completed: number;
  succeeded: number;
  failed: number;
  skipped: number;
  running: number;
  concurrency: number;
  errorPolicy: FlowMapErrorPolicy;
  items?: FlowMapItemStatus[]; // <= 50 compact rows (~6 KiB max); stripped on list/soft-cap
}
```

### Per-Item Template Variables

Each item renders `step.instruction` with flat reserved variables:

- `{{item}}` — stringified item payload (or relative POSIX path for `project_glob`)
- `{{item_index}}` — 1-based index (`1..N`)
- `{{item_total}}` — total matched items (`N`)
- `{{item_path}}` — relative POSIX path (`project_glob`) or `item.path` when present
- `{{item_name}}` — file basename (`project_glob`) or `item.name` / `item.title` when present
- `{{item.<prop>}}` — single-level safe own-property lookup on object items (blocks `__proto__`, `constructor`, `prototype`)

### DAG Mode Enforcement

- `shouldUseDagExecution(flow)` returns `true` whenever any step has `kind === 'map'`.
- `validateFlowDefinition` rejects `executionMode === 'single_turn'` if any step has `kind === 'map'`.
- `readSteps` with `strictKinds` rejects `map*` fields on non-`map` steps, validates `project_glob` patterns (`glob` and optional `baseDir` reject absolute paths, `..` traversal, `\0`, and `> 256` characters), and enforces integer bounds on `mapConcurrency`, `mapMaxItems`, and `mapItemRetries`.
- `permitsReadOnlyCatchUp` returns `false` for Flows containing any `kind === 'map'` step.

## Execution & Safety Invariants

1. **Authoritative Workspace & Privacy Isolation (`project_glob`)**:
   - Workspace root and `excludedSubdirs` are resolved exclusively through `resolveExecutorWorkspace(store, execution.run, callerPolicy, dataRoot)` — never raw `flow.workspacePath`.
   - Fails closed with `FLOW_MAP_WORKSPACE_REQUIRED` / `RESOURCE_OUT_OF_SCOPE` when no authorized workspace exists or caller lacks access to a `privacyIsolated` project.
   - Uses ReDoS-free `matchesSimpleGlob`, skips `.tidehand`/`.git`/`node_modules` (`isProjectMetadataRelPath`), enforces symlink-safe `isPathInExcludedSubdir`, skips sensitive credential paths (`isSensitiveWorkspacePath` / `isSensitiveCredentialPath`), verifies symlink `realpath` containment inside workspace root, caps directory traversal at 5,000 entries / depth 12, sorts matched POSIX relative paths deterministically, and fails closed with `FLOW_MAP_LIMIT_EXCEEDED` when matched count exceeds `mapMaxItems`.
2. **Upstream JSON Array (`upstream_array`)**:
   - Resolves array from `values[field]`, `flowInput[field]`, specific `fromStepId` output/typedAnswer, or `extractLastJsonArray(upstreamText)`.
   - Empty arrays succeed deterministically (`total: 0`, `items: []`, 0 tokens).
   - Arrays exceeding `mapMaxItems` fail closed with `FLOW_MAP_LIMIT_EXCEEDED`.
3. **Bounded Concurrency & Context Isolation**:
   - Worker pool capped at `Math.min(4, Math.max(1, mapConcurrency ?? 2), items.length)`.
   - Each item executes with an isolated `[system, itemUserMessage]` prompt (never leaking sibling items' text).
   - Supports optional per-item `answerSpec` validation (with 1 self-correction retry) and `0..2` transient retries.
   - Buffers per-item streaming deltas silently so parallel items never interleave text into the live transcript.
4. **`fail_fast` vs Run Cancel & Pause**:
   - Combines `execution.signal` and a local `mapFailController.signal` via `AbortSignal.any(...)`.
   - Parent run cancellation marks remaining items/step `cancelled`; local `fail_fast` marks the step `failed` without falsely marking the parent run cancelled.
   - Checks scheduled/webhook Flow `paused` state before dispatching each item.
5. **Mid-Batch Non-Owner Quota Guard**:
   - Before dispatching every item, re-evaluates caller principal quota (`aclStore.resolvePolicy` + settled ledger + live `usageAccumulator.getRunUsage()`).
   - Exceeding `dailyTokenLimit` or `monthlyUsdHardCap` immediately aborts remaining items and fails with `QUOTA_EXCEEDED`.
   - Reports every item model call through `onDirectModelUsage`.
6. **700 KiB Frame Budget & Valid JSON Reduce Handoff**:
   - Maintains a single `RunStep` for the `map` node (never 50 `RunStep`s) updated in place with `completed / total`.
   - `mapProgress.items` stores compact metadata only (no full item outputs, labels `<= 80` chars, redacted errors `<= 160` chars), persisted via 250ms throttled updates plus start/end flushes.
   - `projector.ts` strips `mapProgress.items` on `runs.list` (preserving counts) and drops `mapProgress.items` during `runs.get` soft-cap trimming if needed.
   - Per-item outputs are truncated to a deterministic character budget _before_ `JSON.stringify({ summary, items })` so `stepState.output` and `typedAnswer[outputKey]` are always valid, parseable JSON for downstream Reduce steps.
   - `computeStepFingerprint` includes `map*` configuration and a deterministic `project_glob` file digest (`relPath`, `size`, `mtimeMs`).

## UI & Scenario Pack Integration

- **Desktop**: `FlowCanvas` adds `Batch Map` (`layers` icon) with inline `tabular-nums` progress (`14 / 25`) and compact `×N` / glob metadata; `FlowNodeInspector` provides flat `SelectField`/input configuration and an L1 `1.5px` left-rail progress list; `RunExecutionTimeline` displays inline `14 / 25`, a `2px` hairline progress rule, and a foldable L1 item rail (collapsing beyond 8 rows).
- **Mobile**: `FlowAddStepSheet`, `FlowVerticalPipeline`, `FlowDagCanvas`, `FlowNodeSheetModal` (`flows.applyOps` editing), and `runs/[runId].tsx` display matching `map` controls and L1 item progress while `liveActivityPresentation.ts` counts `map` as 1 DAG step.
- **Scenario Pack Blueprints**: Built-in `map -> reduce` blueprints for `academic-research-v1` (batch paper extraction matrix) and `content-studio-v1` novel focus mode (batch chapter continuity audit).

## Acceptance Criteria

1. `upstream_array` and `project_glob` execute cleanly with bounded concurrency `<= 4` and emit valid JSON to downstream Reduce steps.
2. Matching `> mapMaxItems` (or `> 50`) fails closed with `FLOW_MAP_LIMIT_EXCEEDED`.
3. `fail_fast` aborts sibling items as `failed` while `runs.cancel` settles as `cancelled`.
4. `continue_on_error` records partial item failures cleanly and still hands valid JSON `{ summary, items }` to Reduce.
5. Non-owner callers exceeding `dailyTokenLimit` / `monthlyUsdHardCap` mid-batch abort remaining items with `QUOTA_EXCEEDED`.
6. `project_glob` enforces `excludedSubdirs`, rejects symlink escapes, skips `.tidehand` / sensitive paths, and enforces `privacyIsolated` authorization.
7. `projector.ts` keeps `runs.list` and `runs.get` well within the 700 KiB relay frame budget.
8. `flows.applyOps` round-trips all `map*` fields cleanly for Mobile & AI Flow Builder edits, and Scenario Pack `map` blueprints materialize idempotently.
