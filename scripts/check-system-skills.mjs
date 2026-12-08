#!/usr/bin/env node
/**
 * Built-in System Skills Contract & Drift Prevention CI Guard.
 *
 * Verifies seven invariants across `resources/system-skills/`, `product-catalog.ts`,
 * and `src/main/` without network or model API calls:
 *  1. Manifest & CapabilityRegistry 1:1 alignment, frontmatter validity, companion file
 *     integrity, byte/catalog budgets, and zero local machine path leakage.
 *  2. Tool name existence: every referenced or invoked tool name in System Skills and
 *     product help docs exists in the authoritative built-in tool catalog.
 *  3. Call-example parameter keys: every `tool_name({ ... })` / `tool_name(key=value)`
 *     argument key (including multi-line calls and strings containing parentheses) matches
 *     the real JSON/Zod schema for that tool.
 *  4. Settings deep-links & `app_capabilities` literal values: `page`, `target` anchor,
 *     `section`, and `capabilityId` values match `SETTINGS_PLACES`,
 *     `isKnownSettingsAnchorForPlace`, `EXECUTOR_INSPECTOR_SECTIONS`, `DiscoverSection`,
 *     `WRITABLE_SETTINGS_SECTIONS`, `CAPABILITY_SPECS`, and product/help catalogs.
 *  5. Tool coverage audit: every user-facing built-in tool is either documented in a
 *     built-in System Skill / product catalog or explicitly classified as self-describing.
 *  6. Reverse catalog completeness guard: every `defineBuiltinTool` declaration under
 *     `src/main/` is registered in `ALL_BUILTIN_TOOL_NAMES`.
 *  7. Monotonic `_versions/*.md` bundle version record integrity when skill files change
 *     relative to a Git base ref (fail-closed when `--base-ref` / `SYSTEM_SKILLS_BASE_REF`
 *     is explicitly supplied; merge-base scoped when auto-detected on local branches).
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  listAllProductHelpDocs,
  PRODUCT_CAPABILITIES,
  PRODUCT_HELP_DOCS,
} from '../src/main/capabilities/product-catalog.ts';
import { CAPABILITY_SPECS } from '../src/main/capabilities/registry.ts';
import {
  appCapabilitiesSchema,
  resetSchema,
  WRITABLE_SETTINGS_SECTIONS,
} from '../src/main/domains/settings-tools/specs.ts';
import {
  computeSystemSkillsDigest,
  readSystemSkillsBundleVersion,
  SYSTEM_SKILL_MANIFEST,
  SYSTEM_SKILLS_BUNDLE_VERSION_BASE,
  SYSTEM_SKILLS_VERSION_RECORDS_DIR,
} from '../src/main/domains/system-skills.ts';
import {
  ALL_BUILTIN_TOOL_NAMES,
  ALL_BUILTIN_TOOL_SPECS,
  BUILTIN_TOOL_SPEC_BY_NAME,
  DYNAMIC_TOOL_PREFIXES,
} from '../src/main/domains/tools/builtin-catalog.ts';
import { parseSkillFrontmatter } from '../src/main/skills/frontmatter.ts';
import { MAX_SKILL_CATALOG_CHARS, MAX_SKILL_MANIFEST_BYTES } from '../src/main/skills/limits.ts';
import {
  EXECUTOR_INSPECTOR_SECTIONS,
  isKnownSettingsAnchorForPlace,
  SETTINGS_PLACE_IDS,
} from '../src/shared/settings-places.ts';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const DEFAULT_REPO_ROOT = resolve(SCRIPT_DIR, '..');
const SKILLS_REL_ROOT = 'resources/system-skills';
const VERSION_RECORD_NAME_RE = /^\d{4}-\d{2}-\d{2}-[a-z0-9][a-z0-9._-]*\.md$/;
const LOCAL_PATH_RE = /(?:\/Users\/|\/home\/|[A-Z]:\\Users\\)/;
const MAX_CALL_SNIPPET_SCAN_CHARS = 1_200;

function compareCodeUnits(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Authoritative prefixes that identify TideHand tool families when cited in backticks.
 * Any backticked identifier starting with these prefixes must resolve to a real tool
 * (or be listed in `NON_TOOL_IDENTIFIERS` below).
 */
const TOOL_FAMILY_PREFIXES = [
  'browser_',
  'schedule_',
  'watcher_',
  'webhook_',
  'wait_',
  'proactive_',
  'channel_',
  'docs_',
  'vault_',
  'app_',
  'flow_',
  'cua_',
  'tool_',
];

/**
 * Known non-tool snake_case identifiers that legitimately appear in backticks inside
 * System Skills or product help docs (e.g., capability IDs, permission modes, step kinds).
 */
const NON_TOOL_IDENTIFIERS = new Set([
  'workspace_auto',
  'computer_use',
  'app_control',
  'skill_runtime',
  'bot_collab',
  'code_nav',
  'desktop_behavior',
  'user_profile',
  'flow_call',
  'object_call',
  'flow_manual',
  'bot_message',
  'group_message',
  'schedule_trial',
  'disabled_globally',
  'opted_out_for_executor',
  'driver_not_installed',
  'driver_not_running',
  'missing_os_permission',
  'unsupported_platform',
  'blocked_by_plan_mode',
  'blocked_by_origin',
  'executor_inspector',
  'add_step',
  'update_step',
  'move_step',
  'remove_step',
  'high_contrast',
]);

/**
 * Built-in tools intentionally exempt from requiring explicit mention in System Skills
 * because they are either direct self-describing core primitives, runtime-internal
 * hooks, or specialized opt-in engineering modules.
 *
 * Adding a NEW built-in tool without documenting it in a System Skill or explicitly
 * classifying it here fails CI so new product capabilities never silently drift.
 */
export const SELF_DESCRIBING_OR_EXEMPT_TOOLS = new Map([
  // Direct self-describing core workspace / memory / session primitives
  ['read_file', 'Direct core workspace primitive'],
  ['list_files', 'Direct core workspace primitive'],
  ['search_files', 'Direct core workspace primitive'],
  ['read_image', 'Direct core workspace primitive'],
  ['write_file', 'Direct core workspace primitive'],
  ['edit_file', 'Direct core workspace primitive'],
  ['memory_search', 'Direct core memory primitive'],
  ['memory_list', 'Direct core memory primitive'],
  ['propose_memory', 'Self-describing memory lifecycle tool'],
  ['forget_memory', 'Self-describing memory lifecycle tool'],
  ['session_history_search', 'Self-describing session history tool'],
  ['session_history_read', 'Self-describing session history tool'],
  ['session_start_new', 'Self-describing session lifecycle tool'],
  ['session_manage', 'Self-describing session lifecycle tool'],
  ['read_tool_result', 'Internal paginated result cache helper'],
  // Runtime-internal flow / schedule / mobile / proactive hooks
  ['invoke_flow', 'Flow execution trigger (covered alongside create_flow / update_flow)'],
  ['invoke_bot', 'Flow object_call runtime hook'],
  ['delete_flow', 'Destructive Flow deletion tool (owner-confirmed)'],
  ['schedule_set_open_item', 'Scheduled run internal state carry-over hook'],
  ['proactive_emit_feedback', 'Background proactive run output hook'],
  ['proactive_queue_briefing', 'Background proactive briefing queue hook'],
  ['propose_skill_learning', 'Skill learning suggestion hook'],
  ['offer_mobile_actions', 'Mobile client quick-action card primitive'],
  ['request_user_location', 'Interactive device location prompt'],
  // Opt-in engineering CLI modules (exposed only when host tools are configured)
  ['code_outline', 'Self-describing code navigation tool'],
  ['code_references', 'Self-describing code navigation tool'],
  ['ssh_list_hosts', 'Opt-in SSH engineering tool'],
  ['ssh_manage_host', 'Opt-in SSH engineering tool'],
  ['ssh_exec', 'Opt-in SSH engineering tool'],
  ['android_list_devices', 'Opt-in Android engineering tool'],
  ['android_device_state', 'Opt-in Android engineering tool'],
  ['android_act', 'Opt-in Android engineering tool'],
]);

const VALID_SETTINGS_PAGES = new Set(SETTINGS_PLACE_IDS);
const VALID_INSPECTOR_SECTIONS = new Set(EXECUTOR_INSPECTOR_SECTIONS);
const VALID_CAPABILITY_IDS = new Set(CAPABILITY_SPECS.map((spec) => spec.id));
const VALID_DISCOVER_SCOPES = new Set(['runtime', 'control', 'product', 'help']);
const VALID_DISCOVER_SECTIONS = new Set(appCapabilitiesSchema.shape.section.unwrap().options);
const VALID_WRITABLE_SECTIONS = new Set(WRITABLE_SETTINGS_SECTIONS);
const VALID_RESET_SECTIONS = new Set(resetSchema.shape.section.options);

function collectMarkdownFiles(rootDir) {
  const results = [];
  const walk = (dir) => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => compareCodeUnits(a.name, b.name));
    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === SYSTEM_SKILLS_VERSION_RECORDS_DIR) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith('.md')) results.push(full);
    }
  };
  if (existsSync(rootDir)) walk(rootDir);
  return results;
}

/**
 * Extracts top-level parameter keys and simple string literal values from an inline
 * call snippet such as `{ scope: "runtime", capabilityId: "computer_use" }` or
 * `mode="bot", page="skills"`.
 */
export function parseCallArgumentSnippet(rawArgs) {
  const trimmed = rawArgs.trim();
  const keys = [];
  const literals = {};
  if (!trimmed) return { keys, literals };

  let inner = trimmed;
  let objectStyle = false;
  if (inner.startsWith('{') && inner.endsWith('}')) {
    inner = inner.slice(1, -1).trim();
    objectStyle = true;
  }
  if (!inner) return { keys, literals };

  // Split top-level comma-separated segments without breaking inside nested braces/brackets/quotes.
  const segments = [];
  let depth = 0;
  let quote = null;
  let start = 0;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote) {
      if (ch === '\\') {
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '{' || ch === '[' || ch === '(') {
      depth++;
    } else if (ch === '}' || ch === ']' || ch === ')') {
      depth = Math.max(0, depth - 1);
    } else if (ch === ',' && depth === 0) {
      segments.push(inner.slice(start, i).trim());
      start = i + 1;
    }
  }
  segments.push(inner.slice(start).trim());

  for (const seg of segments) {
    if (!seg || seg === '...' || seg.startsWith('...')) continue;
    if (objectStyle) {
      const colonIdx = seg.indexOf(':');
      if (colonIdx === -1) {
        // Shorthand property like `skillId`, `files?`, `bindTo?`
        const keyMatch = /^([A-Za-z_][A-Za-z0-9_]*)\??$/.exec(seg);
        if (keyMatch) keys.push(keyMatch[1]);
        continue;
      }
      const rawKey = seg
        .slice(0, colonIdx)
        .trim()
        .replace(/^['"]|['"]$/g, '');
      const keyMatch = /^([A-Za-z_][A-Za-z0-9_]*)\??$/.exec(rawKey);
      if (!keyMatch) continue;
      const key = keyMatch[1];
      keys.push(key);
      const val = seg.slice(colonIdx + 1).trim();
      const strMatch = /^["']([^"']+)["']$/.exec(val);
      if (strMatch) literals[key] = strMatch[1];
    } else {
      // Named keyword syntax like `mode="bot"` or `page="skills"`
      const eqIdx = seg.indexOf('=');
      if (eqIdx === -1) continue;
      const keyMatch = /^([A-Za-z_][A-Za-z0-9_]*)\??$/.exec(seg.slice(0, eqIdx).trim());
      if (!keyMatch) continue;
      const key = keyMatch[1];
      keys.push(key);
      const val = seg.slice(eqIdx + 1).trim();
      const strMatch = /^["']([^"']+)["']$/.exec(val);
      if (strMatch) literals[key] = strMatch[1];
    }
  }

  return { keys, literals };
}

/**
 * Finds the matching closing `)` index for an opening `(` at `openIdx`,
 * respecting single/double quoted strings, backslash escapes, and nested parentheses.
 */
function findMatchingParen(text, openIdx) {
  let depth = 0;
  let quote = null;
  const limit = Math.min(text.length, openIdx + MAX_CALL_SNIPPET_SCAN_CHARS);
  for (let i = openIdx; i < limit; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === '\\') {
        i++;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '(') {
      depth++;
    } else if (ch === ')') {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Extracts inline tool invocations `tool_name(...)` (including calls whose string
 * arguments contain parentheses or span lines) and backticked tool-like identifiers
 * from Markdown or plain documentation text.
 */
export function extractToolReferencesFromText(text) {
  const calls = [];
  const bareIdentifiers = new Set();

  // 1. Quote-aware balanced-parenthesis call scanner for `tool_name(...)`
  const callStartRe = /\b([a-z][a-z0-9_]*)\s*\(/g;
  for (const match of text.matchAll(callStartRe)) {
    const name = match[1];
    if (!name.includes('_')) continue;
    const openIdx = match.index + match[0].length - 1;
    const closeIdx = findMatchingParen(text, openIdx);
    if (closeIdx === -1) continue;
    const rawArgs = text.slice(openIdx + 1, closeIdx);
    const trimmedArgs = rawArgs.trim();
    const looksLikeToolCall =
      trimmedArgs === '' ||
      (trimmedArgs.startsWith('{') && trimmedArgs.endsWith('}')) ||
      /^[A-Za-z_][A-Za-z0-9_]*\s*=/.test(trimmedArgs);
    if (!looksLikeToolCall) continue;
    calls.push({ name, rawArgs, parsed: parseCallArgumentSnippet(rawArgs) });
  }

  // 2. Extract backticked identifiers (e.g. `schedule_create`, `cua_*`)
  const backtickRe = /`([^`\n]+)`/g;
  for (const match of text.matchAll(backtickRe)) {
    const body = match[1].trim();
    const exactId = /^([a-z][a-z0-9_]*\*?)$/.exec(body);
    if (exactId) {
      bareIdentifiers.add(exactId[1]);
    }
  }

  return { calls, bareIdentifiers };
}

function getAllowedSchemaKeys(spec) {
  const keys = new Set();
  const props = spec?.inputSchema?.properties;
  if (props && typeof props === 'object' && !Array.isArray(props)) {
    for (const key of Object.keys(props)) keys.add(key);
  }
  const zodShape = spec?.schema?.shape;
  if (zodShape && typeof zodShape === 'object') {
    for (const key of Object.keys(zodShape)) keys.add(key);
  }
  return keys;
}

function isDynamicPrefixWildcard(identifier) {
  return identifier.endsWith('*') && DYNAMIC_TOOL_PREFIXES.some((prefix) => identifier === `${prefix}*`);
}

function isKnownToolFamilyIdentifier(identifier) {
  if (NON_TOOL_IDENTIFIERS.has(identifier)) return false;
  if (ALL_BUILTIN_TOOL_NAMES.has(identifier)) return true;
  return TOOL_FAMILY_PREFIXES.some((prefix) => identifier.startsWith(prefix));
}

function validateSpecialCallLiterals(docLabel, call, context, failures) {
  const { name, parsed } = call;
  const { literals } = parsed;

  if (name === 'open_settings_link') {
    if (literals.scope && literals.scope !== 'settings' && literals.scope !== 'executor_inspector') {
      failures.push(`${docLabel}: open_settings_link has invalid scope "${literals.scope}".`);
    }
    if (literals.page && !VALID_SETTINGS_PAGES.has(literals.page)) {
      failures.push(`${docLabel}: open_settings_link references unknown Settings page "${literals.page}".`);
    }
    if (literals.page && literals.target && VALID_SETTINGS_PAGES.has(literals.page)) {
      if (!isKnownSettingsAnchorForPlace(literals.page, literals.target)) {
        failures.push(
          `${docLabel}: open_settings_link references unknown anchor target "${literals.target}" for Settings page "${literals.page}".`,
        );
      }
    }
    if (literals.section && !VALID_INSPECTOR_SECTIONS.has(literals.section)) {
      failures.push(`${docLabel}: open_settings_link references unknown inspector section "${literals.section}".`);
    }
  }

  if (name === 'app_capabilities') {
    if (literals.scope && !VALID_DISCOVER_SCOPES.has(literals.scope)) {
      failures.push(`${docLabel}: app_capabilities has invalid scope "${literals.scope}".`);
    }
    if (literals.section && !VALID_DISCOVER_SECTIONS.has(literals.section)) {
      failures.push(`${docLabel}: app_capabilities references unknown control section "${literals.section}".`);
    }
    if (literals.capabilityId) {
      if (!literals.scope || literals.scope === 'runtime') {
        if (!VALID_CAPABILITY_IDS.has(literals.capabilityId)) {
          failures.push(`${docLabel}: app_capabilities references unknown capabilityId "${literals.capabilityId}".`);
        }
      } else if (literals.scope === 'product') {
        if (!context.validProductKeys.has(literals.capabilityId)) {
          failures.push(
            `${docLabel}: app_capabilities(scope="product") references unknown product feature "${literals.capabilityId}".`,
          );
        }
      } else if (literals.scope === 'help') {
        if (!context.validHelpKeys.has(literals.capabilityId)) {
          failures.push(
            `${docLabel}: app_capabilities(scope="help") references unknown help topic "${literals.capabilityId}".`,
          );
        }
      }
    }
  }

  if (name === 'app_settings_update') {
    if (literals.section && !VALID_WRITABLE_SECTIONS.has(literals.section)) {
      failures.push(`${docLabel}: app_settings_update references non-writable section "${literals.section}".`);
    }
  }

  if (name === 'app_settings_reset') {
    if (literals.section && !VALID_RESET_SECTIONS.has(literals.section)) {
      failures.push(`${docLabel}: app_settings_reset references non-resettable section "${literals.section}".`);
    }
  }
}

function validateDocumentText(docLabel, text, options) {
  const { sourceDir, failures, mentionedTools, stats, validProductKeys, validHelpKeys } = options;
  const { calls, bareIdentifiers } = extractToolReferencesFromText(text);

  for (const call of calls) {
    stats.callsChecked++;
    if (!ALL_BUILTIN_TOOL_NAMES.has(call.name)) {
      failures.push(`${docLabel}: invokes unknown built-in tool "${call.name}(${call.rawArgs})".`);
      continue;
    }
    mentionedTools.add(call.name);
    const spec = BUILTIN_TOOL_SPEC_BY_NAME.get(call.name);
    if (spec && call.parsed.keys.length > 0) {
      const allowedKeys = getAllowedSchemaKeys(spec);
      if (allowedKeys.size > 0) {
        for (const key of call.parsed.keys) {
          if (!allowedKeys.has(key)) {
            failures.push(
              `${docLabel}: "${call.name}" example uses unknown argument "${key}" (allowed: ${[...allowedKeys].sort(compareCodeUnits).join(', ')}).`,
            );
          }
        }
      }
    }
    validateSpecialCallLiterals(docLabel, call, { validProductKeys, validHelpKeys }, failures);

    if (call.name === 'read_skill_file' && sourceDir) {
      const skillId = call.parsed.literals.skillId;
      const relPath = call.parsed.literals.path;
      if (skillId?.startsWith('system:') && relPath) {
        const slug = skillId.slice('system:'.length);
        const skillDir = resolve(sourceDir, slug);
        const fullRefPath = resolve(skillDir, relPath);
        if (!fullRefPath.startsWith(`${skillDir}${sep}`)) {
          failures.push(`${docLabel}: read_skill_file path "${relPath}" escapes skill directory "${slug}".`);
        } else if (!existsSync(fullRefPath) || !statSync(fullRefPath).isFile()) {
          failures.push(`${docLabel}: read_skill_file target "${slug}/${relPath}" does not exist.`);
        }
      }
    }
  }

  for (const id of bareIdentifiers) {
    if (isDynamicPrefixWildcard(id)) continue;
    if (id.endsWith('*')) {
      const prefix = id.slice(0, -1);
      const matchesAny =
        [...ALL_BUILTIN_TOOL_NAMES].some((toolName) => toolName.startsWith(prefix)) ||
        DYNAMIC_TOOL_PREFIXES.includes(prefix);
      if (!matchesAny) {
        failures.push(`${docLabel}: wildcard tool pattern "${id}" matches no known built-in tool.`);
      }
      continue;
    }
    if (ALL_BUILTIN_TOOL_NAMES.has(id)) {
      mentionedTools.add(id);
      continue;
    }
    if (isKnownToolFamilyIdentifier(id)) {
      failures.push(`${docLabel}: references unknown tool identifier "${id}".`);
    }
  }
}

/**
 * Reverse completeness guard: scans `src/main/**\/*.ts` (excluding tests) for every
 * `defineBuiltinTool({ name: '...' })` call and asserts it is registered in `ALL_BUILTIN_TOOL_NAMES`.
 */
function validateBuiltinCatalogCompleteness(repoRoot, failures) {
  const mainRoot = join(repoRoot, 'src', 'main');
  if (!existsSync(mainRoot)) return;
  const defineRe = /\bdefineBuiltinTool\s*\(\s*\{[\s\S]{0,240}?\bname\s*:\s*['"]([a-z][a-z0-9_]*)['"]/g;
  const walk = (dir) => {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) => compareCodeUnits(a.name, b.name));
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
        const content = readFileSync(full, 'utf8');
        if (!content.includes('defineBuiltinTool(')) continue;
        for (const match of content.matchAll(defineRe)) {
          const toolName = match[1];
          if (!ALL_BUILTIN_TOOL_NAMES.has(toolName)) {
            const relPath = relative(repoRoot, full).replace(/\\/g, '/');
            failures.push(
              `Built-in tool "${toolName}" declared via defineBuiltinTool in ${relPath} is missing from src/main/domains/tools/builtin-catalog.ts.`,
            );
          }
        }
      }
    }
  };
  walk(mainRoot);
}

function computeGitTreeSystemSkillsState(repoRoot, ref) {
  const git = (args) =>
    execFileSync('git', args, {
      cwd: repoRoot,
      maxBuffer: 32 * 1024 * 1024,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

  const treeEntries = git(['ls-tree', '-rz', ref, SKILLS_REL_ROOT]).toString('utf8').split('\0').filter(Boolean);
  if (treeEntries.length === 0) return null;

  const skillFiles = [];
  const versionRecords = new Map();

  for (const entry of treeEntries) {
    const match = /^(?:100644|100755) blob ([a-f0-9]+)\t(.+)$/s.exec(entry);
    if (!match) continue;
    const [, oid, fullPath] = match;
    const rel = fullPath.slice(`${SKILLS_REL_ROOT}/`.length);
    if (!rel || rel.startsWith('.')) continue;
    if (rel.startsWith(`${SYSTEM_SKILLS_VERSION_RECORDS_DIR}/`)) {
      const name = rel.slice(`${SYSTEM_SKILLS_VERSION_RECORDS_DIR}/`.length);
      if (name.endsWith('.md') && !name.includes('/')) {
        versionRecords.set(name, oid);
      }
      continue;
    }
    skillFiles.push({ rel, oid });
  }

  skillFiles.sort((a, b) => compareCodeUnits(a.rel, b.rel));
  const hash = createHash('sha256');
  for (const file of skillFiles) {
    const bytes = git(['cat-file', 'blob', file.oid]);
    hash.update(file.rel);
    hash.update('\0');
    hash.update(bytes);
    hash.update('\0');
  }

  return {
    digest: hash.digest('hex').slice(0, 16),
    bundleVersion: SYSTEM_SKILLS_BUNDLE_VERSION_BASE + versionRecords.size,
    versionRecords,
  };
}

function validateMonotonicVersionHistory(
  repoRoot,
  sourceDir,
  currentDigest,
  currentBundleVersion,
  baseRef,
  baseRefExplicit,
  failures,
) {
  const recordsDir = join(sourceDir, SYSTEM_SKILLS_VERSION_RECORDS_DIR);
  if (!existsSync(recordsDir)) {
    failures.push(`${SKILLS_REL_ROOT}/${SYSTEM_SKILLS_VERSION_RECORDS_DIR}/ directory is missing.`);
    return undefined;
  }

  const recordEntries = readdirSync(recordsDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
    .map((entry) => entry.name)
    .sort(compareCodeUnits);

  if (recordEntries.length < 1) {
    failures.push(`${SKILLS_REL_ROOT}/${SYSTEM_SKILLS_VERSION_RECORDS_DIR}/ must contain at least one *.md record.`);
    return undefined;
  }

  for (const name of recordEntries) {
    if (!VERSION_RECORD_NAME_RE.test(name)) {
      failures.push(
        `${SKILLS_REL_ROOT}/${SYSTEM_SKILLS_VERSION_RECORDS_DIR}/${name}: filename must match YYYY-MM-DD-<topic>.md.`,
      );
    }
  }

  if (!baseRef) return undefined;

  let resolvedCommit;
  try {
    resolvedCommit = execFileSync('git', ['rev-parse', '--verify', `${baseRef}^{commit}`], {
      cwd: repoRoot,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
      .toString('utf8')
      .trim();
  } catch {
    if (baseRefExplicit) {
      failures.push(
        `Explicit base ref "${baseRef}" could not be resolved in Git history (ensure full fetch depth rather than shallow clone).`,
      );
    }
    return undefined;
  }

  let baseState;
  try {
    baseState = computeGitTreeSystemSkillsState(repoRoot, resolvedCommit);
  } catch (err) {
    if (baseRefExplicit) {
      failures.push(
        `Failed to inspect "${SKILLS_REL_ROOT}" at explicit base ref "${baseRef}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return undefined;
  }
  if (!baseState) return undefined;

  for (const baseRecordName of baseState.versionRecords.keys()) {
    if (!recordEntries.includes(baseRecordName)) {
      failures.push(
        `Version record "${SKILLS_REL_ROOT}/${SYSTEM_SKILLS_VERSION_RECORDS_DIR}/${baseRecordName}" was deleted or renamed relative to ${baseRef}. Version records are append-only.`,
      );
    }
  }

  if (currentBundleVersion < baseState.bundleVersion) {
    failures.push(
      `System Skills bundleVersion regressed from v${baseState.bundleVersion} (${baseRef}) to v${currentBundleVersion}.`,
    );
  }

  if (currentDigest !== baseState.digest && currentBundleVersion <= baseState.bundleVersion) {
    failures.push(
      `System Skills content changed relative to ${baseRef} (${baseState.digest} -> ${currentDigest}) without bumping bundleVersion (still v${currentBundleVersion}). Add a new append-only record under ${SKILLS_REL_ROOT}/${SYSTEM_SKILLS_VERSION_RECORDS_DIR}/YYYY-MM-DD-<topic>.md.`,
    );
  }

  return baseRef;
}

export function validateSystemSkillsContracts(options = {}) {
  const repoRoot = options.repoRoot ?? DEFAULT_REPO_ROOT;
  const sourceDir = options.sourceDir ?? join(repoRoot, SKILLS_REL_ROOT);
  const productCapabilities = options.productCapabilities ?? PRODUCT_CAPABILITIES;
  const productHelpDocs = options.productHelpDocs ?? PRODUCT_HELP_DOCS;
  const checkCoverage = options.checkCoverage !== false;
  const checkCatalogCompleteness = options.checkCatalogCompleteness !== false;
  const checkVersions = options.checkVersions !== false;
  const baseRef = options.baseRef;
  const baseRefExplicit = options.baseRefExplicit ?? Boolean(options.baseRef);

  const validProductKeys = new Set(productCapabilities.map((entry) => entry.key));
  const validHelpKeys = new Set([
    ...productHelpDocs.map((entry) => entry.key),
    ...listAllProductHelpDocs().map((entry) => entry.key),
  ]);

  const failures = [];
  const mentionedTools = new Set();
  const stats = {
    skillsChecked: 0,
    filesChecked: 0,
    callsChecked: 0,
    catalogChars: 0,
    bundleVersion: SYSTEM_SKILLS_BUNDLE_VERSION_BASE,
  };

  if (!existsSync(sourceDir)) {
    failures.push(`System Skills source directory not found: ${sourceDir}`);
    return { ok: false, failures, stats };
  }

  // 1. Validate 1:1 manifest alignment with CAPABILITY_SPECS and disk folders.
  const manifestSlugs = new Set(SYSTEM_SKILL_MANIFEST.map((item) => item.slug));
  for (const decl of SYSTEM_SKILL_MANIFEST) {
    if (!VALID_CAPABILITY_IDS.has(decl.capabilityId)) {
      failures.push(`SYSTEM_SKILL_MANIFEST[${decl.slug}] references unknown capabilityId "${decl.capabilityId}".`);
    }
  }
  for (const cap of CAPABILITY_SPECS) {
    if (cap.systemSkillId && !manifestSlugs.has(cap.systemSkillId)) {
      failures.push(
        `CAPABILITY_SPECS[${cap.id}].systemSkillId "${cap.systemSkillId}" is missing from SYSTEM_SKILL_MANIFEST.`,
      );
    }
  }
  const diskFolders = readdirSync(sourceDir, { withFileTypes: true })
    .filter(
      (entry) => entry.isDirectory() && !entry.name.startsWith('.') && entry.name !== SYSTEM_SKILLS_VERSION_RECORDS_DIR,
    )
    .map((entry) => entry.name);
  for (const folder of diskFolders) {
    if (!manifestSlugs.has(folder)) {
      failures.push(`Unregistered directory "${SKILLS_REL_ROOT}/${folder}" is not declared in SYSTEM_SKILL_MANIFEST.`);
    }
  }

  // 2. Validate every manifest SKILL.md (frontmatter, byte cap, catalog budget, local path guard).
  let totalCatalogChars = 0;
  for (const decl of SYSTEM_SKILL_MANIFEST) {
    const skillMdPath = join(sourceDir, decl.slug, 'SKILL.md');
    if (!existsSync(skillMdPath)) {
      failures.push(`Missing SKILL.md for declared System Skill "${decl.slug}".`);
      continue;
    }
    stats.skillsChecked++;
    const raw = readFileSync(skillMdPath, 'utf8');
    const bytes = Buffer.byteLength(raw, 'utf8');
    if (bytes > MAX_SKILL_MANIFEST_BYTES) {
      failures.push(`${decl.slug}/SKILL.md exceeds MAX_SKILL_MANIFEST_BYTES (${bytes} > ${MAX_SKILL_MANIFEST_BYTES}).`);
    }
    if (!raw.startsWith('---\n') && !raw.startsWith('---\r\n')) {
      failures.push(`${decl.slug}/SKILL.md must start with YAML frontmatter.`);
    }
    const meta = parseSkillFrontmatter(raw, decl.slug);
    if (!meta.name || !meta.description) {
      failures.push(`${decl.slug}/SKILL.md frontmatter must declare both non-empty name and description.`);
    }
    const catalogLine = `- [system:${decl.slug}] ${meta.name} [system]: ${meta.description ?? ''}`;
    totalCatalogChars += catalogLine.length + 1;
  }
  stats.catalogChars = totalCatalogChars;
  if (totalCatalogChars > Math.floor(MAX_SKILL_CATALOG_CHARS * 0.6)) {
    failures.push(
      `Built-in System Skills catalog lines consume ${totalCatalogChars} chars (>60% of MAX_SKILL_CATALOG_CHARS=${MAX_SKILL_CATALOG_CHARS}), leaving insufficient budget for user skills.`,
    );
  }

  // 3. Scan every markdown file under resources/system-skills/.
  const mdFiles = collectMarkdownFiles(sourceDir);
  for (const fullPath of mdFiles) {
    stats.filesChecked++;
    const relLabel = relative(repoRoot, fullPath).replace(/\\/g, '/');
    const text = readFileSync(fullPath, 'utf8');
    if (LOCAL_PATH_RE.test(text)) {
      failures.push(`${relLabel}: contains a local machine path.`);
    }
    validateDocumentText(relLabel, text, {
      sourceDir,
      failures,
      mentionedTools,
      stats,
      validProductKeys,
      validHelpKeys,
    });
  }

  // 4. Scan PRODUCT_CAPABILITIES & PRODUCT_HELP_DOCS for tool/param/settings drift.
  for (const cap of productCapabilities) {
    const combined = `${cap.oneLiner}\n${cap.detail}`;
    validateDocumentText(`product-catalog.ts:PRODUCT_CAPABILITIES[${cap.key}]`, combined, {
      sourceDir,
      failures,
      mentionedTools,
      stats,
      validProductKeys,
      validHelpKeys,
    });
  }
  for (const doc of productHelpDocs) {
    const combined = `${doc.summary}\n${doc.content}`;
    validateDocumentText(`product-catalog.ts:PRODUCT_HELP_DOCS[${doc.key}]`, combined, {
      sourceDir,
      failures,
      mentionedTools,
      stats,
      validProductKeys,
      validHelpKeys,
    });
  }

  // 5. Built-in tool coverage audit.
  if (checkCoverage) {
    const extraSpecs = options.additionalBuiltinSpecs ?? [];
    for (const spec of [...ALL_BUILTIN_TOOL_SPECS, ...extraSpecs]) {
      if (mentionedTools.has(spec.name)) continue;
      if (SELF_DESCRIBING_OR_EXEMPT_TOOLS.has(spec.name)) continue;
      failures.push(
        `Built-in tool "${spec.name}" (domain: ${spec.domain}) is neither documented in any System Skill / product catalog nor listed in SELF_DESCRIBING_OR_EXEMPT_TOOLS.`,
      );
    }
    for (const exemptName of SELF_DESCRIBING_OR_EXEMPT_TOOLS.keys()) {
      if (!ALL_BUILTIN_TOOL_NAMES.has(exemptName)) {
        failures.push(`SELF_DESCRIBING_OR_EXEMPT_TOOLS contains stale tool name "${exemptName}" no longer in catalog.`);
      }
    }
  }

  // 6. Reverse catalog completeness guard: all `defineBuiltinTool` declarations in `src/main/`.
  if (checkCatalogCompleteness) {
    validateBuiltinCatalogCompleteness(repoRoot, failures);
  }

  // 7. Monotonic `_versions/*.md` bundle version record check.
  const { digest } = computeSystemSkillsDigest(sourceDir);
  const bundleVersion = readSystemSkillsBundleVersion(sourceDir);
  stats.bundleVersion = bundleVersion;
  let comparedBaseRef;
  if (checkVersions) {
    comparedBaseRef = validateMonotonicVersionHistory(
      repoRoot,
      sourceDir,
      digest,
      bundleVersion,
      baseRef,
      baseRefExplicit,
      failures,
    );
  }

  return { ok: failures.length === 0, failures, stats, digest, comparedBaseRef };
}

/**
 * Resolves the local comparison base for a feature branch using `git merge-base HEAD <ref>`
 * so unrelated branches that lag behind `origin/main` are never falsely flagged.
 */
export function resolveDefaultBaseRef(repoRoot) {
  try {
    const headBranch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
      cwd: repoRoot,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
      .toString('utf8')
      .trim();
    if (headBranch === 'main') return undefined;
    for (const candidate of ['origin/main', 'main']) {
      try {
        const mergeBase = execFileSync('git', ['merge-base', 'HEAD', candidate], {
          cwd: repoRoot,
          stdio: ['pipe', 'pipe', 'pipe'],
        })
          .toString('utf8')
          .trim();
        if (mergeBase) return mergeBase;
      } catch {
        // Try next candidate.
      }
    }
  } catch {
    // Non-git environment.
  }
  return undefined;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  let explicitBaseRef;
  for (let i = 2; i < process.argv.length; i++) {
    if (process.argv[i] === '--base-ref' && process.argv[i + 1]) {
      explicitBaseRef = process.argv[i + 1];
      i++;
    }
  }
  const envBaseRef = process.env.SYSTEM_SKILLS_BASE_REF?.trim() || undefined;
  const userSuppliedBaseRef = explicitBaseRef ?? envBaseRef;
  const baseRef = userSuppliedBaseRef ?? resolveDefaultBaseRef(DEFAULT_REPO_ROOT);
  const result = validateSystemSkillsContracts({
    baseRef,
    baseRefExplicit: Boolean(userSuppliedBaseRef),
  });
  if (!result.ok) {
    console.error('[check:system-skills] FAILED:');
    for (const msg of result.failures) {
      console.error(`  - ${msg}`);
    }
    process.exit(1);
  }
  console.log(
    `OK system-skills: ${result.stats.skillsChecked} skills, ${result.stats.filesChecked} docs, ${result.stats.callsChecked} call examples verified (v${result.stats.bundleVersion}, digest=${result.digest}, catalog=${result.stats.catalogChars}B${result.comparedBaseRef ? `, base=${result.comparedBaseRef.slice(0, 12)}` : ''}).`,
  );
}
