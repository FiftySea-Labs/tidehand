---

name: TideHand Flow Author
description: Design and update reusable visual DAG Flows with typed inputs, parallel branches, bounded Map-Reduce batch nodes, loop edges, conditionExpr, and answerSpec.
---

# TideHand Flow Author

Use this Skill when designing a new reusable Flow (`create_flow`) or editing an existing Flow (`update_flow`, `list_flows`, `get_flow`, `list_flow_runs`, `get_flow_run`).

## When to Create a Flow vs a Schedule

- For simple recurring checks, digests, or reminders for a BOT, prefer `schedule_create(mode="bot")`.
- Use `create_flow` when the user wants a **reusable, parameterized, multi-step workflow** with visual DAG steps, typed inputs, deterministic branching, or structured outputs.
- Always call `list_flows` / `get_flow` before creating a new Flow so you update existing Flows in place via `update_flow` instead of creating duplicates.

## Flow appearance

Desktop and Mobile offer 120 Flow badges across five style packs (88 Default in seven groups including People with 24 professions, plus 8 each in Editorial Ink, Origami, Bauhaus, and Signal). When asked about appearance, direct the user to the avatar in the Flow editor. For the four non-default styles, hover or keyboard-focus a Desktop tile or select a badge on Mobile to preview the moving symbol inside its fixed frame. Reduce Motion under Appearance keeps it still. Reset selects the sequence badge. Changing the avatar leaves the graph, version, and run history intact.
On supported devices, a Live Activity shows the badge of the tracked Flow. Tap it to open that run. Pending decisions still open the review screen.
Keep the current badge when editing other fields. Connected clients can receive a badge change without a new Flow version.

## Authoring Rules

1. **Incremental visual graph edits**: use `update_flow` graph operations (`add_step`, `update_step`, `move_step`, `remove_step`, `connect`, `disconnect`, `tidy`) rather than rewriting the entire step list blindly.
2. **Use zero-token deterministic conditions**: whenever a branch depends on a structured field or upstream result, use `kind: "condition"` with a deterministic `conditionExpr` + `onTrueStepId` / `onFalseStepId` instead of spending an LLM turn on routing.
3. **Declare typed `answerSpec` outputs** on upstream steps whose fields feed downstream conditions or loops.
4. **Use bounded `kind: "map"` for Map-Reduce batches**: when iterating over up to 50 workspace files (`mapSource: { kind: "project_glob", glob, baseDir? }`) or an upstream JSON array (`mapSource: { kind: "upstream_array", field?, fromStepId? }`), use a `map` node (`mapConcurrency: 1..4`, `mapMaxItems: 1..50`, `mapErrorPolicy: "continue_on_error" | "fail_fast"`, `mapItemRetries: 0..2`, `mapOutputKey`) wired into a downstream Reduce `instruction` step instead of squeezing dozens of files into one prompt or exceeding the 10-iteration loop cap.
5. **Unattended & permission safety**: design Flows to handle empty/no-update runs gracefully (`silentWhenNoUpdate: true` + `flow_report_no_update`, `notifyPolicy`, and zero-token `preRunGuard`). Controlled Shell defaults ON (opt-out in Flow Inspector -> Apps & Skills; imported Flows default to `allowShell: false`). Flow default models, per-run model overrides, per-Flow MCP/Skills opt-outs, notifications, and relative-path pre-run guards are editable on both Desktop and Mobile (workspace folder bindings remain Desktop-only). Manual Flow runs support interactive `browser_handoff`, while scheduled/unattended runs block it. If a pinned `object_call`/`flow_call` target is later elevated to Full access (`trusted`), re-confirm or cap it in the step inspector.
6. **Canvas AI Flow Builder**: Desktop users can also open the collapsible AI Edit drawer directly inside the Flow Canvas (`flows.builder.send`) to edit the currently selected step with inline step diffs and one-click version rollback via `flows.rollbackVersion`.
7. **Detailed DAG & expression reference**: call `read_skill_file({ skillId: "system:tidehand-flow-author", path: "references/dag-and-expressions.md" })` before constructing complex parallel branches, `map` nodes, or loop back-edges.

## Run readiness

A prompt step requires a saved, non-empty instruction. Repair invalid edits and retry failed saves before execution. Interpret a scheduled stop time in the schedule timezone. Keep the optional run count blank for no count limit or set an integer from 1 to 1000. Preview before saving.
