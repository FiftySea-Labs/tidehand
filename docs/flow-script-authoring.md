# Flow authoring prompt for other agents

## Purpose

Users often draft a Flow with an external coding or chat agent (Claude Code, Codex, ChatGPT, and similar) instead of
clicking through the visual editor. The agent needs an exact description of the `.flow.json` file format that TideHand
accepts, otherwise it guesses field names and the import fails.

TideHand provides a ready-made prompt that the user copies from the desktop Flow import dialog and pastes into any
agent. The agent then writes a `.flow.json` file, either by hand or by running a small script that builds the JSON. The
user imports the result through the same dialog.

## Expected behavior

1. Open the Flow menu and choose `Import .flow.json`. The `Import Flow (.flow.json)` dialog shows a secondary action
   `Copy agent prompt` next to `Cancel` and `Import (Paused)`.
2. Clicking it writes the full prompt to the clipboard and shows the toast `Agent prompt copied`. If the clipboard is
   unavailable, the toast reads `Could not copy the prompt` and nothing else changes.
3. The prompt is plain text in English regardless of the UI language, because it is written for agents.
4. The prompt covers:
   - the output contract (a `.flow.json` bundle with `formatVersion` and `flow`);
   - every accepted definition key and its limits (up to 40 steps, 160 edges, 40 input fields);
   - the six step kinds and which extra fields each kind allows;
   - `answerSpec` typed answers, `{{field}}` templates, and deterministic `conditionExpr` syntax;
   - DAG edges, `yes` / `no` branches, parallel joins, and bounded loops (`maxIterations` 1 to 10);
   - what the importer strips or downgrades, so the agent does not rely on it;
   - a complete working example and a self-check list;
   - a note that the agent should build long definitions with a script and write the file, not print it by hand.
5. The importer behavior is unchanged. Imported Flows stay paused by default.

## Impact

- Desktop renderer only: one new button in the import dialog, one new prompt module, three i18n keys per language.
- No change to the host contract, storage, Flow schema, or Mobile.
- The prompt module is the only copy of the prompt text. A unit test validates its embedded example against the real
  strict importer schema, so schema changes that break the example fail CI.

## Failure handling

- Clipboard write rejected or missing: show the failure toast, keep the dialog open.
- The prompt never contains user data, workspace paths, or secrets.

## Acceptance criteria

- `Copy agent prompt` is visible in the import dialog and copies a non-empty prompt.
- The embedded example passes `validateFlowDefinition` with `strictKeys: true` and parses with
  `flows.importFile` semantics (including edges and the condition branch).
- The prompt mentions each step kind, each rejected-on-import key class (schedule and trigger fields), and the
  security downgrades (`allowShell`, `allowWorkspaceWrite`, `permissionPolicy: "trusted"`).
- `pnpm check:i18n`, `pnpm check:terminology`, `pnpm typecheck`, and the new test pass.
- Visual check: the dialog footer keeps the three actions aligned, with no wrapping at the default dialog width.
