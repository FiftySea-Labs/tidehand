import { FLOW_FORMAT_VERSION, FLOW_MAX_LOOP_ITERATIONS } from '../../../shared/flow-graph';

/**
 * Example bundle embedded in the agent prompt. `tests/flow-agent-prompt.test.ts` validates it against the strict
 * importer schema, so it must stay a valid `.flow.json` file.
 */
export const FLOW_AGENT_EXAMPLE = {
  formatVersion: FLOW_FORMAT_VERSION,
  flow: {
    name: 'Weekly release digest',
    goal: 'Summarize what shipped in a repository during the past week.',
    executionMode: 'dag',
    inputFields: [
      { name: 'repo', type: 'text', required: true, placeholder: 'owner/name' },
      { name: 'tone', type: 'select', required: false, options: ['neutral', 'upbeat'], defaultValue: 'neutral' },
    ],
    steps: [
      {
        id: 'collect',
        title: 'Collect changes',
        kind: 'instruction',
        instruction: 'List merged pull requests from the last 7 days in {{repo}}.',
        answerSpec: 'count: integer',
      },
      {
        id: 'any_changes',
        title: 'Any changes?',
        kind: 'condition',
        instruction: 'Check whether anything shipped.',
        conditionExpr: 'count > 0',
      },
      {
        id: 'write',
        title: 'Write digest',
        kind: 'instruction',
        instruction: 'Write a {{tone}} digest of the {{count}} merged pull requests, grouped by theme.',
      },
      {
        id: 'quiet',
        title: 'Nothing shipped',
        kind: 'instruction',
        instruction: 'State in one sentence that nothing shipped this week.',
      },
    ],
    edges: [
      { from: 'collect', to: 'any_changes' },
      { from: 'any_changes', to: 'write', branch: 'yes' },
      { from: 'any_changes', to: 'quiet', branch: 'no' },
    ],
    output: 'A short Markdown digest.',
    completion: 'The digest or the nothing-shipped sentence is produced.',
    outputMode: 'markdown',
    notifyPolicy: 'always',
  },
} as const;

/** Prompt that users copy from the Flow import dialog and paste into another agent. */
export const FLOW_AGENT_PROMPT = `# Task: create a TideHand Flow as a .flow.json file

You are writing a Flow definition for TideHand. A Flow is a reusable, multi-step workflow with typed inputs. Produce
one file named <slug>.flow.json. The user imports it in TideHand through "Import .flow.json", where it arrives paused.

## How to produce the file

- Build the definition in a script (Node, Python, or similar) that assembles the object and writes it with
  JSON.stringify(..., null, 2). Do this for anything beyond a few steps so ids, edges, and branches stay consistent.
- Write the file to disk and tell the user its path. If you cannot write files, print the JSON in one fenced block and
  nothing else inside it.
- Do not call TideHand APIs and do not put secrets, tokens, API keys, or absolute local paths in the file.

## File contract

The file is a JSON object: { "formatVersion": ${FLOW_FORMAT_VERSION}, "flow": { ... } }.

Allowed keys inside "flow". Any other key is rejected, including schedule, cron, interval, trigger, and timezone:
name, goal, steps, output, completion, inputFields, outputMode, inputPresets, notifyPolicy, silentWhenNoUpdate,
allowWebSearch, permissionPolicy, edges, layout, executionMode, avatar.

Required: name (max 120 chars), goal, steps (1 to 40), output (what the run returns, max 4000 chars).
Optional: completion (when the run counts as done), outputMode ("markdown" | "json" | "table"), notifyPolicy
("always" | "on_error_only" | "never"), silentWhenNoUpdate (boolean), allowWebSearch (boolean),
executionMode ("single_turn" | "dag").

Do not set workspacePath, selection, browserProfile, allowShell, allowWorkspaceWrite, or permissionPolicy "trusted".
The importer clears them or downgrades them. Do not set "paused"; imports are always paused.

## inputFields (up to 40)

Each item: { "name", "type", "required" (boolean), "placeholder"?, "defaultValue"?, "options"?, "multiple"? }.
type is one of text, textarea, select, number, boolean, json, file, image, directory.
"select" requires a non-empty "options" string array. Never give a "directory" field a defaultValue (it is stripped).
Names must be unique. Refer to an input in step text as {{name}} or {{input.name}}.

## steps (1 to 40)

Each step: { "id", "title"?, "kind", "instruction", "required"?, "answerSpec"?, "maxIterations"? }.
- "id" must be unique within the Flow. Use short snake_case ids and reuse them in edges.
- "instruction" is always required and non-empty, for every kind (max 4000 chars).
- "kind" is one of the following. Put kind-specific fields only on the matching kind; other kinds reject them.
  - instruction: the model does the work described in "instruction". Default kind.
  - condition: deterministic branch with no model call. Requires "conditionExpr". Route with edges, not with
    onTrueStepId or onFalseStepId.
  - approval: pauses for human confirmation. Set "approvalPrompt".
  - object_call: delegates to a BOT via "targetBotId". BOT ids are machine-specific, so leave it unset.
  - flow_call: runs another Flow via "targetFlowId". Same rule: leave it unset.
  - tool: runs a declared tool named by "toolName". Use only when the user named the tool.

### Typed answers and templates

- "answerSpec" declares structured fields a step must return, one per line or separated by ";".
  Syntax: name: type. Types: text, number, integer, boolean, list, or choices such as "low | medium | high".
  Append ? to the name for an optional field, for example "tags?: list". Max 20 fields. Names match
  [A-Za-z_][A-Za-z0-9_]* and must not start with "__".
- Later steps read those fields as {{field}} in "instruction", and in "conditionExpr" as a bare field name.
- Declare an answerSpec on every step whose result feeds a condition.

### conditionExpr

Deterministic expressions only. Operators: = != > >= < <= contains, plus a bare name (is set) and "not name" (is unset).
Combine with "and" / "or" (or && / ||) and parentheses. Quote string values when they contain spaces.
Examples: count > 0 | severity = high and approved = true | input.target = "news" or tags contains urgent.
Plain-language conditions are not deterministic and fall back to a model call, so avoid them.

## Graph: edges and execution mode

- Set "executionMode": "dag" and provide "edges" whenever the Flow branches, runs in parallel, or loops.
  Without edges, steps run in listed order.
- Edge: { "from": "<stepId>", "to": "<stepId>", "branch"?: "yes" | "no" }. Up to 160 edges.
  from and to must be existing, different step ids. Duplicate edges are dropped.
- "branch" is allowed only when "from" is a condition or approval step. A condition step needs one yes edge and one
  no edge.
- Several outgoing edges from one step run in parallel. A step with several incoming edges waits for all of them.
- A loop is an edge back to an earlier step. Guard it with a condition step that has an exit branch, and set
  "maxIterations" (integer 1 to ${FLOW_MAX_LOOP_ITERATIONS}) on the step that repeats.
- Leave "layout" and step "position" out. TideHand lays the graph out when the Flow opens.

## Quality rules

- One clear job per step. Write each instruction so it can run without the rest of the conversation.
- Prefer condition steps over model-judged routing when a typed field can decide.
- Flows may run unattended: if there may be nothing new to report, set "silentWhenNoUpdate": true.
- Add only the inputFields the user must supply at run time. Mark them required or give a defaultValue.

## Complete example

\`\`\`json
${JSON.stringify(FLOW_AGENT_EXAMPLE, null, 2)}
\`\`\`

## Self-check before you finish

1. Every edge "from" and "to" matches a step id, and no edge points a step at itself.
2. Every "branch" edge starts at a condition or approval step.
3. Every field used in a conditionExpr or {{template}} is an input name or declared in an earlier answerSpec.
4. No keys outside the allowed list, and no schedule or trigger keys.
5. The file parses as JSON (no comments, no trailing commas).
Then give the user the file path and remind them to import it with "Import .flow.json".
`;
