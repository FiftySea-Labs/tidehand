import { HostError, type Data } from '../../shared/host';
import { digest, object } from './common';

const MAX_TOOL_SCHEMA_DEPTH = 32;
const MAX_ARRAY_VALIDATION_ITEMS = 2_000;
const MAX_VALIDATION_STEPS = 10_000;
const MAX_COLLECTED_VIOLATIONS = 8;
const MAX_HINT_ADDITIONAL_ISSUES = 5;
const MAX_HINT_CHARS = 320;

type ValidationBudget = { remaining: number };

function resolveLocalPointer(root: Data, ref: string): unknown {
  if (ref === '#') return root;
  if (!ref.startsWith('#/')) return undefined;
  const segments = ref
    .slice(2)
    .split('/')
    .map((segment) => segment.replace(/~1/g, '/').replace(/~0/g, '~'));
  let current: unknown = root;
  for (const segment of segments) {
    if (!current || typeof current !== 'object') return undefined;
    if (Array.isArray(current)) {
      const idx = Number(segment);
      if (!Number.isInteger(idx) || idx < 0 || idx >= current.length) return undefined;
      current = current[idx];
    } else {
      const record = current as Data;
      if (!Object.hasOwn(record, segment)) return undefined;
      current = record[segment];
    }
  }
  return current;
}

function matchesPrimitiveType(value: unknown, expected: string): boolean {
  switch (expected) {
    case 'object':
      return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
    case 'array':
      return Array.isArray(value);
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'null':
      return value === null;
    default:
      return true;
  }
}

function isMultipleOf(value: number, divisor: number): boolean {
  if (!Number.isFinite(divisor) || divisor <= 0) return true;
  const quotient = value / divisor;
  return Math.abs(quotient - Math.round(quotient)) <= 1e-9;
}

type ValidationIssue = { path: string; reason: string };

type ValidationObjectScope = {
  path: string;
  requiredKeys: string[];
  missingRequired: string[];
  allowedKeys: string[];
  receivedKeys: string[];
};

type ValidationFailure = {
  path: string;
  reason: string;
  issues?: ValidationIssue[];
  scope?: ValidationObjectScope;
};

function parentScopePathOf(issuePath: string): string {
  if (!issuePath) return '';
  const withoutTrailingIndex = issuePath.replace(/\[\d+\]$/u, '');
  const lastDot = withoutTrailingIndex.lastIndexOf('.');
  return lastDot > 0 ? withoutTrailingIndex.slice(0, lastDot) : '';
}

function adoptScope(tracker: ValidationFailure, incoming: ValidationObjectScope): void {
  if (!tracker.scope) {
    tracker.scope = incoming;
    return;
  }
  if (tracker.scope.path === incoming.path) {
    tracker.scope = {
      path: tracker.scope.path,
      requiredKeys: [...new Set([...tracker.scope.requiredKeys, ...incoming.requiredKeys])],
      missingRequired: [...new Set([...tracker.scope.missingRequired, ...incoming.missingRequired])],
      allowedKeys: [...new Set([...tracker.scope.allowedKeys, ...incoming.allowedKeys])].slice(0, 20),
      receivedKeys: tracker.scope.receivedKeys,
    };
    return;
  }
  const primaryParent = parentScopePathOf(tracker.path);
  const currentMatchesPrimary = tracker.scope.path === primaryParent;
  const incomingMatchesPrimary = incoming.path === primaryParent;
  if (incomingMatchesPrimary && !currentMatchesPrimary) {
    tracker.scope = incoming;
  } else if (!currentMatchesPrimary && !incomingMatchesPrimary && incoming.path.length > tracker.scope.path.length) {
    tracker.scope = incoming;
  }
}

function fail(tracker: ValidationFailure | undefined, path: string, reason: string): false {
  if (tracker) {
    if (!tracker.reason) {
      tracker.path = path;
      tracker.reason = reason;
    }
    if (!tracker.issues) tracker.issues = [];
    if (
      tracker.issues.length < MAX_COLLECTED_VIOLATIONS &&
      !tracker.issues.some((item) => item.path === path && item.reason === reason)
    ) {
      tracker.issues.push({ path, reason });
    }
  }
  return false;
}

function recordObjectScope(tracker: ValidationFailure | undefined, path: string, schema: Data, input: Data): void {
  if (!tracker) return;
  const requiredKeys = Array.isArray(schema.required)
    ? schema.required.filter((k): k is string => typeof k === 'string')
    : [];
  const allowedKeys =
    schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)
      ? Object.keys(schema.properties as Data).slice(0, 20)
      : [];
  if (requiredKeys.length === 0 && allowedKeys.length === 0) return;
  const missingRequired = requiredKeys.filter((k) => !Object.hasOwn(input, k));
  const receivedKeys = Object.keys(input).slice(0, 20);
  adoptScope(tracker, { path, requiredKeys, missingRequired, allowedKeys, receivedKeys });
}

function mergeValidationFailure(target: ValidationFailure, source: ValidationFailure, fallbackPath: string): void {
  const issues =
    source.issues && source.issues.length > 0
      ? source.issues
      : source.reason
        ? [{ path: source.path || fallbackPath, reason: source.reason }]
        : [];
  for (const issue of issues) {
    fail(target, issue.path || fallbackPath, issue.reason);
  }
  if (source.scope) {
    adoptScope(target, source.scope);
  }
}

function childPath(base: string, segment: string): string {
  return base ? `${base}.${segment}` : segment;
}

// Match strict RFC 8259 JSON number grammar so leading-zero codes (e.g. "007") or phone numbers ("+86...") are never coerced.
const STRICT_INTEGER_RE = /^-?(?:0|[1-9]\d*)$/;
const STRICT_NUMBER_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

function resolveSchemaObject(shape: unknown, root: Data, activeRefs: ReadonlySet<string>): Data | undefined {
  let current: unknown = shape;
  const seen = new Set(activeRefs);
  for (let hops = 0; hops < MAX_TOOL_SCHEMA_DEPTH; hops += 1) {
    if (!current || typeof current !== 'object' || Array.isArray(current)) return undefined;
    const rec = current as Data;
    if (typeof rec.$ref !== 'string' || seen.has(rec.$ref)) return rec;
    seen.add(rec.$ref);
    current = resolveLocalPointer(root, rec.$ref);
  }
  return undefined;
}

function collectBranchDiscriminators(
  branchShape: unknown,
  root: Data,
  activeRefs: ReadonlySet<string>,
  depth: number,
  out: Map<string, unknown[]>,
): void {
  if (depth > MAX_TOOL_SCHEMA_DEPTH) return;
  const branch = resolveSchemaObject(branchShape, root, activeRefs);
  if (!branch) return;

  if (Array.isArray(branch.allOf)) {
    for (const sub of branch.allOf) {
      collectBranchDiscriminators(sub, root, activeRefs, depth + 1, out);
    }
  }

  const props =
    branch.properties && typeof branch.properties === 'object' && !Array.isArray(branch.properties)
      ? (branch.properties as Data)
      : undefined;
  if (!props) return;

  for (const [key, rawProp] of Object.entries(props)) {
    const propSchema = resolveSchemaObject(rawProp, root, activeRefs);
    if (!propSchema) continue;
    if (Object.hasOwn(propSchema, 'const')) {
      const list = out.get(key) ?? [];
      list.push(propSchema.const);
      out.set(key, list);
    } else if (Array.isArray(propSchema.enum) && propSchema.enum.length === 1) {
      const list = out.get(key) ?? [];
      list.push(propSchema.enum[0]);
      out.set(key, list);
    }
  }
}

/**
 * Detects when an input object supplied a shared union discriminator key (such as `mode: "row"`)
 * whose value matches NONE of the union's branches, so validation reports the typo'd discriminator
 * field directly instead of picking an unrelated branch's missing required fields.
 */
function findSharedDiscriminatorMismatch(
  value: unknown,
  branches: readonly unknown[],
  root: Data,
  activeRefs: ReadonlySet<string>,
  path: string,
): ValidationFailure | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const input = value as Data;

  const branchMaps: Array<Map<string, unknown[]>> = [];
  for (const branch of branches) {
    const m = new Map<string, unknown[]>();
    collectBranchDiscriminators(branch, root, activeRefs, 0, m);
    if (m.size > 0) branchMaps.push(m);
  }
  if (branchMaps.length < 2) return undefined;

  const candidateKeys = new Set<string>();
  for (const m of branchMaps) {
    for (const key of m.keys()) candidateKeys.add(key);
  }

  for (const key of candidateKeys) {
    if (!Object.hasOwn(input, key)) continue;
    let declaringCount = 0;
    let matchedAny = false;
    const actualDigest = digest(input[key]);
    for (const m of branchMaps) {
      const expectedValues = m.get(key);
      if (!expectedValues) continue;
      declaringCount += 1;
      if (expectedValues.some((expected) => digest(expected) === actualDigest)) {
        matchedAny = true;
        break;
      }
    }
    if (declaringCount >= 2 && !matchedAny) {
      return {
        path: childPath(path, key),
        reason: 'Value is not in the allowed enum list',
      };
    }
  }
  return undefined;
}

/**
 * Scores how closely an input object matches a candidate `anyOf`/`oneOf` branch (including
 * nested `allOf` / `$ref` compositions) so failed union validation reports the offending field
 * from the intended variant (e.g. `data.limit` under `mode: "rows"`).
 */
function scoreUnionBranch(
  value: unknown,
  branchShape: unknown,
  root: Data,
  activeRefs: ReadonlySet<string>,
  depth = 0,
): number {
  if (depth > MAX_TOOL_SCHEMA_DEPTH) return 0;
  const branch = resolveSchemaObject(branchShape, root, activeRefs);
  if (!branch) return 0;

  const isPlainObj = Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  if (!isPlainObj) {
    if (typeof branch.type === 'string') return matchesPrimitiveType(value, branch.type) ? 10 : -50;
    if (Array.isArray(branch.type)) {
      return branch.type.some((t) => typeof t === 'string' && matchesPrimitiveType(value, t)) ? 10 : -50;
    }
    return 0;
  }

  if (typeof branch.type === 'string' && branch.type !== 'object') return -100;
  if (Array.isArray(branch.type) && !branch.type.includes('object')) return -100;

  const input = value as Data;
  let score = 0;

  if (Array.isArray(branch.allOf)) {
    for (const sub of branch.allOf) {
      score += scoreUnionBranch(value, sub, root, activeRefs, depth + 1);
    }
  }

  const props =
    branch.properties && typeof branch.properties === 'object' && !Array.isArray(branch.properties)
      ? (branch.properties as Data)
      : undefined;

  if (props) {
    for (const [key, rawProp] of Object.entries(props)) {
      const propSchema = resolveSchemaObject(rawProp, root, activeRefs);
      const hasDiscriminator =
        propSchema !== undefined &&
        (Object.hasOwn(propSchema, 'const') || (Array.isArray(propSchema.enum) && propSchema.enum.length === 1));
      if (hasDiscriminator && propSchema) {
        const expected = Object.hasOwn(propSchema, 'const') ? propSchema.const : (propSchema.enum as unknown[])[0];
        if (Object.hasOwn(input, key)) {
          score += digest(input[key]) === digest(expected) ? 100 : -50;
        } else {
          score -= 5;
        }
      } else if (Object.hasOwn(input, key)) {
        score += 5;
      }
    }
  }

  if (Array.isArray(branch.required)) {
    for (const reqKey of branch.required) {
      if (typeof reqKey === 'string' && Object.hasOwn(input, reqKey)) {
        score += 2;
      }
    }
  }

  return score;
}

function diagnoseUnionFailure(
  value: unknown,
  branches: readonly unknown[],
  root: Data,
  depth: number,
  activeRefs: Set<string>,
  path: string,
  tracker: ValidationFailure | undefined,
  fallbackReason: string,
): false {
  if (!tracker || (tracker.issues?.length ?? 0) >= MAX_COLLECTED_VIOLATIONS) {
    return fail(tracker, path, fallbackReason);
  }

  const discriminatorMismatch = findSharedDiscriminatorMismatch(value, branches, root, activeRefs, path);
  if (discriminatorMismatch) {
    return fail(tracker, discriminatorMismatch.path, discriminatorMismatch.reason);
  }

  // Score candidate branches before running multi-issue diagnostics so non-matching
  // branches never burn the main validation step budget.
  const scored = branches
    .map((branch, idx) => ({ branch, idx, score: scoreUnionBranch(value, branch, root, activeRefs) }))
    .filter((entry) => entry.score >= 0)
    .sort((a, b) => b.score - a.score || a.idx - b.idx);

  if (scored.length === 0) {
    return fail(tracker, path, fallbackReason);
  }

  const topScore = scored[0]!.score;
  const contenders = scored.filter((entry) => entry.score === topScore).slice(0, 2);
  let best: { score: number; pathLen: number; failure: ValidationFailure } | undefined;
  for (const { branch, score } of contenders) {
    const branchTracker: ValidationFailure = { path: '', reason: '' };
    const diagBudget: ValidationBudget = { remaining: MAX_VALIDATION_STEPS };
    validateNode(value, branch, root, depth + 1, activeRefs, path, branchTracker, diagBudget);
    if (!branchTracker.reason) continue;
    const pathLen = branchTracker.path.length;
    if (!best || score > best.score || (score === best.score && pathLen > best.pathLen)) {
      best = { score, pathLen, failure: branchTracker };
    }
  }

  // Never report a negative-score branch's required/child error (all variants rejected the shape).
  if (best && (best.score > 0 || (best.score >= 0 && best.failure.path.length > path.length))) {
    mergeValidationFailure(tracker, best.failure, path);
    return false;
  }
  return fail(tracker, path, fallbackReason);
}

function validateNode(
  value: unknown,
  shape: unknown,
  root: Data,
  depth: number,
  activeRefs: Set<string>,
  path = '',
  tracker?: ValidationFailure,
  budget: ValidationBudget = { remaining: MAX_VALIDATION_STEPS },
): boolean {
  if (depth > MAX_TOOL_SCHEMA_DEPTH) return true;
  if (budget.remaining <= 0) return true;
  budget.remaining -= 1;
  if (shape === true) return true;
  if (shape === false) return fail(tracker, path, 'Property or value is not allowed by schema');
  if (!shape || typeof shape !== 'object' || Array.isArray(shape)) return true;

  const schema = shape as Data;

  // Resolve internal JSON Pointer $ref with cycle guard for recursive schemas (e.g. Notion blocks).
  if (typeof schema.$ref === 'string') {
    const ref = schema.$ref;
    if (!activeRefs.has(ref)) {
      const target = resolveLocalPointer(root, ref);
      if (target !== undefined) {
        const nextRefs = new Set(activeRefs);
        nextRefs.add(ref);
        if (!validateNode(value, target, root, depth + 1, nextRefs, path, tracker, budget)) return false;
      }
    }
  }

  // OpenAPI / JSON Schema nullable support.
  if (schema.nullable === true && value === null) {
    return true;
  }

  if (Array.isArray(schema.enum)) {
    const valueDigest = digest(value);
    if (!schema.enum.some((entry) => digest(entry) === valueDigest)) {
      return fail(tracker, path, 'Value is not in the allowed enum list');
    }
  }

  if (Object.hasOwn(schema, 'const')) {
    if (digest(schema.const) !== digest(value)) {
      return fail(tracker, path, 'Value does not match required constant');
    }
  }

  // Combinators: allOf / anyOf / oneOf / not / if-then-else.
  if (Array.isArray(schema.allOf)) {
    const collectAll = Boolean(tracker);
    let allOfValid = true;
    for (const branch of schema.allOf) {
      if (!validateNode(value, branch, root, depth + 1, activeRefs, path, tracker, budget)) {
        allOfValid = false;
        if (!collectAll || (tracker?.issues?.length ?? 0) >= MAX_COLLECTED_VIOLATIONS) return false;
      }
    }
    if (!allOfValid) return false;
  }
  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
    // Pass 1: pure boolean fast-fail matching without multi-issue collection so non-matching
    // branches short-circuit immediately and cannot exhaust the shared step budget.
    let matched = false;
    for (const branch of schema.anyOf) {
      if (validateNode(value, branch, root, depth + 1, activeRefs, path, undefined, budget)) {
        matched = true;
        break;
      }
    }
    if (!matched) {
      // Pass 2: collect rich multi-issue diagnostics only for the winning branch.
      return diagnoseUnionFailure(
        value,
        schema.anyOf,
        root,
        depth,
        activeRefs,
        path,
        tracker,
        'Value did not match any allowed schema variant',
      );
    }
  }
  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    let matches = 0;
    for (const branch of schema.oneOf) {
      if (validateNode(value, branch, root, depth + 1, activeRefs, path, undefined, budget)) {
        matches++;
      }
    }
    if (matches === 0) {
      return diagnoseUnionFailure(
        value,
        schema.oneOf,
        root,
        depth,
        activeRefs,
        path,
        tracker,
        'Value must match exactly one schema variant',
      );
    }
    if (matches !== 1) return fail(tracker, path, 'Value must match exactly one schema variant');
  }
  if (schema.not !== undefined) {
    if (validateNode(value, schema.not, root, depth + 1, activeRefs, path, undefined, budget)) {
      return fail(tracker, path, 'Value matched a disallowed schema');
    }
  }
  if (schema.if !== undefined) {
    const matchedIf = validateNode(value, schema.if, root, depth + 1, activeRefs, path, undefined, budget);
    if (matchedIf && schema.then !== undefined) {
      if (!validateNode(value, schema.then, root, depth + 1, activeRefs, path, tracker, budget)) return false;
    } else if (!matchedIf && schema.else !== undefined) {
      if (!validateNode(value, schema.else, root, depth + 1, activeRefs, path, tracker, budget)) return false;
    }
  }

  // Type validation (single type or union type array such as ["string", "null"]).
  if (typeof schema.type === 'string') {
    if (!matchesPrimitiveType(value, schema.type)) {
      const actual = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
      return fail(tracker, path, `Expected ${schema.type} (received ${actual})`);
    }
  } else if (Array.isArray(schema.type)) {
    const allowed = schema.type.filter((item): item is string => typeof item === 'string');
    if (allowed.length > 0 && !allowed.some((expected) => matchesPrimitiveType(value, expected))) {
      const actual = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value;
      return fail(tracker, path, `Expected ${allowed.join(' | ')} (received ${actual})`);
    }
  }

  // Object constraints (apply whenever value is a plain object).
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const input = value as Data;
    const keys = Object.keys(input);
    const collectAll = Boolean(tracker);
    let objectValid = true;
    const reachedCap = () => (tracker?.issues?.length ?? 0) >= MAX_COLLECTED_VIOLATIONS;

    if (typeof schema.minProperties === 'number' && keys.length < schema.minProperties) {
      fail(tracker, path, `Expected at least ${schema.minProperties} properties`);
      objectValid = false;
      if (!collectAll || reachedCap()) {
        recordObjectScope(tracker, path, schema, input);
        return false;
      }
    }
    if (typeof schema.maxProperties === 'number' && keys.length > schema.maxProperties) {
      fail(tracker, path, `Expected at most ${schema.maxProperties} properties`);
      objectValid = false;
      if (!collectAll || reachedCap()) {
        recordObjectScope(tracker, path, schema, input);
        return false;
      }
    }
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (typeof reqKey !== 'string' || !Object.hasOwn(input, reqKey)) {
          fail(tracker, childPath(path, String(reqKey)), `Missing required property "${String(reqKey)}"`);
          objectValid = false;
          if (!collectAll || reachedCap()) {
            recordObjectScope(tracker, path, schema, input);
            return false;
          }
        }
      }
    }
    const props =
      schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)
        ? (schema.properties as Data)
        : undefined;
    const patternProps =
      schema.patternProperties &&
      typeof schema.patternProperties === 'object' &&
      !Array.isArray(schema.patternProperties)
        ? Object.entries(schema.patternProperties as Data)
        : undefined;

    for (const [key, item] of Object.entries(input)) {
      const nextPath = childPath(path, key);
      if (schema.propertyNames !== undefined) {
        if (!validateNode(key, schema.propertyNames, root, depth + 1, activeRefs, nextPath, tracker, budget)) {
          objectValid = false;
          if (!collectAll || reachedCap()) break;
        }
      }
      let matchedProperty = false;
      if (props && Object.hasOwn(props, key)) {
        matchedProperty = true;
        if (!validateNode(item, props[key], root, depth + 1, activeRefs, nextPath, tracker, budget)) {
          objectValid = false;
          if (!collectAll || reachedCap()) break;
        }
      }
      if (patternProps) {
        for (const [pattern, patternSchema] of patternProps) {
          try {
            if (new RegExp(pattern, 'u').test(key)) {
              matchedProperty = true;
              if (!validateNode(item, patternSchema, root, depth + 1, activeRefs, nextPath, tracker, budget)) {
                objectValid = false;
                if (!collectAll || reachedCap()) break;
              }
            }
          } catch {
            // Skip invalid regex patterns from upstream servers.
          }
        }
        if (!objectValid && (!collectAll || reachedCap())) break;
      }
      if (!matchedProperty && schema.additionalProperties !== undefined) {
        if (!validateNode(item, schema.additionalProperties, root, depth + 1, activeRefs, nextPath, tracker, budget)) {
          objectValid = false;
          if (!collectAll || reachedCap()) break;
        }
      }
    }
    if (!objectValid) {
      recordObjectScope(tracker, path, schema, input);
      return false;
    }
  }

  // Array constraints.
  if (Array.isArray(value)) {
    if (value.length > MAX_ARRAY_VALIDATION_ITEMS) {
      return fail(tracker, path, `Array exceeds maximum length of ${MAX_ARRAY_VALIDATION_ITEMS}`);
    }
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      return fail(tracker, path, `Expected at least ${schema.minItems} items`);
    }
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      return fail(tracker, path, `Expected at most ${schema.maxItems} items`);
    }
    if (schema.uniqueItems === true) {
      const seen = new Set<string>();
      for (const item of value) {
        const key = digest(item);
        if (seen.has(key)) return fail(tracker, path, 'Array items must be unique');
        seen.add(key);
      }
    }
    const prefixItems = Array.isArray(schema.prefixItems) ? schema.prefixItems : undefined;
    if (prefixItems) {
      for (let i = 0; i < Math.min(value.length, prefixItems.length); i++) {
        if (!validateNode(value[i], prefixItems[i], root, depth + 1, activeRefs, `${path}[${i}]`, tracker, budget))
          return false;
      }
    }
    if (schema.items !== undefined) {
      if (Array.isArray(schema.items)) {
        for (let i = 0; i < Math.min(value.length, schema.items.length); i++) {
          if (!validateNode(value[i], schema.items[i], root, depth + 1, activeRefs, `${path}[${i}]`, tracker, budget))
            return false;
        }
      } else {
        const startIndex = prefixItems ? prefixItems.length : 0;
        for (let i = startIndex; i < value.length; i++) {
          if (!validateNode(value[i], schema.items, root, depth + 1, activeRefs, `${path}[${i}]`, tracker, budget))
            return false;
        }
      }
    }
  }

  // String constraints.
  if (typeof value === 'string') {
    const length = Array.from(value).length;
    if (typeof schema.minLength === 'number' && length < schema.minLength) {
      return fail(tracker, path, `Must be at least ${schema.minLength} characters`);
    }
    if (typeof schema.maxLength === 'number' && length > schema.maxLength) {
      return fail(tracker, path, `Must be at most ${schema.maxLength} characters`);
    }
    if (typeof schema.pattern === 'string') {
      try {
        if (!new RegExp(schema.pattern, 'u').test(value)) {
          return fail(tracker, path, 'Value does not match required format pattern');
        }
      } catch {
        // Ignore non-ECMAScript regex flavors from remote servers.
      }
    }
  }

  // Numeric constraints.
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (typeof schema.minimum === 'number') {
      if (schema.exclusiveMinimum === true ? value <= schema.minimum : value < schema.minimum) {
        return fail(tracker, path, `Value must be ${schema.exclusiveMinimum === true ? '>' : '>='} ${schema.minimum}`);
      }
    }
    if (typeof schema.maximum === 'number') {
      if (schema.exclusiveMaximum === true ? value >= schema.maximum : value > schema.maximum) {
        return fail(tracker, path, `Value must be ${schema.exclusiveMaximum === true ? '<' : '<='} ${schema.maximum}`);
      }
    }
    if (typeof schema.exclusiveMinimum === 'number' && value <= schema.exclusiveMinimum) {
      return fail(tracker, path, `Value must be > ${schema.exclusiveMinimum}`);
    }
    if (typeof schema.exclusiveMaximum === 'number' && value >= schema.exclusiveMaximum) {
      return fail(tracker, path, `Value must be < ${schema.exclusiveMaximum}`);
    }
    if (typeof schema.multipleOf === 'number' && !isMultipleOf(value, schema.multipleOf)) {
      return fail(tracker, path, `Value must be a multiple of ${schema.multipleOf}`);
    }
  }

  return true;
}

function tryCoerceScalarString(value: string, schema: Data): unknown {
  const allowedTypes =
    typeof schema.type === 'string'
      ? [schema.type]
      : Array.isArray(schema.type)
        ? schema.type.filter((item): item is string => typeof item === 'string')
        : [];
  if (allowedTypes.length === 0 || allowedTypes.includes('string')) return value;

  const trimmed = value.trim();
  if (!trimmed) return value;

  let coerced: unknown;
  if (allowedTypes.includes('integer') && STRICT_INTEGER_RE.test(trimmed)) {
    const parsed = Number(trimmed);
    if (Number.isSafeInteger(parsed)) coerced = parsed;
  } else if (allowedTypes.includes('number') && STRICT_NUMBER_RE.test(trimmed)) {
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed)) coerced = parsed;
  } else if (allowedTypes.includes('boolean')) {
    if (trimmed === 'true') coerced = true;
    else if (trimmed === 'false') coerced = false;
  }

  if (coerced === undefined) return value;
  if (Array.isArray(schema.enum) && !schema.enum.some((entry) => digest(entry) === digest(coerced))) {
    return value;
  }
  if (Object.hasOwn(schema, 'const') && digest(schema.const) !== digest(coerced)) {
    return value;
  }
  return coerced;
}

function schemaAllowsString(shape: unknown, root: Data, activeRefs: ReadonlySet<string>): boolean {
  const resolved = resolveSchemaObject(shape, root, activeRefs);
  if (!resolved) return false;
  if (resolved.type === 'string') return true;
  if (Array.isArray(resolved.type) && resolved.type.includes('string')) return true;
  return false;
}

function coerceNode(
  value: unknown,
  shape: unknown,
  root: Data,
  depth: number,
  activeRefs: Set<string>,
  budget: ValidationBudget = { remaining: MAX_VALIDATION_STEPS },
): unknown {
  if (depth > MAX_TOOL_SCHEMA_DEPTH) return value;
  if (budget.remaining <= 0) return value;
  budget.remaining -= 1;
  if (!shape || typeof shape !== 'object' || Array.isArray(shape)) return value;

  const schema = shape as Data;
  let current = value;

  if (typeof schema.$ref === 'string') {
    const ref = schema.$ref;
    if (!activeRefs.has(ref)) {
      const target = resolveLocalPointer(root, ref);
      if (target !== undefined) {
        const nextRefs = new Set(activeRefs);
        nextRefs.add(ref);
        current = coerceNode(current, target, root, depth + 1, nextRefs, budget);
      }
    }
  }

  if (Array.isArray(schema.allOf)) {
    for (const branch of schema.allOf) {
      current = coerceNode(current, branch, root, depth + 1, activeRefs, budget);
    }
  }

  const parentAllowsString = schemaAllowsString(schema, root, activeRefs);

  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
    const skipScalarStringCoercion =
      typeof current === 'string' &&
      (parentAllowsString || schema.anyOf.some((branch) => schemaAllowsString(branch, root, activeRefs)));
    if (
      !skipScalarStringCoercion &&
      !schema.anyOf.some((branch) => validateNode(current, branch, root, depth + 1, activeRefs, '', undefined, budget))
    ) {
      const ranked = schema.anyOf
        .map((branch, idx) => ({ branch, idx, score: scoreUnionBranch(current, branch, root, activeRefs) }))
        .sort((a, b) => b.score - a.score || a.idx - b.idx);
      for (const { branch } of ranked) {
        const candidate = coerceNode(current, branch, root, depth + 1, activeRefs, budget);
        if (validateNode(candidate, branch, root, depth + 1, activeRefs, '', undefined, budget)) {
          current = candidate;
          break;
        }
      }
    }
  }

  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    const skipScalarStringCoercion =
      typeof current === 'string' &&
      (parentAllowsString || schema.oneOf.some((branch) => schemaAllowsString(branch, root, activeRefs)));
    if (!skipScalarStringCoercion) {
      let initialMatches = 0;
      for (const branch of schema.oneOf) {
        if (validateNode(current, branch, root, depth + 1, activeRefs, '', undefined, budget)) initialMatches += 1;
      }
      if (initialMatches === 0) {
        // Evaluate every branch and adopt coercion only if it produces a single unambiguous result.
        const uniqueValidCandidates = new Map<string, unknown>();
        for (const branch of schema.oneOf) {
          const candidate = coerceNode(current, branch, root, depth + 1, activeRefs, budget);
          let candidateMatches = 0;
          for (const checkBranch of schema.oneOf) {
            if (validateNode(candidate, checkBranch, root, depth + 1, activeRefs, '', undefined, budget)) {
              candidateMatches += 1;
            }
          }
          if (candidateMatches === 1) {
            uniqueValidCandidates.set(digest(candidate), candidate);
            if (uniqueValidCandidates.size > 1) break;
          }
        }
        if (uniqueValidCandidates.size === 1) {
          current = uniqueValidCandidates.values().next().value;
        }
      }
    }
  }

  if (typeof current === 'string') {
    return tryCoerceScalarString(current, schema);
  }

  if (current && typeof current === 'object' && !Array.isArray(current)) {
    const input = current as Data;
    const props =
      schema.properties && typeof schema.properties === 'object' && !Array.isArray(schema.properties)
        ? (schema.properties as Data)
        : undefined;
    const patternProps =
      schema.patternProperties &&
      typeof schema.patternProperties === 'object' &&
      !Array.isArray(schema.patternProperties)
        ? Object.entries(schema.patternProperties as Data)
        : undefined;

    let mutated = false;
    let nextObj: Data | undefined;
    for (const [key, item] of Object.entries(input)) {
      let nextVal = item;
      let matchedProperty = false;
      if (props && Object.hasOwn(props, key)) {
        matchedProperty = true;
        nextVal = coerceNode(nextVal, props[key], root, depth + 1, activeRefs, budget);
      }
      if (patternProps) {
        for (const [pattern, patternSchema] of patternProps) {
          try {
            if (new RegExp(pattern, 'u').test(key)) {
              matchedProperty = true;
              nextVal = coerceNode(nextVal, patternSchema, root, depth + 1, activeRefs, budget);
            }
          } catch {
            // Skip invalid regex patterns from upstream servers.
          }
        }
      }
      if (
        !matchedProperty &&
        schema.additionalProperties !== undefined &&
        typeof schema.additionalProperties === 'object'
      ) {
        nextVal = coerceNode(nextVal, schema.additionalProperties, root, depth + 1, activeRefs, budget);
      }
      if (nextVal !== item) {
        if (!mutated) {
          nextObj = { ...input };
          mutated = true;
        }
        Object.defineProperty(nextObj!, key, {
          value: nextVal,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    }
    return mutated && nextObj ? nextObj : current;
  }

  if (Array.isArray(current) && current.length <= MAX_ARRAY_VALIDATION_ITEMS) {
    const prefixItems = Array.isArray(schema.prefixItems) ? schema.prefixItems : undefined;
    let mutated = false;
    let nextArr: unknown[] | undefined;

    const coerceAt = (idx: number, itemSchema: unknown) => {
      const prev = nextArr ? nextArr[idx] : current[idx];
      const next = coerceNode(prev, itemSchema, root, depth + 1, activeRefs, budget);
      if (next !== prev) {
        if (!mutated) {
          nextArr = [...current];
          mutated = true;
        }
        nextArr![idx] = next;
      }
    };

    if (prefixItems) {
      for (let i = 0; i < Math.min(current.length, prefixItems.length); i += 1) {
        coerceAt(i, prefixItems[i]);
      }
    }
    if (schema.items !== undefined) {
      if (Array.isArray(schema.items)) {
        for (let i = 0; i < Math.min(current.length, schema.items.length); i += 1) {
          coerceAt(i, schema.items[i]);
        }
      } else {
        const startIndex = prefixItems ? prefixItems.length : 0;
        for (let i = startIndex; i < current.length; i += 1) {
          coerceAt(i, schema.items);
        }
      }
    }
    return mutated && nextArr ? nextArr : current;
  }

  return current;
}

/**
 * Safely normalizes unambiguous stringified scalars (`"60"` -> `60`, `"true"` -> `true`)
 * strictly when the target JSON Schema node disallows strings and expects `integer`,
 * `number`, or `boolean`. Returns a new object without mutating caller inputs.
 */
export function coerceToolArguments(value: Data, shape: unknown): Data {
  if (!shape || typeof shape !== 'object' || Array.isArray(shape)) return value;
  const coerced = coerceNode(value, shape, shape as Data, 0, new Set());
  return coerced && typeof coerced === 'object' && !Array.isArray(coerced) ? (coerced as Data) : value;
}

/**
 * Normalizes unambiguous stringified scalars according to the tool's JSON Schema and
 * validates the resulting object, throwing `MCP_INVALID_TOOL_INPUT` with field-level
 * diagnostics on schema mismatch.
 */
export function normalizeAndValidateToolArguments(value: unknown, shape: unknown): Data {
  const input = object(value, 'toolInput');
  const normalized = coerceToolArguments(input, shape);
  validateToolArguments(normalized, shape);
  return normalized;
}

/**
 * Validates tool call arguments against a tool's normalized JSON Schema
 * (supporting JSON Schema 2020-12 & Draft-07 features including `anyOf`,
 * `oneOf`, `allOf`, `$defs`/`$ref`, nullable union types, and ignoring
 * standard metadata annotations instead of rejecting valid upstream schemas).
 */
export function validateToolArguments(value: unknown, shape: unknown): void {
  const input = object(value, 'toolInput');
  if (!shape || typeof shape !== 'object' || Array.isArray(shape)) return;
  const root = shape as Data;
  const tracker: ValidationFailure = { path: '', reason: '' };
  if (!validateNode(input, root, root, 0, new Set(), '', tracker)) {
    const scope = tracker.scope;
    const scopePath = scope?.path ?? '';
    const requiredKeys = scope
      ? scope.requiredKeys
      : Array.isArray(root.required)
        ? root.required.filter((k): k is string => typeof k === 'string')
        : [];
    const allowedKeys = scope
      ? scope.allowedKeys
      : root.properties && typeof root.properties === 'object' && !Array.isArray(root.properties)
        ? Object.keys(root.properties as Data).slice(0, 20)
        : [];
    const receivedKeys = scope ? scope.receivedKeys : Object.keys(input).slice(0, 20);
    const missingRequired = scope ? scope.missingRequired : requiredKeys.filter((k) => !Object.hasOwn(input, k));
    const structuredIssues = (tracker.issues ?? []).map((item) => ({
      path: item.path || 'arguments',
      message: item.reason,
    }));
    const scopeSuffix = scopePath ? ` at "${scopePath}"` : '';
    const hintParts: string[] = [];
    if (missingRequired.length > 0) {
      hintParts.push(`Missing required field(s)${scopeSuffix}: ${missingRequired.join(', ')}.`);
    }
    if (allowedKeys.length > 0) {
      hintParts.push(
        scopePath
          ? `Allowed keys at "${scopePath}": ${allowedKeys.join(', ')}.`
          : `Expected top-level keys: ${allowedKeys.join(', ')}.`,
      );
    }
    if (structuredIssues.length > 1) {
      const extraPaths = structuredIssues
        .slice(1, 1 + MAX_HINT_ADDITIONAL_ISSUES)
        .map((item) => item.path)
        .join(', ');
      hintParts.push(`Other invalid field(s): ${extraPaths}.`);
    }
    if (receivedKeys.length > 0) {
      hintParts.push(`Received keys${scopeSuffix}: ${receivedKeys.join(', ')}.`);
    }
    const rawHint = hintParts.join(' ');
    const hint = rawHint.length > MAX_HINT_CHARS ? `${rawHint.slice(0, MAX_HINT_CHARS - 1)}…` : rawHint;
    throw new HostError('MCP_INVALID_TOOL_INPUT', {
      field: tracker.path || 'arguments',
      ...(tracker.reason ? { reason: tracker.reason } : {}),
      ...(structuredIssues.length > 1 ? { issues: structuredIssues } : {}),
      ...(requiredKeys.length > 0 ? { requiredKeys } : {}),
      ...(allowedKeys.length > 0 ? { allowedKeys } : {}),
      receivedKeys,
      ...(hint ? { hint } : {}),
    });
  }
}
