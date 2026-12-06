#!/usr/bin/env node
/**
 * Repository-wide terminology & user-addressing guard for TideHand.
 *
 * Enforces:
 * 1. Zero master-servant / subservient phrasing in Chinese or English across
 *    UI catalogs, prompts, source code, comments, tests, landing page, and docs.
 *    English checks tokenize underscores and camelCase boundaries so identifiers
 *    such as `slave_mode`, `master_slave`, and `botServant` are always caught.
 * 2. Contextual enforcement on `master`: only verified technical spans declared
 *    in `scripts/terminology-allowlist.json` are masked out per match; any
 *    remaining unallowlisted `master` token on the same line fails. Zero-exemption
 *    paths (`packages/i18n/src/catalogs/` and core LLM prompt/group files) never
 *    allow any `master` match; landing page copy only permits verified technical
 *    terms (`master-detail` and brand asset build scripts).
 * 3. Stale allowlist detection in `--all` mode so exemptions stay minimal.
 *
 * Usage:
 *   node scripts/check-terminology.mjs
 *   node scripts/check-terminology.mjs --staged
 *   node scripts/check-terminology.mjs --push-range <range> --push-commit <sha>
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = resolve(__dirname, '..');
const DEFAULT_ALLOWLIST_PATH = join(__dirname, 'terminology-allowlist.json');

// Construct forbidden literals programmatically so self-scans stay unambiguous
// even if this script is ever moved outside `ruleDefinitionFiles`.
const UNCONDITIONAL_ZH_RULES = [
  {
    id: 'zh-subservient-role',
    re: new RegExp(
      [
        '主' + '人',
        '主' + '仆',
        '仆' + '人',
        '仆' + '从',
        '女' + '仆',
        '男' + '仆',
        '家' + '仆',
        '侍' + '从',
        '奴' + '仆',
        '奴' + '隶',
        '奴' + '才',
        '主' + '奴',
        '主' + '子',
        '效' + '忠',
        '侍' + '奉',
        '伺' + '候',
        // Exclude neutral compounds like 本机主目录 / 随机主题 / 手机主页 / 主机主板
        '(?<![随])' + '机' + '主(?![人目页题控进备摄屏干路板])',
      ].join('|'),
      'g',
    ),
    hint: 'Avoid master-servant or device-owner-master wording; use 本人 / 主机管理员 / 管理员 by context.',
  },
  {
    id: 'zh-subservient-binding',
    // Negative lookbehind excludes neutral phrases such as 默认主模型 / 确认主机.
    re: new RegExp('(?<![默确])' + '认' + '主', 'g'),
    hint: 'Avoid subservient TOFU binding phrasing; use 绑定管理员 / 首次私聊绑定 instead.',
  },
];

const EN_SUBSERVIENT_WORD_RE = new RegExp(
  '^(?:' + ['ser' + 'vants?', 'sla' + 'ves?', 'min' + 'ions?', 'subser' + 'vient'].join('|') + ')$',
  'i',
);

const MASTER_TOKEN_RE = new RegExp('\\b[a-z0-9_]*' + 'mas' + 'ter' + '[a-z0-9_]*\\b', 'gi');

function findEnglishSubservientTokens(line) {
  const normalized = line.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2');
  const words = normalized.split(/[^A-Za-z0-9]+/).filter(Boolean);
  const hits = [];
  for (const w of words) {
    if (EN_SUBSERVIENT_WORD_RE.test(w)) {
      hits.push(w);
    }
  }
  return hits;
}

export function resolveAllowlistPath(cwd = DEFAULT_ROOT, explicitPath) {
  if (explicitPath) return explicitPath;
  const cwdCandidate = join(cwd, 'scripts', 'terminology-allowlist.json');
  return existsSync(cwdCandidate) ? cwdCandidate : DEFAULT_ALLOWLIST_PATH;
}

export function loadAllowlist(allowlistPath = DEFAULT_ALLOWLIST_PATH) {
  const raw = JSON.parse(readFileSync(allowlistPath, 'utf8'));
  return {
    skipExtensions: new Set((raw.skipExtensions ?? []).map((e) => e.toLowerCase())),
    skipBasenames: new Set(raw.skipBasenames ?? []),
    ruleDefinitionFiles: new Set(raw.ruleDefinitionFiles ?? []),
    zeroExemptionPathPrefixes: raw.zeroExemptionPathPrefixes ?? [],
    masterAllowLinePatterns: (raw.masterAllowLinePatterns ?? []).map((entry) => ({
      id: entry.id,
      reason: entry.reason,
      re: new RegExp(entry.pattern, 'gi'),
    })),
    masterAllowFileLinePatterns: (raw.masterAllowFileLinePatterns ?? []).map((entry) => ({
      id: entry.id,
      file: entry.file,
      reason: entry.reason,
      re: new RegExp(entry.pattern, 'gi'),
    })),
  };
}

function isZeroExemptionPath(relPath, allowlist) {
  return allowlist.zeroExemptionPathPrefixes.some((prefix) =>
    prefix.endsWith('/') ? relPath.startsWith(prefix) : relPath === prefix,
  );
}

/**
 * Masks only the matched allowlist spans (never the whole line) so a valid
 * technical term on the same line cannot smuggle an unallowlisted `master` token.
 */
function maskAllowlistedSpans(line, patterns, matchedAllowIds) {
  let masked = line;
  for (const entry of patterns) {
    entry.re.lastIndex = 0;
    if (!entry.re.test(masked)) continue;
    matchedAllowIds?.add(entry.id);
    entry.re.lastIndex = 0;
    masked = masked.replace(entry.re, (m) => ' '.repeat(m.length));
  }
  return masked;
}

/**
 * Scans a single file's UTF-8 content and returns any terminology violations.
 * Optionally tracks which allowlist rule IDs matched (for stale-rule checks).
 */
export function scanFileContent(relPath, content, allowlist, { matchedAllowIds = null } = {}) {
  const normalizedPath = relPath.replace(/\\/g, '/');
  if (allowlist.ruleDefinitionFiles.has(normalizedPath)) {
    return [];
  }
  const ext = extname(normalizedPath).toLowerCase();
  const base = basename(normalizedPath);
  if (allowlist.skipExtensions.has(ext) || allowlist.skipBasenames.has(base)) {
    return [];
  }

  const violations = [];
  const zeroExemption = isZeroExemptionPath(normalizedPath, allowlist);
  const fileLineRules = allowlist.masterAllowFileLinePatterns.filter((entry) => entry.file === normalizedPath);
  const lines = content.split(/\r?\n/);

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    const lineNumber = idx + 1;

    // 1. Unconditional banned Chinese terms (zero exceptions outside rule definition files)
    for (const rule of UNCONDITIONAL_ZH_RULES) {
      rule.re.lastIndex = 0;
      const matches = line.match(rule.re);
      if (!matches) continue;
      violations.push({
        ruleId: rule.id,
        file: normalizedPath,
        line: lineNumber,
        matched: [...new Set(matches)].join(', '),
        snippet: line.trim().slice(0, 140),
        hint: rule.hint,
      });
    }

    // 2. English subservient words (tokenizing underscores and camelCase)
    const maskedForPolicy = zeroExemption ? line : maskAllowlistedSpans(line, fileLineRules, matchedAllowIds);
    const enHits = findEnglishSubservientTokens(maskedForPolicy);
    if (enHits.length > 0) {
      violations.push({
        ruleId: 'en-subservient-role',
        file: normalizedPath,
        line: lineNumber,
        matched: [...new Set(enHits)].join(', '),
        snippet: line.trim().slice(0, 140),
        hint: 'Avoid subservient role terminology; use user, member, or host owner/admin by context.',
      });
    }

    // 3. Contextual `master` check (per-span masking prevents same-line smuggling)
    MASTER_TOKEN_RE.lastIndex = 0;
    if (!MASTER_TOKEN_RE.test(line)) continue;

    let remainder = line;
    if (!zeroExemption) {
      remainder = maskAllowlistedSpans(remainder, fileLineRules, matchedAllowIds);
      remainder = maskAllowlistedSpans(remainder, allowlist.masterAllowLinePatterns, matchedAllowIds);
    }

    MASTER_TOKEN_RE.lastIndex = 0;
    const unallowedMasterMatches = remainder.match(MASTER_TOKEN_RE);
    if (unallowedMasterMatches) {
      violations.push({
        ruleId: 'en-master-context',
        file: normalizedPath,
        line: lineNumber,
        matched: [...new Set(unallowedMasterMatches)].join(', '),
        snippet: line.trim().slice(0, 140),
        hint: zeroExemption
          ? 'Zero-exemption UI/prompt path: do not use "master" here; use "user", display name, or neutral wording.'
          : 'Unallowlisted "master" usage: replace person/role references with "user"/"host owner", or justify technical usage in scripts/terminology-allowlist.json.',
      });
    }
  }

  return violations;
}

function git(args, { cwd, allowFail = false, buffer = false } = {}) {
  try {
    return execFileSync('git', ['-c', 'core.quotepath=false', ...args], {
      cwd,
      encoding: buffer ? undefined : 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    if (allowFail) return buffer ? Buffer.alloc(0) : '';
    throw err;
  }
}

export function runTerminologyCheck({
  cwd = DEFAULT_ROOT,
  mode = 'all',
  pushRange = '',
  pushCommit = '',
  allowlistPath,
} = {}) {
  const resolvedAllowlistPath = resolveAllowlistPath(cwd, allowlistPath);
  const allowlist = loadAllowlist(resolvedAllowlistPath);
  const matchedAllowIds = new Set();
  const violations = [];
  let files = [];

  if (mode === 'all') {
    const raw = git(['ls-files', '-z'], { cwd, buffer: true });
    files = raw.toString('utf8').split('\0').filter(Boolean);
  } else if (mode === 'staged') {
    const raw = git(['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z'], {
      cwd,
      buffer: true,
    });
    files = raw.toString('utf8').split('\0').filter(Boolean);
  } else if (mode === 'push') {
    if (!pushRange && !pushCommit) {
      throw new Error('push mode requires --push-range or --push-commit');
    }
    const raw = pushRange.includes('..')
      ? git(['diff', '--name-only', '--diff-filter=ACMR', '-z', pushRange], {
          cwd,
          buffer: true,
        })
      : git(['ls-tree', '-r', '--name-only', '-z', pushCommit || pushRange], {
          cwd,
          buffer: true,
        });
    files = raw.toString('utf8').split('\0').filter(Boolean);
  }

  for (const relPath of files) {
    const ext = extname(relPath).toLowerCase();
    const base = basename(relPath);
    if (allowlist.skipExtensions.has(ext) || allowlist.skipBasenames.has(base)) continue;

    let buf;
    if (mode === 'staged') {
      buf = git(['show', `:${relPath}`], { cwd, allowFail: true, buffer: true });
    } else if (mode === 'push') {
      buf = git(['show', `${pushCommit || pushRange || 'HEAD'}:${relPath}`], { cwd, allowFail: true, buffer: true });
    } else {
      const abs = join(cwd, relPath);
      if (!existsSync(abs)) continue;
      buf = readFileSync(abs);
    }

    if (!buf || buf.length === 0 || buf.includes(0)) continue;
    const text = buf.toString('utf8');
    violations.push(...scanFileContent(relPath, text, allowlist, { matchedAllowIds }));
  }

  const staleAllowlistIds = [];
  if (mode === 'all') {
    for (const entry of [...allowlist.masterAllowLinePatterns, ...allowlist.masterAllowFileLinePatterns]) {
      if (!matchedAllowIds.has(entry.id)) {
        staleAllowlistIds.push(entry.id);
      }
    }
  }

  return {
    scannedFiles: files.length,
    violations,
    staleAllowlistIds,
  };
}

function main() {
  const args = process.argv.slice(2);
  let cwd = DEFAULT_ROOT;
  let mode = 'all';
  let pushRange = '';
  let pushCommit = '';

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--cwd') cwd = resolve(args[++i]);
    else if (arg === '--all') mode = 'all';
    else if (arg === '--staged') mode = 'staged';
    else if (arg === '--push-range') {
      mode = 'push';
      pushRange = args[++i] ?? '';
    } else if (arg === '--push-commit') {
      pushCommit = args[++i] ?? '';
    }
  }

  const result = runTerminologyCheck({ cwd, mode, pushRange, pushCommit });

  if (result.violations.length > 0 || result.staleAllowlistIds.length > 0) {
    console.error('\n[check:terminology] BLOCKED — terminology violations detected:\n');
    for (const v of result.violations.slice(0, 50)) {
      console.error(`  - [${v.ruleId}] ${v.file}:${v.line} (${v.matched})`);
      console.error(`      ${v.snippet}`);
      console.error(`      ${v.hint}`);
    }
    if (result.violations.length > 50) {
      console.error(`  ... and ${result.violations.length - 50} more violation(s).`);
    }
    if (result.staleAllowlistIds.length > 0) {
      console.error('\n  Stale allowlist entries (no longer matched in repo — remove them):');
      for (const id of result.staleAllowlistIds) {
        console.error(`    - ${id}`);
      }
    }
    console.error('\nSee AGENTS.md ("Terminology and User Addressing") for approved terminology.\n');
    process.exit(1);
  }

  console.log(`[check:terminology] PASS — scanned ${result.scannedFiles} file(s), 0 terminology violations.`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
