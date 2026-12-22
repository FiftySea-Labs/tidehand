/**
 * Shared pure Flow graph contracts, typed answer spec validation, deterministic
 * zero-token condition check evaluation, loop back-edge classification, layered
 * Sugiyama auto-layout, and atomic incremental `ops` graph edits.
 *
 * Strictly runtime-agnostic (zero Node built-in imports) so both the Electron
 * main host and the SolidJS 2.0 visual canvas share a single source of truth.
 */

import type { FlowMapErrorPolicy, FlowMapProgress, FlowMapSource } from './flow-map';

export * from './flow-map';

export const FLOW_FORMAT_VERSION = 1;
export const FLOW_ANSWER_MAX_FIELDS = 20;
export const FLOW_MAX_LOOP_ITERATIONS = 10;
export const FLOW_DEFAULT_LOOP_ITERATIONS = 5;

export type FlowStepKindShared =
  | 'instruction'
  | 'object_call'
  | 'tool'
  | 'condition'
  | 'approval'
  | 'flow_call'
  | 'map';

export type FlowBranch = 'yes' | 'no';
export type FlowExecutionMode = 'single_turn' | 'dag';

export interface FlowPoint {
  x: number;
  y: number;
}

export interface FlowViewport {
  x: number;
  y: number;
  scale: number;
}

export interface FlowEdge {
  id: string;
  from: string;
  to: string;
  branch?: FlowBranch;
}

export interface FlowGraphLayout {
  viewport?: FlowViewport;
}

export interface FlowGraphStep {
  id: string;
  title?: string;
  instruction: string;
  required: boolean;
  kind: FlowStepKindShared;
  targetBotId?: string;
  targetFlowId?: string;
  toolName?: string;
  repeatable?: boolean;
  conditionExpr?: string;
  onTrueStepId?: string;
  onFalseStepId?: string;
  approvalPrompt?: string;
  answerSpec?: string;
  maxIterations?: number;
  mapSource?: FlowMapSource;
  mapConcurrency?: number;
  mapMaxItems?: number;
  mapErrorPolicy?: FlowMapErrorPolicy;
  mapItemRetries?: number;
  mapOutputKey?: string;
  position?: FlowPoint;
}

/** Per-step lightweight token usage snapshot aligned with host `RunUsage` fields. */
export interface FlowStepUsageSummary {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  cacheWrite5mTokens?: number;
  cacheWrite1hTokens?: number;
  reasoningTokens?: number;
  cachedTokens?: number;
  totalTokens?: number;
  contextTokens?: number;
  reportedCostUsd?: number;
  incomplete?: boolean;
}

export interface FlowStepExecutionState {
  status: 'pending' | 'running' | 'waiting_approval' | 'succeeded' | 'failed' | 'cancelled' | 'skipped' | 'cached';
  required: boolean;
  output?: string;
  typedAnswer?: Record<string, FlowAnswerValue>;
  branch?: FlowBranch;
  error?: string;
  iteration?: number;
  cached?: boolean;
  fingerprint?: string;
  startedAt?: number;
  endedAt?: number;
  durationMs?: number;
  /** Aggregated token usage for direct model executions performed in this step (including retries). */
  usage?: FlowStepUsageSummary;
  /** Number of direct model invocations performed by this step (e.g. 2 when answerSpec retried). */
  modelCalls?: number;
  /** Linked child run ID when `step.kind` is `object_call` or `flow_call` (billed on child run, never double-counted). */
  childRunId?: string;
  /** Compact live and settled batch execution progress when `step.kind` is `map`. */
  mapProgress?: FlowMapProgress;
}

// ---------------------------------------------------------------------------
// 1. Typed Answer Spec Parser & Fail-Closed Validator
// ---------------------------------------------------------------------------

export type FlowAnswerType = 'text' | 'number' | 'integer' | 'boolean' | 'list' | 'choice';
export type FlowAnswerValue = string | number | boolean | readonly string[];
export type FlowAnswerRecord = Record<string, FlowAnswerValue>;

export interface FlowAnswerField {
  name: string;
  type: FlowAnswerType;
  choices: readonly string[];
  optional: boolean;
}

export interface FlowAnswerSpecProblem {
  code: 'name' | 'type' | 'choices' | 'duplicate' | 'many';
  field?: string;
  message: string;
}

export interface ParsedFlowAnswerSpec {
  fields: FlowAnswerField[];
  problems: FlowAnswerSpecProblem[];
}

const FIELD_NAME_RE = /^(?!__)[A-Za-z_][A-Za-z0-9_]{0,39}$/;
const TEMPLATE_VAR_RE = /\{\{\s*((?:(?:input|item)\.)?[A-Za-z_][A-Za-z0-9_]{0,39})\s*\}\}/g;
const FORBIDDEN_TEMPLATE_PROPS = new Set(['__proto__', 'constructor', 'prototype']);
const STRICT_DECIMAL_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?$/;
const STRICT_INT_RE = /^-?(?:0|[1-9]\d*)$/;

const TYPE_ALIASES: Readonly<Record<string, FlowAnswerType>> = {
  text: 'text',
  string: 'text',
  number: 'number',
  float: 'number',
  integer: 'integer',
  int: 'integer',
  boolean: 'boolean',
  bool: 'boolean',
  'yes/no': 'boolean',
  yesno: 'boolean',
  list: 'list',
  array: 'list',
  'text[]': 'list',
  'string[]': 'list',
  'list of text': 'list',
};

function parseAnswerType(raw: string): { type: FlowAnswerType; choices: readonly string[] } | null {
  const normalized = raw.trim().toLowerCase().replace(/\s+/g, ' ');
  if (!normalized) return { type: 'text', choices: [] };
  const alias = TYPE_ALIASES[normalized];
  if (alias) return { type: alias, choices: [] };

  const stripped = normalized.startsWith('one of ') ? raw.trim().slice('one of '.length) : raw.trim();
  const sep = stripped.includes('|') ? '|' : normalized.startsWith('one of ') ? ',' : null;
  if (!sep) return null;
  const choices = [
    ...new Set(
      stripped
        .split(sep)
        .map((item) => item.trim().replace(/^["']|["']$/g, ''))
        .filter(Boolean),
    ),
  ];
  return { type: 'choice', choices };
}

/**
 * Parses a human-friendly newline/semicolon-separated typed answer spec, e.g.:
 *   score: integer
 *   severity: low | medium | high
 *   tags?: list
 */
export function parseFlowAnswerSpec(specText: string | undefined): ParsedFlowAnswerSpec {
  if (!specText || !specText.trim()) return { fields: [], problems: [] };
  const fields: FlowAnswerField[] = [];
  const problems: FlowAnswerSpecProblem[] = [];
  const lines = specText
    .split(/[\n;]/)
    .map((line) => line.trim())
    .filter(Boolean);

  for (const line of lines) {
    const colon = line.indexOf(':');
    const rawName = (colon < 0 ? line : line.slice(0, colon)).trim();
    const optional = rawName.endsWith('?');
    const name = optional ? rawName.slice(0, -1).trim() : rawName;
    if (!FIELD_NAME_RE.test(name)) {
      problems.push({ code: 'name', message: `Invalid field name "${rawName}".` });
      continue;
    }
    if (fields.some((f) => f.name === name)) {
      problems.push({ code: 'duplicate', field: name, message: `Duplicate field "${name}".` });
      continue;
    }
    const rawType = colon < 0 ? 'text' : line.slice(colon + 1).trim();
    const parsedType = parseAnswerType(rawType);
    if (!parsedType) {
      problems.push({ code: 'type', field: name, message: `Unknown type "${rawType}" for field "${name}".` });
      continue;
    }
    if (parsedType.type === 'choice' && parsedType.choices.length < 2) {
      problems.push({ code: 'choices', field: name, message: `Choice field "${name}" requires at least 2 options.` });
      continue;
    }
    fields.push({ name, optional, ...parsedType });
  }

  if (fields.length > FLOW_ANSWER_MAX_FIELDS) {
    problems.push({ code: 'many', message: `At most ${FLOW_ANSWER_MAX_FIELDS} answer fields are allowed.` });
  }
  return { fields: fields.slice(0, FLOW_ANSWER_MAX_FIELDS), problems };
}

export function formatFlowAnswerInstructions(fields: readonly FlowAnswerField[]): string {
  return fields
    .map((f) => {
      const typeDesc = f.type === 'choice' ? `one of [${f.choices.join(' | ')}]` : f.type;
      return `- ${f.name} (${typeDesc}${f.optional ? ', optional' : ', required'})`;
    })
    .join('\n');
}

export function validateFlowAnswer(
  spec: ParsedFlowAnswerSpec,
  raw: unknown,
): { ok: true; value: FlowAnswerRecord } | { ok: false; errors: string[] } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['Answer must be a JSON object matching the declared fields.'] };
  }
  const obj = raw as Record<string, unknown>;
  const errors: string[] = [];
  const allowed = new Set(spec.fields.map((f) => f.name));
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      errors.push(`Unknown field "${key}". Allowed fields: ${[...allowed].join(', ')}.`);
    }
  }

  const out: FlowAnswerRecord = {};
  for (const field of spec.fields) {
    const present = Object.hasOwn(obj, field.name) && obj[field.name] !== undefined && obj[field.name] !== null;
    if (!present) {
      if (!field.optional) errors.push(`Missing required field "${field.name}".`);
      continue;
    }
    const val = obj[field.name];
    if (field.type === 'text') {
      if (typeof val !== 'string') {
        errors.push(`Field "${field.name}" must be a text string.`);
      } else if (!val.trim() && !field.optional) {
        errors.push(`Required text field "${field.name}" cannot be empty.`);
      } else {
        out[field.name] = val;
      }
    } else if (field.type === 'number') {
      const num =
        typeof val === 'number'
          ? val
          : typeof val === 'string' && STRICT_DECIMAL_RE.test(val.trim())
            ? Number(val.trim())
            : NaN;
      if (!Number.isFinite(num)) {
        errors.push(`Field "${field.name}" must be a finite decimal number.`);
      } else {
        out[field.name] = num;
      }
    } else if (field.type === 'integer') {
      const num =
        typeof val === 'number'
          ? Number.isSafeInteger(val)
            ? val
            : NaN
          : typeof val === 'string' && STRICT_INT_RE.test(val.trim())
            ? Number(val.trim())
            : NaN;
      if (!Number.isSafeInteger(num)) {
        errors.push(`Field "${field.name}" must be a safe integer.`);
      } else {
        out[field.name] = num;
      }
    } else if (field.type === 'boolean') {
      if (typeof val === 'boolean') {
        out[field.name] = val;
      } else if (typeof val === 'string') {
        const lower = val.trim().toLowerCase();
        if (lower === 'true' || lower === 'yes') out[field.name] = true;
        else if (lower === 'false' || lower === 'no') out[field.name] = false;
        else errors.push(`Field "${field.name}" must be true/false (or yes/no).`);
      } else {
        errors.push(`Field "${field.name}" must be a boolean.`);
      }
    } else if (field.type === 'list') {
      if (!Array.isArray(val) || !val.every((item) => typeof item === 'string')) {
        errors.push(`Field "${field.name}" must be an array of strings.`);
      } else {
        out[field.name] = val;
      }
    } else if (field.type === 'choice') {
      if (typeof val !== 'string') {
        errors.push(`Field "${field.name}" must be one of: ${field.choices.join(', ')}.`);
      } else {
        const matched = field.choices.find((c) => c.toLowerCase() === val.trim().toLowerCase());
        if (!matched) {
          errors.push(`Field "${field.name}" must be one of: ${field.choices.join(', ')}.`);
        } else {
          out[field.name] = matched;
        }
      }
    }
  }

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, value: out };
}

export function extractLastJsonObject(text: string): Record<string, unknown> | null {
  const fenced = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)];
  for (let i = fenced.length - 1; i >= 0; i--) {
    const candidate = fenced[i]?.[1]?.trim();
    if (!candidate) continue;
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // continue searching
    }
  }
  const trimmed = text.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // fall through
    }
  }
  const lastClose = text.lastIndexOf('}');
  if (lastClose < 0) return null;
  for (let i = lastClose; i >= 0; i--) {
    if (text[i] !== '{') continue;
    try {
      const parsed = JSON.parse(text.slice(i, lastClose + 1)) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // keep walking back
    }
  }
  return null;
}

export function formatAnswerValueForTemplate(value: unknown): string {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return JSON.stringify(value);
  return JSON.stringify(value);
}

function resolveTemplateOrCheckValue(
  values: Readonly<Record<string, unknown>>,
  rawName: string,
): { found: boolean; value: unknown } {
  if (rawName.startsWith('item.')) {
    const prop = rawName.slice('item.'.length);
    if (!prop || FORBIDDEN_TEMPLATE_PROPS.has(prop)) {
      return { found: false, value: undefined };
    }
    const itemVal = values.item;
    if (itemVal && typeof itemVal === 'object' && !Array.isArray(itemVal)) {
      const itemObj = itemVal as Record<string, unknown>;
      if (Object.hasOwn(itemObj, prop) && itemObj[prop] !== undefined && itemObj[prop] !== null) {
        return { found: true, value: itemObj[prop] };
      }
    }
    return { found: false, value: undefined };
  }
  if (FORBIDDEN_TEMPLATE_PROPS.has(rawName)) {
    return { found: false, value: undefined };
  }
  if (Object.hasOwn(values, rawName) && values[rawName] !== undefined && values[rawName] !== null) {
    return { found: true, value: values[rawName] };
  }
  const stripped = rawName.startsWith('input.') ? rawName.slice('input.'.length) : rawName;
  if (FORBIDDEN_TEMPLATE_PROPS.has(stripped)) {
    return { found: false, value: undefined };
  }
  if (Object.hasOwn(values, stripped) && values[stripped] !== undefined && values[stripped] !== null) {
    return { found: true, value: values[stripped] };
  }
  const nestedInput = values.input;
  if (nestedInput && typeof nestedInput === 'object' && !Array.isArray(nestedInput)) {
    const nestedObj = nestedInput as Record<string, unknown>;
    if (Object.hasOwn(nestedObj, stripped) && nestedObj[stripped] !== undefined && nestedObj[stripped] !== null) {
      return { found: true, value: nestedObj[stripped] };
    }
  }
  return { found: false, value: undefined };
}

/**
 * Renders `{{field}}` (and `{{input.field}}`) placeholders using upstream typed answers and Flow inputs.
 * When `strict: true`, reports missing variables so callers can fail closed.
 */
export function renderFlowTemplate(
  template: string,
  values: Readonly<Record<string, unknown>>,
  options?: { strict?: boolean },
): { text: string; missing: string[] } {
  if (!template.includes('{{')) return { text: template, missing: [] };
  const missing: string[] = [];
  const text = template.replace(TEMPLATE_VAR_RE, (whole, name: string) => {
    const resolved = resolveTemplateOrCheckValue(values, name);
    if (resolved.found) {
      return formatAnswerValueForTemplate(resolved.value);
    }
    if (!missing.includes(name)) missing.push(name);
    return options?.strict ? whole : '';
  });
  return { text, missing };
}

// ---------------------------------------------------------------------------
// 2. Deterministic Zero-Token Condition Check Parser & Evaluator
// ---------------------------------------------------------------------------

export const FLOW_CHECK_OPERATORS = ['=', '!=', '>', '>=', '<', '<=', 'contains', 'set', 'unset'] as const;
export type FlowCheckOperator = (typeof FLOW_CHECK_OPERATORS)[number];

export interface FlowCheckClause {
  name: string;
  operator: FlowCheckOperator;
  value: string;
}

/** Disjunctive normal form: outer = OR groups, inner = AND clauses. */
export type FlowCheckExpression = FlowCheckClause[][];

const COMPARISON_RE = /^(?:input\.)?([A-Za-z_][A-Za-z0-9_]{0,39})\s*(!==|!=|===|==|>=|<=|=|>|<)\s*([^\s=<>!].*)$/;
const WORDED_RE = /^(?:input\.)?([A-Za-z_][A-Za-z0-9_]{0,39})\s+(contains|is not|is)\s+(.+)$/i;
const BARE_RE = /^(not\s+|!\s*)?(?:input\.)?([A-Za-z_][A-Za-z0-9_]{0,39})$/i;

function unquote(raw: string): string {
  const trimmed = raw.trim();
  return /^(["']).*\1$/.test(trimmed) ? trimmed.slice(1, -1) : trimmed;
}

function stripOuterParens(raw: string): string {
  let s = raw.trim();
  while (s.startsWith('(') && s.endsWith(')')) {
    let depth = 0;
    let quote: string | null = null;
    let wrapsWhole = true;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i] ?? '';
      if (quote) {
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        continue;
      }
      if (ch === '(') depth++;
      else if (ch === ')') {
        depth--;
        if (depth === 0 && i < s.length - 1) {
          wrapsWhole = false;
          break;
        }
      }
    }
    if (!wrapsWhole || depth !== 0) break;
    s = s.slice(1, -1).trim();
  }
  return s;
}

function splitLogical(text: string, keyword: 'and' | 'or'): string[] {
  const parts: string[] = [];
  let quote: string | null = null;
  let parenDepth = 0;
  let start = 0;
  const wordRe = new RegExp(`^\\s+${keyword}\\s+`, 'i');
  const symbolRe = keyword === 'and' ? /^\s*&&\s*/ : /^\s*\|\|\s*/;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? '';
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if ((ch === '"' || ch === "'") && (i === 0 || /[\s=<>!(]/.test(text[i - 1] ?? ''))) {
      quote = ch;
      continue;
    }
    if (ch === '(') {
      parenDepth++;
      continue;
    }
    if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
      continue;
    }
    if (parenDepth > 0) continue;
    const slice = text.slice(i);
    const match = wordRe.exec(slice) ?? symbolRe.exec(slice);
    if (match) {
      parts.push(text.slice(start, i).trim());
      i += match[0].length - 1;
      start = i + 1;
    }
  }
  parts.push(text.slice(start).trim());
  return parts.every(Boolean) ? parts : [];
}

function parseSingleClause(rawInput: string): FlowCheckClause | null {
  const raw = stripOuterParens(rawInput);
  const bare = BARE_RE.exec(raw);
  if (bare?.[2]) {
    return { name: bare[2], operator: bare[1] ? 'unset' : 'set', value: '' };
  }
  const cmp = COMPARISON_RE.exec(raw);
  if (cmp?.[1] && cmp[2] && cmp[3]) {
    const normalizedOp = cmp[2] === '===' || cmp[2] === '==' ? '=' : cmp[2] === '!==' ? '!=' : cmp[2];
    const op = FLOW_CHECK_OPERATORS.find((k) => k === normalizedOp) ?? null;
    if (!op) return null;
    return { name: cmp[1], operator: op, value: unquote(cmp[3]) };
  }
  const worded = WORDED_RE.exec(raw);
  if (worded?.[1] && worded[2] && worded[3]) {
    const kw = worded[2].toLowerCase();
    const op: FlowCheckOperator = kw === 'contains' ? 'contains' : kw === 'is' ? '=' : '!=';
    return { name: worded[1], operator: op, value: unquote(worded[3]) };
  }
  return null;
}

/**
 * Parses a deterministic condition expression such as:
 *   `score >= 80 and severity is not low`
 *   `input.target === "news" || input.target === "analyst"`
 *   `approved = true or priority = high`
 * Returns `null` when the expression is natural language (which falls back to LLM evaluation).
 */
export function parseFlowCheck(expr: string | undefined): FlowCheckExpression | null {
  if (!expr || !expr.trim()) return null;
  const trimmed = stripOuterParens(expr.trim());
  const orGroups = splitLogical(trimmed, 'or');
  if (orGroups.length === 0) return null;
  const parsed: FlowCheckExpression = [];
  for (const groupText of orGroups) {
    const andParts = splitLogical(stripOuterParens(groupText), 'and');
    if (andParts.length === 0) return null;
    const clauses: FlowCheckClause[] = [];
    for (const part of andParts) {
      const clause = parseSingleClause(part);
      if (!clause) return null;
      clauses.push(clause);
    }
    parsed.push(clauses);
  }
  return parsed;
}

function isValueSet(val: unknown): boolean {
  if (val === undefined || val === null) return false;
  if (typeof val === 'boolean') return val;
  if (typeof val === 'string') return val.trim().length > 0;
  if (Array.isArray(val)) return val.length > 0;
  return true;
}

function compareNumbers(op: FlowCheckOperator, left: number, right: number): boolean {
  if (!Number.isFinite(left) || !Number.isFinite(right)) return false;
  if (op === '>') return left > right;
  if (op === '>=') return left >= right;
  if (op === '<') return left < right;
  if (op === '<=') return left <= right;
  if (op === '=') return left === right;
  if (op === '!=') return left !== right;
  return false;
}

function evaluateClause(clause: FlowCheckClause, values: Readonly<Record<string, unknown>>): boolean {
  const resolved = resolveTemplateOrCheckValue(values, clause.name);
  const raw = resolved.found ? resolved.value : undefined;
  if (clause.operator === 'set') return isValueSet(raw);
  if (clause.operator === 'unset') return !isValueSet(raw);
  // Fail-closed: missing value makes every comparison false (including !=).
  if (raw === undefined || raw === null) return false;

  const target = clause.value.trim();
  if (Array.isArray(raw)) {
    const items = raw.map((v) => String(v).toLowerCase());
    const wanted = target.toLowerCase();
    if (clause.operator === 'contains') return items.some((item) => item.includes(wanted));
    if (clause.operator === '=') return items.includes(wanted);
    if (clause.operator === '!=') return !items.includes(wanted);
    return compareNumbers(clause.operator, raw.length, Number(target));
  }
  if (typeof raw === 'number') {
    if (clause.operator === 'contains') return String(raw).includes(target);
    return compareNumbers(clause.operator, raw, Number(target));
  }
  if (typeof raw === 'boolean') {
    const norm = target.toLowerCase();
    const wantedBool = norm === 'true' || norm === 'yes' ? true : norm === 'false' || norm === 'no' ? false : null;
    if (wantedBool === null) return false;
    if (clause.operator === '=') return raw === wantedBool;
    if (clause.operator === '!=') return raw !== wantedBool;
    return false;
  }
  const leftStr = String(raw).trim();
  if (clause.operator === 'contains') return leftStr.toLowerCase().includes(target.toLowerCase());
  if (clause.operator === '=') return leftStr.toLowerCase() === target.toLowerCase();
  if (clause.operator === '!=') return leftStr.toLowerCase() !== target.toLowerCase();
  if (STRICT_DECIMAL_RE.test(leftStr) && STRICT_DECIMAL_RE.test(target)) {
    return compareNumbers(clause.operator, Number(leftStr), Number(target));
  }
  return false;
}

export function evaluateFlowCheck(check: FlowCheckExpression, values: Readonly<Record<string, unknown>>): boolean {
  return check.some((andGroup) => andGroup.every((clause) => evaluateClause(clause, values)));
}

// ---------------------------------------------------------------------------
// 3. Graph Derivation, Loop Back-Edge Classification & Auto-Layout
// ---------------------------------------------------------------------------

export const FLOW_NODE_WIDTH = 264;
export const FLOW_NODE_HEIGHT = 116;
const LAYOUT_COL_GAP = 80;
const LAYOUT_ROW_GAP = 48;
const LAYOUT_ORIGIN_X = 64;
const LAYOUT_ORIGIN_Y = 64;

export function makeEdgeId(from: string, to: string, branch?: FlowBranch): string {
  return branch ? `e:${from}:${branch}:${to}` : `e:${from}:${to}`;
}

/**
 * Synthesizes explicit edges for legacy linear Flows that only declare `steps[]`
 * (and optional condition `onTrueStepId` / `onFalseStepId`).
 */
export function deriveEdgesFromSteps(steps: readonly FlowGraphStep[]): FlowEdge[] {
  const stepIds = new Set(steps.map((s) => s.id));
  const edges: FlowEdge[] = [];
  const seen = new Set<string>();
  const push = (from: string, to: string, branch?: FlowBranch) => {
    if (!stepIds.has(from) || !stepIds.has(to) || from === to) return;
    const key = `${from}|${branch ?? ''}|${to}`;
    if (seen.has(key)) return;
    seen.add(key);
    edges.push({ id: makeEdgeId(from, to, branch), from, to, ...(branch ? { branch } : {}) });
  };

  const branchTargets = new Set<string>();
  for (const step of steps) {
    if (step.kind === 'condition') {
      if (step.onTrueStepId) branchTargets.add(step.onTrueStepId);
      if (step.onFalseStepId) branchTargets.add(step.onFalseStepId);
    }
  }

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i]!;
    if (step.kind === 'condition' && (step.onTrueStepId || step.onFalseStepId)) {
      if (step.onTrueStepId) push(step.id, step.onTrueStepId, 'yes');
      if (step.onFalseStepId) push(step.id, step.onFalseStepId, 'no');
      continue;
    }
    const next = steps[i + 1];
    if (!next) continue;
    // Do not auto-wire two mutually exclusive branch targets straight into each other.
    if (branchTargets.has(step.id) && branchTargets.has(next.id)) continue;
    push(step.id, next.id);
  }
  return edges;
}

/**
 * Keeps `condition` steps' `onTrueStepId` / `onFalseStepId` mirrored from explicit edges
 * so single-turn validation and visual canvas graphs stay 100% in sync.
 */
export function syncConditionTargetsFromEdges<T extends FlowGraphStep>(
  steps: readonly T[],
  edges: readonly FlowEdge[],
): T[] {
  return steps.map((step) => {
    if (step.kind !== 'condition') return step;
    const yesEdge = edges.find((e) => e.from === step.id && e.branch === 'yes');
    const noEdge = edges.find((e) => e.from === step.id && e.branch === 'no');
    const next: T = { ...step };
    if (yesEdge) next.onTrueStepId = yesEdge.to;
    else delete next.onTrueStepId;
    if (noEdge) next.onFalseStepId = noEdge.to;
    else delete next.onFalseStepId;
    return next;
  });
}

/**
 * Classifies loop back-edges via deterministic DFS from root/earliest nodes so
 * the DAG walker and auto-layout engine can separate forward DAG flow from
 * intentional retry/refinement loops.
 */
export function detectLoopEdges(
  steps: readonly Pick<FlowGraphStep, 'id' | 'position'>[],
  edges: readonly FlowEdge[],
): Set<string> {
  const stepIds = new Set(steps.map((s) => s.id));
  const out = new Map<string, FlowEdge[]>();
  const inDegree = new Map<string, number>();
  for (const s of steps) {
    out.set(s.id, []);
    inDegree.set(s.id, 0);
  }
  for (const e of edges) {
    if (!stepIds.has(e.from) || !stepIds.has(e.to)) continue;
    out.get(e.from)!.push(e);
    inDegree.set(e.to, (inDegree.get(e.to) ?? 0) + 1);
  }

  // Order start candidates by lowest in-degree, then left-to-right canvas position, then declaration order.
  const indexMap = new Map(steps.map((s, idx) => [s.id, idx]));
  const starts = [...steps].sort((a, b) => {
    const degDiff = (inDegree.get(a.id) ?? 0) - (inDegree.get(b.id) ?? 0);
    if (degDiff !== 0) return degDiff;
    const ax = a.position?.x;
    const bx = b.position?.x;
    if (ax !== undefined && bx !== undefined && ax !== bx) return ax - bx;
    return (indexMap.get(a.id) ?? 0) - (indexMap.get(b.id) ?? 0);
  });

  const state = new Map<string, 'visiting' | 'done'>();
  const loopIds = new Set<string>();

  const dfs = (nodeId: string) => {
    state.set(nodeId, 'visiting');
    for (const edge of out.get(nodeId) ?? []) {
      if (edge.from === edge.to) {
        loopIds.add(edge.id);
        continue;
      }
      const nextState = state.get(edge.to);
      if (nextState === 'visiting') {
        loopIds.add(edge.id);
      } else if (nextState === undefined) {
        dfs(edge.to);
      }
    }
    state.set(nodeId, 'done');
  };

  for (const s of starts) {
    if (!state.has(s.id)) dfs(s.id);
  }
  return loopIds;
}

/**
 * Zero-dependency layered Sugiyama-style auto-layout snapping coordinates to a 16px grid.
 */
export function computeAutoLayout(
  steps: readonly Pick<FlowGraphStep, 'id' | 'position'>[],
  edges: readonly FlowEdge[],
): Map<string, FlowPoint> {
  const result = new Map<string, FlowPoint>();
  if (steps.length === 0) return result;

  const loops = detectLoopEdges(steps, edges);
  const forward = edges.filter((e) => !loops.has(e.id));
  const stepIds = new Set(steps.map((s) => s.id));
  const incoming = new Map<string, string[]>();
  const outgoing = new Map<string, string[]>();
  for (const s of steps) {
    incoming.set(s.id, []);
    outgoing.set(s.id, []);
  }
  for (const e of forward) {
    if (!stepIds.has(e.from) || !stepIds.has(e.to)) continue;
    outgoing.get(e.from)!.push(e.to);
    incoming.get(e.to)!.push(e.from);
  }

  // Assign topological layers (longest path from roots).
  const layer = new Map<string, number>();
  const inCount = new Map<string, number>();
  for (const s of steps) inCount.set(s.id, incoming.get(s.id)!.length);
  const queue = steps.filter((s) => (inCount.get(s.id) ?? 0) === 0).map((s) => s.id);
  for (const id of queue) layer.set(id, 0);

  while (queue.length > 0) {
    const id = queue.shift()!;
    const curLayer = layer.get(id) ?? 0;
    for (const nextId of outgoing.get(id) ?? []) {
      layer.set(nextId, Math.max(layer.get(nextId) ?? 0, curLayer + 1));
      const rem = (inCount.get(nextId) ?? 1) - 1;
      inCount.set(nextId, rem);
      if (rem === 0) queue.push(nextId);
    }
  }
  for (const s of steps) {
    if (!layer.has(s.id)) layer.set(s.id, 0);
  }

  const columns = new Map<number, string[]>();
  for (const s of steps) {
    const col = layer.get(s.id) ?? 0;
    const list = columns.get(col) ?? [];
    list.push(s.id);
    columns.set(col, list);
  }

  const maxCol = Math.max(...columns.keys());
  // Barycenter ordering sweep to minimize edge crossings.
  const rowIndex = new Map<string, number>();
  for (let col = 0; col <= maxCol; col++) {
    const ids = columns.get(col) ?? [];
    ids.forEach((id, idx) => rowIndex.set(id, idx));
  }
  for (let pass = 0; pass < 3; pass++) {
    for (let col = 1; col <= maxCol; col++) {
      const ids = columns.get(col) ?? [];
      ids.sort((a, b) => {
        const pa = incoming.get(a) ?? [];
        const pb = incoming.get(b) ?? [];
        const ma = pa.length ? pa.reduce((s, p) => s + (rowIndex.get(p) ?? 0), 0) / pa.length : (rowIndex.get(a) ?? 0);
        const mb = pb.length ? pb.reduce((s, p) => s + (rowIndex.get(p) ?? 0), 0) / pb.length : (rowIndex.get(b) ?? 0);
        return ma - mb;
      });
      ids.forEach((id, idx) => rowIndex.set(id, idx));
    }
  }

  const maxRows = Math.max(...[...columns.values()].map((c) => c.length));
  const totalHeight = maxRows * FLOW_NODE_HEIGHT + Math.max(0, maxRows - 1) * LAYOUT_ROW_GAP;
  const snap16 = (v: number) => Math.round(v / 16) * 16;

  for (let col = 0; col <= maxCol; col++) {
    const ids = columns.get(col) ?? [];
    const colHeight = ids.length * FLOW_NODE_HEIGHT + Math.max(0, ids.length - 1) * LAYOUT_ROW_GAP;
    const startY = LAYOUT_ORIGIN_Y + Math.max(0, (totalHeight - colHeight) / 2);
    const x = snap16(LAYOUT_ORIGIN_X + col * (FLOW_NODE_WIDTH + LAYOUT_COL_GAP));
    ids.forEach((id, idx) => {
      const y = snap16(startY + idx * (FLOW_NODE_HEIGHT + LAYOUT_ROW_GAP));
      result.set(id, { x, y });
    });
  }
  return result;
}

export function resolveFlowGraph<T extends FlowGraphStep>(
  steps: readonly T[],
  explicitEdges?: readonly FlowEdge[],
): { steps: T[]; edges: FlowEdge[]; loopEdgeIds: Set<string> } {
  const edges = explicitEdges !== undefined ? [...explicitEdges] : deriveEdgesFromSteps(steps);
  const needsLayout = steps.some(
    (s) => !s.position || !Number.isFinite(s.position.x) || !Number.isFinite(s.position.y),
  );
  const autoPositions = needsLayout ? computeAutoLayout(steps, edges) : null;
  const positioned = steps.map((s) => {
    if (s.position && Number.isFinite(s.position.x) && Number.isFinite(s.position.y)) return s;
    const pos = autoPositions?.get(s.id) ?? { x: LAYOUT_ORIGIN_X, y: LAYOUT_ORIGIN_Y };
    return { ...s, position: pos };
  });
  return {
    steps: positioned,
    edges,
    loopEdgeIds: detectLoopEdges(positioned, edges),
  };
}

/**
 * Determines whether a Flow should execute via the host DAG step walker rather
 * than the legacy single-turn Flow prompt.
 */
export function shouldUseDagExecution(flow: {
  executionMode?: FlowExecutionMode;
  steps: readonly FlowGraphStep[];
  edges?: readonly FlowEdge[];
}): boolean {
  if (flow.executionMode === 'dag') return true;
  if (flow.steps.some((s) => s.kind === 'map')) return true;
  if (flow.executionMode === 'single_turn') return false;
  if (Array.isArray(flow.edges) && flow.edges.length > 0) return true;
  if (flow.steps.some((s) => Boolean(s.answerSpec && s.answerSpec.trim()))) return true;
  return false;
}

// ---------------------------------------------------------------------------
// 4. Atomic Incremental Graph Ops (`flows.applyOps` & `update_flow(ops)`)
// ---------------------------------------------------------------------------

export type FlowGraphOp =
  | {
      op: 'add';
      ref?: string;
      id?: string;
      kind?: FlowStepKindShared;
      title?: string;
      instruction: string;
      required?: boolean;
      targetBotId?: string;
      targetFlowId?: string;
      toolName?: string;
      repeatable?: boolean;
      conditionExpr?: string;
      approvalPrompt?: string;
      answerSpec?: string;
      maxIterations?: number;
      mapSource?: FlowMapSource;
      mapConcurrency?: number;
      mapMaxItems?: number;
      mapErrorPolicy?: FlowMapErrorPolicy;
      mapItemRetries?: number;
      mapOutputKey?: string;
      position?: FlowPoint;
    }
  | {
      op: 'update';
      stepId: string;
      patch: Partial<Omit<FlowGraphStep, 'id'>>;
    }
  | {
      op: 'move';
      stepId: string;
      position: FlowPoint;
    }
  | {
      op: 'remove';
      stepId: string;
    }
  | {
      op: 'connect';
      from: string;
      to: string;
      branch?: FlowBranch;
    }
  | {
      op: 'disconnect';
      edgeId?: string;
      from?: string;
      to?: string;
      branch?: FlowBranch;
    }
  | {
      op: 'tidy';
    };

export function applyFlowGraphOps<T extends FlowGraphStep>(
  currentSteps: readonly T[],
  currentEdges: readonly FlowEdge[] | undefined,
  ops: readonly FlowGraphOp[],
): { steps: T[]; edges: FlowEdge[] } {
  let steps: T[] = currentSteps.map((s) => ({ ...s }));
  let edges: FlowEdge[] =
    currentEdges !== undefined ? currentEdges.map((e) => ({ ...e })) : deriveEdgesFromSteps(steps);
  const refs = new Map<string, string>();
  const resolveRef = (idOrRef: string): string => refs.get(idOrRef) ?? idOrRef;

  let seq = steps.length + 1;
  const nextStepId = () => {
    const used = new Set(steps.map((s) => s.id));
    while (used.has(`step_${seq}`)) seq++;
    return `step_${seq++}`;
  };

  for (const op of ops) {
    if (op.op === 'add') {
      const id = op.id?.trim() || nextStepId();
      if (steps.some((s) => s.id === id)) {
        throw new Error(`DUPLICATE_FLOW_STEP:${id}`);
      }
      if (op.ref) refs.set(op.ref, id);
      const added = {
        id,
        ...(op.title ? { title: op.title } : {}),
        instruction: op.instruction,
        required: op.required !== false,
        kind: op.kind ?? 'instruction',
        ...(op.targetBotId ? { targetBotId: op.targetBotId } : {}),
        ...(op.targetFlowId ? { targetFlowId: op.targetFlowId } : {}),
        ...(op.toolName ? { toolName: op.toolName } : {}),
        ...(op.repeatable === true ? { repeatable: true } : {}),
        ...(op.conditionExpr ? { conditionExpr: op.conditionExpr } : {}),
        ...(op.approvalPrompt ? { approvalPrompt: op.approvalPrompt } : {}),
        ...(op.answerSpec ? { answerSpec: op.answerSpec } : {}),
        ...(op.maxIterations !== undefined ? { maxIterations: op.maxIterations } : {}),
        ...(op.mapSource ? { mapSource: op.mapSource } : {}),
        ...(op.mapConcurrency !== undefined ? { mapConcurrency: op.mapConcurrency } : {}),
        ...(op.mapMaxItems !== undefined ? { mapMaxItems: op.mapMaxItems } : {}),
        ...(op.mapErrorPolicy ? { mapErrorPolicy: op.mapErrorPolicy } : {}),
        ...(op.mapItemRetries !== undefined ? { mapItemRetries: op.mapItemRetries } : {}),
        ...(op.mapOutputKey ? { mapOutputKey: op.mapOutputKey } : {}),
        ...(op.position ? { position: { x: Math.round(op.position.x), y: Math.round(op.position.y) } } : {}),
      } as T;
      steps.push(added);
    } else if (op.op === 'update') {
      const targetId = resolveRef(op.stepId);
      const idx = steps.findIndex((s) => s.id === targetId);
      if (idx < 0) throw new Error(`FLOW_STEP_NOT_FOUND:${targetId}`);
      const ALLOWED_STEP_PATCH_KEYS = new Set([
        'title',
        'instruction',
        'required',
        'kind',
        'targetBotId',
        'targetFlowId',
        'toolName',
        'repeatable',
        'conditionExpr',
        'onTrueStepId',
        'onFalseStepId',
        'approvalPrompt',
        'answerSpec',
        'maxIterations',
        'mapSource',
        'mapConcurrency',
        'mapMaxItems',
        'mapErrorPolicy',
        'mapItemRetries',
        'mapOutputKey',
        'position',
      ]);
      const next = { ...steps[idx]! };
      for (const [k, v] of Object.entries(op.patch)) {
        if (!ALLOWED_STEP_PATCH_KEYS.has(k)) {
          throw new Error(`INVALID_FLOW_PATCH_KEY:${k}`);
        }
        if (v === undefined || v === null || v === '') {
          if (k !== 'instruction' && k !== 'required' && k !== 'kind') {
            delete (next as Record<string, unknown>)[k];
          }
        } else {
          (next as Record<string, unknown>)[k] = v;
        }
      }
      steps[idx] = next;
    } else if (op.op === 'move') {
      const targetId = resolveRef(op.stepId);
      const idx = steps.findIndex((s) => s.id === targetId);
      if (idx < 0) throw new Error(`FLOW_STEP_NOT_FOUND:${targetId}`);
      steps[idx] = {
        ...steps[idx]!,
        position: { x: Math.round(op.position.x), y: Math.round(op.position.y) },
      };
    } else if (op.op === 'remove') {
      const targetId = resolveRef(op.stepId);
      if (steps.length <= 1) throw new Error('FLOW_REQUIRES_AT_LEAST_ONE_STEP');
      steps = steps.filter((s) => s.id !== targetId);
      edges = edges.filter((e) => e.from !== targetId && e.to !== targetId);
    } else if (op.op === 'connect') {
      const from = resolveRef(op.from);
      const to = resolveRef(op.to);
      if (from === to) throw new Error(`FLOW_SELF_EDGE:${from}`);
      if (!steps.some((s) => s.id === from)) throw new Error(`FLOW_STEP_NOT_FOUND:${from}`);
      if (!steps.some((s) => s.id === to)) throw new Error(`FLOW_STEP_NOT_FOUND:${to}`);
      const branch = op.branch;
      // Avoid duplicate identical edge
      const exists = edges.some(
        (e) => e.from === from && e.to === to && (e.branch ?? undefined) === (branch ?? undefined),
      );
      if (!exists) {
        // For condition/approval branches, replace any existing edge on the same (from, branch) port
        if (branch) {
          edges = edges.filter((e) => !(e.from === from && e.branch === branch));
        }
        edges.push({ id: makeEdgeId(from, to, branch), from, to, ...(branch ? { branch } : {}) });
      }
    } else if (op.op === 'disconnect') {
      if (op.edgeId) {
        edges = edges.filter((e) => e.id !== op.edgeId);
      } else if (op.from && op.to) {
        const from = resolveRef(op.from);
        const to = resolveRef(op.to);
        edges = edges.filter((e) => !(e.from === from && e.to === to && (!op.branch || e.branch === op.branch)));
      }
    } else if (op.op === 'tidy') {
      const layout = computeAutoLayout(steps, edges);
      steps = steps.map((s) => ({ ...s, position: layout.get(s.id) ?? s.position }));
    }
  }

  // Ensure every node has coordinates and condition branch fields stay synchronized.
  const layout = computeAutoLayout(steps, edges);
  steps = steps.map((s) =>
    s.position ? s : { ...s, position: layout.get(s.id) ?? { x: LAYOUT_ORIGIN_X, y: LAYOUT_ORIGIN_Y } },
  );
  steps = syncConditionTargetsFromEdges(steps, edges);
  return { steps, edges };
}
