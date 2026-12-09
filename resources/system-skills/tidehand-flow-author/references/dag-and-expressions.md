# Flow Visual DAG, Conditions & Typed Answers

## Step Kinds

- `instruction`: LLM reasoning/execution step; may declare `answerSpec.fields` for structured JSON extraction.
- `tool`: Declared host/MCP tool step (`toolName` required). At runtime, call `invoke_flow_tool` with matching `stepId` and `toolName`.
- `condition`: Deterministic zero-token branch evaluated from `conditionExpr` against `inputs` and upstream typed answers (`steps.<stepId>.<field>`), routing via `onTrueStepId` / `onFalseStepId` (or `edges` with `branch: "true" | "false"`).
- `approval`: Explicit human confirmation gate (`flow_request_approval` with `approvalPrompt`).
- `object_call`: Invoke a specialist BOT (`targetBotId`). Pinned steps snapshot `approvedTargetPolicyRank` at bind time (flagging post-bind target elevation to `trusted`) and support optional `capChildPolicyToFlow: true` to cap child runtime permissions to the parent Flow's level.
- `flow_call`: Invoke a reusable sub-Flow (`targetFlowId`), with the same `approvedTargetPolicyRank` drift guard and optional `capChildPolicyToFlow: true` ceiling.

## Parallel Branches, Joins & Loop Back-Edges

- Multiple outgoing edges from one step fan out in parallel; a downstream step with multiple incoming edges waits for upstream branches to join.
- Loop back-edges are supported when bounded by `maxIterations` and guarded by a deterministic `condition` exit branch.
- Pure visual node repositioning uses layout persistence (`flows.saveLayout`) without bumping semantic Flow versions.

## Quiet & Failure Handling

- When `silentWhenNoUpdate: true` and a run has no substantive changes or hits an upstream blocker (such as missing login), call `flow_report_no_update` with a concise explanation so the run settles cleanly without noisy notifications.
