import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { McpAuthKind, McpTransportKind } from '../../shared/app-catalog';
import { HostError, type Data } from '../../shared/host';
import { isLoopbackHostname, normalizeRemoteMcpUrl } from './mcp-http';

export type McpImportSource =
  | 'json'
  | 'claude'
  | 'claude_desktop'
  | 'cursor'
  | 'codex'
  | 'opencode'
  | 'gemini'
  | 'workspace';

export interface McpImportPreviewItem {
  key: string;
  name: string;
  source: McpImportSource;
  sourcePath?: string;
  transport: McpTransportKind;
  url?: string;
  authKind?: McpAuthKind;
  command?: string;
  args?: string[];
  cwd?: string;
  envKeys: string[];
  secretEnvKeys: string[];
  headerKeys: string[];
  secretHeaderKeys: string[];
  duplicateOf?: { id: string; name: string };
  warnings: string[];
  valid: boolean;
  error?: string;
}

export interface ParsedMcpImportEntry {
  preview: McpImportPreviewItem;
  env: Record<string, string>;
  secretEnv: Record<string, string>;
  headers: Record<string, string>;
  secretHeaders: Record<string, string>;
}

export interface ExistingMcpSummary {
  id: string;
  name: string;
  transport: McpTransportKind;
  url?: string;
  command?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  secretNames?: string[];
  headers?: Record<string, string>;
  secretHeaderNames?: string[];
  authKind?: McpAuthKind;
}

const MAX_IMPORT_BYTES = 512 * 1024;
const MAX_IMPORT_ENTRIES = 50;
const ENV_NAME_RE = /^[A-Z_][A-Z_0-9]{0,63}$/;
const FORBIDDEN_ENV_RE = /^(?:PATH|HOME|PWD|ENV|BASH_ENV|NODE_OPTIONS|ELECTRON_.*|DYLD_.*|LD_.*|XDG_.*)$/;
const SECRET_ENV_RE = /TOKEN|KEY|PASS|AUTH|SECRET/i;
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const SECRET_HEADER_RE = /authorization|token|key|secret|cookie|password/i;
const FORBIDDEN_HEADERS = new Set(['host', 'content-length', 'transfer-encoding']);

function humanizeServerKey(raw: string): string {
  const cleaned = raw.trim();
  if (!cleaned) return 'Imported MCP';
  return cleaned.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
}

function asRecord(value: unknown): Data | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Data) : undefined;
}

function isEphemeralLoopbackProxyUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return isLoopbackHostname(parsed.hostname) && /^\/mcp\/[a-f0-9]{16,}/i.test(parsed.pathname);
  } catch {
    return false;
  }
}

function findDuplicate(
  candidate: { name: string; transport: McpTransportKind; url?: string; command?: string; args?: string[] },
  existing: readonly ExistingMcpSummary[],
): { id: string; name: string } | undefined {
  for (const row of existing) {
    if (candidate.transport === 'http' && row.transport === 'http' && candidate.url && row.url) {
      if (candidate.url.replace(/\/+$/u, '') === row.url.replace(/\/+$/u, '')) {
        return { id: row.id, name: row.name };
      }
    }
    if (candidate.transport === 'stdio' && row.transport === 'stdio' && candidate.command && row.command) {
      const sameArgs = JSON.stringify(candidate.args ?? []) === JSON.stringify(row.args ?? []);
      const rowBase = row.command.split('/').at(-1) ?? row.command;
      const candBase = candidate.command.split('/').at(-1) ?? candidate.command;
      if (sameArgs && (row.command === candidate.command || rowBase === candBase)) {
        return { id: row.id, name: row.name };
      }
    }
  }
  const lowerName = candidate.name.trim().toLowerCase();
  const byName = existing.find((row) => row.name.trim().toLowerCase() === lowerName);
  return byName ? { id: byName.id, name: byName.name } : undefined;
}

function classifyEnvMap(
  raw: unknown,
  warnings: string[],
): { env: Record<string, string>; secretEnv: Record<string, string> } {
  const env: Record<string, string> = {};
  const secretEnv: Record<string, string> = {};
  const rec = asRecord(raw);
  if (!rec) return { env, secretEnv };
  for (const [rawKey, rawVal] of Object.entries(rec)) {
    const key = rawKey.trim();
    if (typeof rawVal !== 'string' || rawVal.includes('\0')) continue;
    if (!ENV_NAME_RE.test(key) || FORBIDDEN_ENV_RE.test(key)) {
      warnings.push(`Skipped restricted or invalid env var "${key}".`);
      continue;
    }
    if (SECRET_ENV_RE.test(key)) {
      if (rawVal.trim()) secretEnv[key] = rawVal;
      else warnings.push(`Secret env var "${key}" is empty and will need a value after import.`);
    } else {
      env[key] = rawVal;
    }
  }
  return { env, secretEnv };
}

function classifyHeaderMap(
  raw: unknown,
  warnings: string[],
): { headers: Record<string, string>; secretHeaders: Record<string, string> } {
  const headers: Record<string, string> = {};
  const secretHeaders: Record<string, string> = {};
  const rec = asRecord(raw);
  if (!rec) return { headers, secretHeaders };
  for (const [rawKey, rawVal] of Object.entries(rec)) {
    const key = rawKey.trim();
    if (typeof rawVal !== 'string' || /[\r\n\0]/.test(rawVal)) continue;
    if (!HEADER_NAME_RE.test(key) || key.length > 80 || FORBIDDEN_HEADERS.has(key.toLowerCase())) {
      warnings.push(`Skipped invalid header "${key}".`);
      continue;
    }
    if (SECRET_HEADER_RE.test(key)) {
      if (rawVal.trim()) secretHeaders[key] = rawVal;
      else warnings.push(`Secret header "${key}" is empty and will need a value after import.`);
    } else {
      headers[key] = rawVal;
    }
  }
  return { headers, secretHeaders };
}

function normalizeServerEntry(
  key: string,
  rawObj: Data,
  source: McpImportSource,
  existing: readonly ExistingMcpSummary[],
  sourcePath?: string,
): ParsedMcpImportEntry | null {
  if (rawObj.disabled === true || rawObj.enabled === false) {
    return null;
  }

  const name =
    typeof rawObj.name === 'string' && rawObj.name.trim() ? rawObj.name.trim().slice(0, 120) : humanizeServerKey(key);
  const warnings: string[] = [];
  const rawUrl =
    typeof rawObj.url === 'string'
      ? rawObj.url.trim()
      : typeof rawObj.serverUrl === 'string'
        ? rawObj.serverUrl.trim()
        : typeof rawObj.httpUrl === 'string'
          ? rawObj.httpUrl.trim()
          : '';
  const rawCommand = typeof rawObj.command === 'string' ? rawObj.command.trim() : '';

  if (rawUrl) {
    if (isEphemeralLoopbackProxyUrl(rawUrl)) {
      return null;
    }
    let upstreamUrl: string;
    try {
      upstreamUrl = normalizeRemoteMcpUrl(rawUrl).upstreamUrl;
    } catch {
      return {
        preview: {
          key,
          name,
          source,
          ...(sourcePath ? { sourcePath } : {}),
          transport: 'http',
          url: rawUrl,
          envKeys: [],
          secretEnvKeys: [],
          headerKeys: [],
          secretHeaderKeys: [],
          warnings,
          valid: false,
          error: 'MCP_URL_INVALID',
        },
        env: {},
        secretEnv: {},
        headers: {},
        secretHeaders: {},
      };
    }

    const combinedHeaders: Data = {
      ...(asRecord(rawObj.headers) ?? {}),
      ...(asRecord(rawObj.http_headers) ?? {}),
    };
    const { headers, secretHeaders } = classifyHeaderMap(combinedHeaders, warnings);
    const hasHeaders = Object.keys(headers).length > 0 || Object.keys(secretHeaders).length > 0;
    const rawAuth = typeof rawObj.authKind === 'string' ? rawObj.authKind : '';
    const authKind: McpAuthKind =
      rawAuth === 'oauth' || rawAuth === 'headers' || rawAuth === 'none'
        ? rawAuth
        : hasHeaders
          ? 'headers'
          : upstreamUrl.startsWith('https://')
            ? 'oauth'
            : 'none';

    const duplicateOf = findDuplicate({ name, transport: 'http', url: upstreamUrl }, existing);
    return {
      preview: {
        key,
        name,
        source,
        ...(sourcePath ? { sourcePath } : {}),
        transport: 'http',
        url: upstreamUrl,
        authKind,
        envKeys: [],
        secretEnvKeys: [],
        headerKeys: Object.keys(headers),
        secretHeaderKeys: Object.keys(secretHeaders),
        ...(duplicateOf ? { duplicateOf } : {}),
        warnings,
        valid: true,
      },
      env: {},
      secretEnv: {},
      headers,
      secretHeaders,
    };
  }

  if (rawCommand) {
    const rawArgs = Array.isArray(rawObj.args)
      ? rawObj.args.filter((part): part is string => typeof part === 'string' && !part.includes('\0')).slice(0, 60)
      : [];
    const cwd = typeof rawObj.cwd === 'string' && rawObj.cwd.trim() ? rawObj.cwd.trim() : undefined;
    const { env, secretEnv } = classifyEnvMap(rawObj.env, warnings);
    const duplicateOf = findDuplicate({ name, transport: 'stdio', command: rawCommand, args: rawArgs }, existing);
    return {
      preview: {
        key,
        name,
        source,
        ...(sourcePath ? { sourcePath } : {}),
        transport: 'stdio',
        command: rawCommand,
        args: rawArgs,
        ...(cwd ? { cwd } : {}),
        envKeys: Object.keys(env),
        secretEnvKeys: Object.keys(secretEnv),
        headerKeys: [],
        secretHeaderKeys: [],
        ...(duplicateOf ? { duplicateOf } : {}),
        warnings,
        valid: true,
      },
      env,
      secretEnv,
      headers: {},
      secretHeaders: {},
    };
  }

  return null;
}

/**
 * Parses standard MCP JSON formats:
 * - `{ "mcpServers": { "name": { ... } } }` (Claude Desktop / Cursor / Windsurf)
 * - `{ "servers": { "name": { ... } } }` (VS Code `.vscode/mcp.json`)
 * - Single server object `{ "command" | "url": ... }`
 * - Array of server objects
 */
export function parseMcpImportJson(
  rawJson: string,
  existing: readonly ExistingMcpSummary[] = [],
  source: McpImportSource = 'json',
  sourcePath?: string,
): ParsedMcpImportEntry[] {
  if (typeof rawJson !== 'string' || !rawJson.trim()) {
    throw new HostError('INVALID_INPUT', { reason: 'Empty MCP configuration JSON.' });
  }
  if (Buffer.byteLength(rawJson, 'utf8') > MAX_IMPORT_BYTES) {
    throw new HostError('INVALID_INPUT', { reason: 'MCP configuration JSON exceeds 512 KB limit.' });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new HostError('INVALID_INPUT', { reason: 'Malformed JSON configuration.' });
  }

  const pairs: Array<[string, Data]> = [];
  if (Array.isArray(parsed)) {
    parsed.forEach((item, idx) => {
      const rec = asRecord(item);
      if (rec)
        pairs.push([typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : `server-${idx + 1}`, rec]);
    });
  } else {
    const root = asRecord(parsed);
    if (!root) throw new HostError('INVALID_INPUT', { reason: 'Expected a JSON object or array.' });
    const container = asRecord(root.mcpServers) ?? asRecord(root.servers);
    if (container) {
      for (const [key, val] of Object.entries(container)) {
        const rec = asRecord(val);
        if (rec) pairs.push([key, rec]);
      }
    } else if (typeof root.command === 'string' || typeof root.url === 'string' || typeof root.serverUrl === 'string') {
      const key = typeof root.name === 'string' && root.name.trim() ? root.name.trim() : 'custom-mcp';
      pairs.push([key, root]);
    } else {
      // Allow bare map `{ "github": { "command": ... }, "notion": { "url": ... } }`.
      for (const [key, val] of Object.entries(root)) {
        const rec = asRecord(val);
        if (
          rec &&
          (typeof rec.command === 'string' || typeof rec.url === 'string' || typeof rec.serverUrl === 'string')
        ) {
          pairs.push([key, rec]);
        }
      }
    }
  }

  const out: ParsedMcpImportEntry[] = [];
  for (const [key, rec] of pairs.slice(0, MAX_IMPORT_ENTRIES)) {
    const normalized = normalizeServerEntry(key, rec, source, existing, sourcePath);
    if (normalized) out.push(normalized);
  }
  return out;
}

function stripTomlComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inDouble && ch === '\\') {
      escaped = true;
      continue;
    }
    if (!inSingle && ch === '"') {
      inDouble = !inDouble;
      continue;
    }
    if (!inDouble && ch === "'") {
      inSingle = !inSingle;
      continue;
    }
    if (!inSingle && !inDouble && ch === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}

function parseTomlValue(raw: string): unknown {
  const val = raw.trim();
  if (!val) return '';
  if (val === 'true') return true;
  if (val === 'false') return false;
  if (/^-?\d+(?:\.\d+)?$/.test(val)) return Number(val);
  if (val.startsWith('"') && val.endsWith('"')) {
    try {
      return JSON.parse(val);
    } catch {
      return val.slice(1, -1);
    }
  }
  if (val.startsWith("'") && val.endsWith("'")) {
    return val.slice(1, -1);
  }
  if (val.startsWith('[') && val.endsWith(']')) {
    // Parse simple TOML string arrays (handles single- or double-quoted strings).
    const inner = val.slice(1, -1).trim();
    if (!inner) return [];
    const items: string[] = [];
    let current = '';
    let inSingle = false;
    let inDouble = false;
    let escaped = false;
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i]!;
      if (escaped) {
        current += ch;
        escaped = false;
        continue;
      }
      if (inDouble && ch === '\\') {
        current += ch;
        escaped = true;
        continue;
      }
      if (!inSingle && ch === '"') {
        inDouble = !inDouble;
        current += ch;
        continue;
      }
      if (!inDouble && ch === "'") {
        inSingle = !inSingle;
        current += ch;
        continue;
      }
      if (!inSingle && !inDouble && ch === ',') {
        const parsed = parseTomlValue(current);
        if (typeof parsed === 'string') items.push(parsed);
        current = '';
        continue;
      }
      current += ch;
    }
    if (current.trim()) {
      const parsed = parseTomlValue(current);
      if (typeof parsed === 'string') items.push(parsed);
    }
    return items;
  }
  return val;
}

function parseTomlSectionSegments(header: string): string[] {
  const segments: string[] = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < header.length; i++) {
    const ch = header[i]!;
    if (!inSingle && ch === '"') {
      inDouble = !inDouble;
      continue;
    }
    if (!inDouble && ch === "'") {
      inSingle = !inSingle;
      continue;
    }
    if (!inSingle && !inDouble && ch === '.') {
      if (current.trim()) segments.push(current.trim());
      current = '';
      continue;
    }
    current += ch;
  }
  if (current.trim()) segments.push(current.trim());
  return segments;
}

/**
 * Lightweight, zero-dependency parser for `[mcp_servers.<name>]` sections in
 * Codex `config.toml` (including nested `.env` and `.http_headers` sub-tables).
 */
export function parseCodexMcpToml(
  rawToml: string,
  existing: readonly ExistingMcpSummary[] = [],
  sourcePath?: string,
): ParsedMcpImportEntry[] {
  if (Buffer.byteLength(rawToml, 'utf8') > MAX_IMPORT_BYTES) return [];
  const servers = new Map<string, Data>();
  let currentServer: string | undefined;
  let currentSubTable: 'env' | 'http_headers' | undefined;
  let pendingKey: string | undefined;
  let pendingValue = '';

  const assign = (key: string, value: unknown) => {
    if (!currentServer) return;
    const rec = servers.get(currentServer) ?? {};
    if (currentSubTable) {
      const sub = asRecord(rec[currentSubTable]) ?? {};
      sub[key] = value;
      rec[currentSubTable] = sub;
    } else {
      rec[key] = value;
    }
    servers.set(currentServer, rec);
  };

  for (const rawLine of rawToml.split(/\r?\n/u)) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;

    if (pendingKey) {
      pendingValue += ' ' + line;
      if (line.includes(']')) {
        assign(pendingKey, parseTomlValue(pendingValue));
        pendingKey = undefined;
        pendingValue = '';
      }
      continue;
    }

    if (line.startsWith('[') && line.endsWith(']') && !line.startsWith('[[')) {
      const segs = parseTomlSectionSegments(line.slice(1, -1).trim());
      if (segs[0] === 'mcp_servers' && segs[1]) {
        currentServer = segs[1];
        currentSubTable = segs[2] === 'env' || segs[2] === 'http_headers' ? segs[2] : undefined;
        if (!servers.has(currentServer)) servers.set(currentServer, {});
      } else {
        currentServer = undefined;
        currentSubTable = undefined;
      }
      continue;
    }

    if (!currentServer) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const rawKey = line
      .slice(0, eq)
      .trim()
      .replace(/^["']|["']$/gu, '');
    const rawVal = line.slice(eq + 1).trim();
    if (rawVal.startsWith('[') && !rawVal.endsWith(']')) {
      pendingKey = rawKey;
      pendingValue = rawVal;
      continue;
    }
    assign(rawKey, parseTomlValue(rawVal));
  }

  const out: ParsedMcpImportEntry[] = [];
  for (const [key, rec] of servers.entries()) {
    if (out.length >= MAX_IMPORT_ENTRIES) break;
    const normalized = normalizeServerEntry(key, rec, 'codex', existing, sourcePath);
    if (normalized) out.push(normalized);
  }
  return out;
}

/**
 * Parses OpenCode `opencode.json` `mcp` map entries:
 * - `{ type: "local", command: ["npx", "-y", "..."], environment?: { ... }, enabled?: boolean }`
 * - `{ type: "remote", url: "https://...", headers?: { ... }, enabled?: boolean }`
 */
export function parseOpenCodeMcpJson(
  rawJson: string,
  existing: readonly ExistingMcpSummary[] = [],
  sourcePath?: string,
): ParsedMcpImportEntry[] {
  if (typeof rawJson !== 'string' || !rawJson.trim()) return [];
  if (Buffer.byteLength(rawJson, 'utf8') > MAX_IMPORT_BYTES) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return [];
  }
  const root = asRecord(parsed);
  const mcpMap = asRecord(root?.mcp);
  if (!mcpMap) return [];

  const out: ParsedMcpImportEntry[] = [];
  for (const [key, val] of Object.entries(mcpMap).slice(0, MAX_IMPORT_ENTRIES)) {
    const rec = asRecord(val);
    if (!rec || rec.enabled === false || rec.disabled === true) continue;
    let adapted: Data | undefined;
    if (rec.type === 'local' || Array.isArray(rec.command)) {
      const cmdParts = Array.isArray(rec.command)
        ? rec.command.filter((part): part is string => typeof part === 'string' && !part.includes('\0'))
        : typeof rec.command === 'string' && rec.command.trim()
          ? [rec.command.trim(), ...(Array.isArray(rec.args) ? (rec.args as string[]) : [])]
          : [];
      if (cmdParts.length === 0) continue;
      adapted = {
        command: cmdParts[0],
        args: cmdParts.slice(1),
        ...(typeof rec.cwd === 'string' ? { cwd: rec.cwd } : {}),
        ...(asRecord(rec.environment) || asRecord(rec.env)
          ? { env: { ...(asRecord(rec.environment) ?? {}), ...(asRecord(rec.env) ?? {}) } }
          : {}),
      };
    } else if (rec.type === 'remote' || typeof rec.url === 'string') {
      adapted = {
        url: rec.url,
        ...(asRecord(rec.headers) ? { headers: rec.headers } : {}),
      };
    }
    if (!adapted) continue;
    const normalized = normalizeServerEntry(key, adapted, 'opencode', existing, sourcePath);
    if (normalized) out.push(normalized);
  }
  return out;
}

function resolveClaudeDesktopConfigPath(home: string, platform: NodeJS.Platform, appDataDir?: string): string {
  if (platform === 'darwin') {
    return join(home, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json');
  }
  if (platform === 'win32') {
    const base = appDataDir ?? process.env.APPDATA ?? join(home, 'AppData', 'Roaming');
    return join(base, 'Claude', 'claude_desktop_config.json');
  }
  return join(home, '.config', 'Claude', 'claude_desktop_config.json');
}

/**
 * Read-only scan of standard local CLI & workspace MCP configuration files:
 * - `~/.claude.json`
 * - Claude Desktop `claude_desktop_config.json`
 * - `~/.cursor/mcp.json`
 * - `~/.codex/config.toml`
 * - `~/.config/opencode/opencode.json`
 * - `~/.gemini/settings.json`
 * - `<workspace>/.mcp.json` (for supplied bound workspaces)
 */
export function discoverLocalCliMcpConfigs(
  existing: readonly ExistingMcpSummary[] = [],
  options?: {
    homeDir?: string;
    platform?: NodeJS.Platform;
    appDataDir?: string;
    workspacePaths?: readonly string[];
  },
): { sourcesScanned: string[]; entries: ParsedMcpImportEntry[] } {
  const home = options?.homeDir ?? process.env.HOME ?? homedir();
  const platform = options?.platform ?? process.platform;
  const sourcesScanned: string[] = [];
  const entries: ParsedMcpImportEntry[] = [];
  if (!home) return { sourcesScanned, entries };

  const jsonCandidates: Array<{ source: 'claude' | 'claude_desktop' | 'cursor' | 'gemini'; path: string }> = [
    { source: 'claude', path: join(home, '.claude.json') },
    { source: 'claude_desktop', path: resolveClaudeDesktopConfigPath(home, platform, options?.appDataDir) },
    { source: 'cursor', path: join(home, '.cursor', 'mcp.json') },
    { source: 'gemini', path: join(home, '.gemini', 'settings.json') },
  ];

  const readBoundedConfig = (filePath: string): string | undefined => {
    try {
      const info = statSync(filePath);
      if (!info.isFile() || info.size > MAX_IMPORT_BYTES) return undefined;
      return readFileSync(filePath, 'utf8');
    } catch {
      return undefined;
    }
  };

  for (const cand of jsonCandidates) {
    if (!existsSync(cand.path)) continue;
    sourcesScanned.push(cand.path);
    try {
      const raw = readBoundedConfig(cand.path);
      if (!raw) continue;
      const parsed = JSON.parse(raw) as Data;
      const mcpServers = asRecord(parsed?.mcpServers);
      if (!mcpServers || Object.keys(mcpServers).length === 0) continue;
      entries.push(...parseMcpImportJson(JSON.stringify({ mcpServers }), existing, cand.source, cand.path));
    } catch {
      // Ignore unreadable or malformed external config files.
    }
  }

  const codexPath = join(home, '.codex', 'config.toml');
  if (existsSync(codexPath)) {
    sourcesScanned.push(codexPath);
    try {
      const raw = readBoundedConfig(codexPath);
      if (raw) entries.push(...parseCodexMcpToml(raw, existing, codexPath));
    } catch {
      // Ignore unreadable external config files.
    }
  }

  const openCodePath = join(home, '.config', 'opencode', 'opencode.json');
  if (existsSync(openCodePath)) {
    sourcesScanned.push(openCodePath);
    try {
      const raw = readBoundedConfig(openCodePath);
      if (raw) entries.push(...parseOpenCodeMcpJson(raw, existing, openCodePath));
    } catch {
      // Ignore unreadable or malformed external config files.
    }
  }

  const seenWorkspaceFiles = new Set<string>();
  for (const wsPath of options?.workspacePaths ?? []) {
    if (typeof wsPath !== 'string' || !wsPath.trim()) continue;
    const mcpJsonPath = join(wsPath.trim(), '.mcp.json');
    if (seenWorkspaceFiles.has(mcpJsonPath) || !existsSync(mcpJsonPath)) continue;
    seenWorkspaceFiles.add(mcpJsonPath);
    sourcesScanned.push(mcpJsonPath);
    try {
      const raw = readBoundedConfig(mcpJsonPath);
      if (!raw) continue;
      const parsed = JSON.parse(raw) as Data;
      const container = asRecord(parsed?.mcpServers) ?? asRecord(parsed?.servers);
      if (!container || Object.keys(container).length === 0) continue;
      entries.push(
        ...parseMcpImportJson(JSON.stringify({ mcpServers: container }), existing, 'workspace', mcpJsonPath),
      );
    } catch {
      // Ignore unreadable or malformed workspace .mcp.json files.
    }
  }

  return { sourcesScanned, entries };
}

/**
 * Exports installed MCP servers into standard `{ "mcpServers": { ... } }` JSON,
 * replacing every secret env var and secret header value with an empty string
 * placeholder so exports never leak credentials.
 */
export function exportMcpServersRedactedJson(servers: readonly ExistingMcpSummary[]): string {
  const mcpServers: Record<string, Record<string, unknown>> = {};
  const usedKeys = new Set<string>();

  for (const server of servers) {
    const baseKey =
      server.name
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/gu, '-')
        .replace(/^-+|-+$/gu, '') || 'mcp-server';
    let key = baseKey;
    let suffix = 2;
    while (usedKeys.has(key)) {
      key = `${baseKey}-${suffix++}`;
    }
    usedKeys.add(key);

    if (server.transport === 'http' && server.url) {
      const headers: Record<string, string> = { ...(server.headers ?? {}) };
      for (const secretName of server.secretHeaderNames ?? []) {
        headers[secretName] = '';
      }
      mcpServers[key] = {
        type: 'http',
        url: server.url,
        ...(server.authKind ? { authKind: server.authKind } : {}),
        ...(Object.keys(headers).length ? { headers } : {}),
      };
    } else if (server.command) {
      const env: Record<string, string> = { ...(server.env ?? {}) };
      for (const secretName of server.secretNames ?? []) {
        env[secretName] = '';
      }
      mcpServers[key] = {
        command: server.command,
        args: [...(server.args ?? [])],
        ...(server.cwd ? { cwd: server.cwd } : {}),
        ...(Object.keys(env).length ? { env } : {}),
      };
    }
  }

  return JSON.stringify({ mcpServers }, null, 2);
}
