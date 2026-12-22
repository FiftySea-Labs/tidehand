# Flow Visual DAG, Conditions & Typed Answers

## Step Kinds

- `instruction`: LLM reasoning/execution step; may declare `answerSpec.fields` for structured JSON extraction.
- `tool`: Declared host/MCP tool step (`toolName` required). At runtime, call `invoke_flow_tool` with matching `stepId` and `toolName`.
- `condition`: Deterministic zero-token branch evaluated from `conditionExpr` against `inputs` and upstream typed answers (`steps.<stepId>.<field>`), routing via `onTrueStepId` / `onFalseStepId` (or `edges` with `branch: "true" | "false"`).
- `approval`: Explicit human confirmation gate (`flow_request_approval` with `approvalPrompt`).
- `object_call`: Invoke a specialist BOT (`targetBotId`). Pinned steps snapshot `approvedTargetPolicyRank` at bind time (flagging post-bind target elevation to `trusted`) and support optional `capChildPolicyToFlow: true` to cap child runtime permissions to the parent Flow's level.
- `flow_call`: Invoke a reusable sub-Flow (`targetFlowId`), with the same `approvedTargetPolicyRank` drift guard and optional `capChildPolicyToFlow: true` ceiling.
- `map`: Bounded Map-Reduce batch step (DAG mode only; rejected under `executionMode: "single_turn"`). Processes up to `50` items (`mapMaxItems: 1..50`, fail-closed `FLOW_MAP_LIMIT_EXCEEDED`) with `1..4` worker concurrency (`mapConcurrency`), isolated per-item context, optional `answerSpec` validation, `0..2` retries (`mapItemRetries`), and `mapErrorPolicy` (`"continue_on_error"` | `"fail_fast"`).
  - `mapSource`: `{ kind: "project_glob", glob, baseDir? }` (relative-only glob resolved strictly through authorized workspace/project scope, skipping `.tidehand`/sensitive paths/`excludedSubdirs`/symlink escapes) OR `{ kind: "upstream_array", field?, fromStepId? }`.
  - Per-item template variables: `{{item}}`, `{{item_index}}` (1-based), `{{item_total}}`, `{{item_path}}`, `{{item_name}}`, and safe single-level `{{item.<prop>}}`.
  - Emits valid, size-bounded JSON `{ summary, items }` to `stepState.output` and `typedAnswer[mapOutputKey ?? "${step.id}_items"]` for downstream Reduce steps, while reporting live `completed / total` progress inside a single `RunStep`.

## Parallel Branches, Joins & Loop Back-Edges

- Multiple outgoing edges from one step fan out in parallel; a downstream step with multiple incoming edges waits for upstream branches to join.
- Loop back-edges are supported when bounded by `maxIterations` and guarded by a deterministic `condition` exit branch.
- Pure visual node repositioning uses layout persistence (`flows.saveLayout`) without bumping semantic Flow versions.

## Quiet & Failure Handling

- When `silentWhenNoUpdate: true` and a run has no substantive changes or hits an upstream blocker (such as missing login), call `flow_report_no_update` with a concise explanation so the run settles cleanly without noisy notifications.
