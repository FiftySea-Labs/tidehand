#!/usr/bin/env node
/**
 * Developer CLI helper for tailing and filtering TideHand NDJSON logs.
 *
 * Usage:
 *   pnpm logs:tail [--stream app|runtime|all] [--level trace|debug|info|warn|error|fatal]
 *                  [--scope <prefix>] [--run <runId>] [--lines 80] [--follow] [--dir <path>]
 */

import { existsSync, readdirSync, readFileSync, statSync, watch } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const LEVEL_RANK = { trace: 10, debug: 20, info: 30, warn: 40, error: 50, fatal: 60 };
const COLORS = {
  reset: '\x1b[0m',
  dim: '\x1b[2m',
  cyan: '\x1b[36m',
  yellow: '\x1b[33m',
  red: '\x1b[31m',
  magenta: '\x1b[35m',
  gray: '\x1b[90m',
};

function defaultLogDir() {
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'TideHand', 'logs');
  if (process.platform === 'win32') return join(process.env.APPDATA || homedir(), 'TideHand', 'logs');
  return join(homedir(), '.config', 'TideHand', 'logs');
}

function parseArgs(argv) {
  const opts = {
    stream: 'all',
    level: 'trace',
    scope: '',
    runId: '',
    lines: 80,
    follow: false,
    dir: defaultLogDir(),
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--stream' && argv[i + 1]) opts.stream = argv[++i];
    else if (arg === '--level' && argv[i + 1]) opts.level = argv[++i].toLowerCase();
    else if (arg === '--scope' && argv[i + 1]) opts.scope = argv[++i].toLowerCase();
    else if (arg === '--run' && argv[i + 1]) opts.runId = argv[++i];
    else if (arg === '--lines' && argv[i + 1]) opts.lines = Math.max(1, Number(argv[++i]) || 80);
    else if (arg === '--dir' && argv[i + 1]) opts.dir = argv[++i];
    else if (arg === '--follow' || arg === '-f') opts.follow = true;
  }
  return opts;
}

function levelColor(level) {
  if (level === 'fatal' || level === 'error') return COLORS.red;
  if (level === 'warn') return COLORS.yellow;
  if (level === 'info') return COLORS.cyan;
  return COLORS.gray;
}

function matches(rec, opts) {
  if (!rec || typeof rec !== 'object') return false;
  if (opts.stream !== 'all' && rec.stream !== opts.stream) return false;
  const minRank = LEVEL_RANK[opts.level] ?? 10;
  if ((LEVEL_RANK[rec.level] ?? 30) < minRank) return false;
  if (
    opts.scope &&
    !String(rec.scope ?? '')
      .toLowerCase()
      .includes(opts.scope)
  )
    return false;
  if (opts.runId && rec.ctx?.runId !== opts.runId) return false;
  return true;
}

function formatRecord(rec) {
  const time = String(rec.iso ?? '').slice(11, 23);
  const lvl = `${levelColor(rec.level)}${String(rec.level ?? 'info')
    .toUpperCase()
    .padEnd(5, ' ')}${COLORS.reset}`;
  const scope = `${COLORS.magenta}${rec.scope}${COLORS.reset}`;
  const runPart = rec.ctx?.runId ? ` ${COLORS.dim}run=${String(rec.ctx.runId).slice(0, 8)}${COLORS.reset}` : '';
  const refPart = rec.ctx?.errRef ? ` ${COLORS.yellow}ref=${rec.ctx.errRef}${COLORS.reset}` : '';
  const dataPart = rec.data ? ` ${COLORS.dim}${JSON.stringify(rec.data)}${COLORS.reset}` : '';
  return `${COLORS.dim}${time}${COLORS.reset} ${lvl} [${scope}]${runPart}${refPart} ${rec.msg}${dataPart}`;
}

function listTargetFiles(dir, stream) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith('.ndjson') && (stream === 'all' || name.startsWith(`${stream}-`)))
    .map((name) => ({ name, path: join(dir, name), mtimeMs: statSync(join(dir, name)).mtimeMs }))
    .sort((a, b) => a.mtimeMs - b.mtimeMs);
}

const opts = parseArgs(process.argv.slice(2));
if (!existsSync(opts.dir)) {
  console.error(`TideHand logs directory not found: ${opts.dir}`);
  process.exit(1);
}

const files = listTargetFiles(opts.dir, opts.stream).slice(-4);
const initial = [];
const offsets = new Map();
for (const file of files) {
  const raw = readFileSync(file.path, 'utf8');
  offsets.set(file.path, Buffer.byteLength(raw, 'utf8'));
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const rec = JSON.parse(line);
      if (matches(rec, opts)) initial.push(rec);
    } catch {
      /* ignore */
    }
  }
}

initial.sort((a, b) => (a.ts ?? 0) - (b.ts ?? 0));
for (const rec of initial.slice(-opts.lines)) {
  console.log(formatRecord(rec));
}

if (opts.follow) {
  console.error(`${COLORS.dim}--- Watching ${opts.dir} (Ctrl+C to stop) ---${COLORS.reset}`);
  watch(opts.dir, (_event, filename) => {
    if (!filename || !filename.endsWith('.ndjson')) return;
    if (opts.stream !== 'all' && !filename.startsWith(`${opts.stream}-`)) return;
    const fullPath = join(opts.dir, filename);
    if (!existsSync(fullPath)) return;
    const size = statSync(fullPath).size;
    const prev = offsets.get(fullPath) ?? 0;
    const start = size < prev ? 0 : prev;
    if (size === start) return;
    const buf = readFileSync(fullPath).subarray(start);
    offsets.set(fullPath, size);
    for (const line of buf.toString('utf8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const rec = JSON.parse(line);
        if (matches(rec, opts)) console.log(formatRecord(rec));
      } catch {
        /* ignore */
      }
    }
  });
}
