import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { HostError, type Data, type Handler, type Store } from '../../shared/host';
import { modelProtocol, type ModelProtocol } from '../../shared/provider-presets';
import { runBoundedCatalogRefreshBatch } from './catalog-sync';
import { normalizeBase, readCredentials } from './network';
import { TABLE } from './routes';
import { asText, failureCode, record, str, validModelId, type Connection } from './types';

export type LocalImportSourceId = 'claude-code' | 'codex' | 'opencode' | 'alma' | 'cc-switch';
export type LocalImportIssue = 'missing' | 'readFailed' | 'invalid' | 'limit' | 'unsupported';

export const LOCAL_IMPORT_SOURCES: readonly LocalImportSourceId[] = [
  'claude-code',
  'codex',
  'opencode',
  'alma',
  'cc-switch',
];

const FILE_LIMIT = 4 * 1024 * 1024;
const ENTRY_LIMIT = 50;
const DRAFT_TTL_MS = 5 * 60_000;

export type LocalScanContext = {
  home: string;
  env: Readonly<Record<string, string | undefined>>;
};

type ScannedConfig = {
  name: string;
  kind: 'pi';
  baseUrl: string;
  protocol: ModelProtocol;
  apiKey?: string;
  headers?: Record<string, string>;
  models: Array<{ modelId: string; name: string }>;
};

type ScannedRow = {
  id: number;
  source: LocalImportSourceId;
  ref: string;
  name: string;
  endpoint?: string;
  protocol?: ModelProtocol;
  models: Array<{ modelId: string; name: string }>;
  hasApiKey: boolean;
  keyHint?: string;
  conflict?: { connectionId: string; connectionName: string; kind: 'endpoint' | 'name' };
  disabled?: boolean;
  issue?: LocalImportIssue;
  config?: ScannedConfig;
};

type SourceSummary = {
  source: LocalImportSourceId;
  count: number;
  issue?: LocalImportIssue;
};

export function defaultLocalScanContext(): LocalScanContext {
  return {
    home: homedir(),
    env: {
      CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
      CODEX_HOME: process.env.CODEX_HOME,
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      XDG_DATA_HOME: process.env.XDG_DATA_HOME,
    },
  };
}

class ScanError extends Error {
  constructor(readonly issue: LocalImportIssue) {
    super(issue);
  }
}

/**
 * Strips `//` and block comments from JSONC without evaluating code or mutating strings.
 */
function stripJsonComments(input: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    const next = input[i + 1];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      i++;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < input.length && input[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < input.length && !(input[i] === '*' && input[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out.replace(/,\s*([}\]])/gu, '$1');
}

async function readTextBounded(filePath: string): Promise<string> {
  const handle = await open(filePath, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > FILE_LIMIT) throw new ScanError('limit');
    const buffer = Buffer.alloc(FILE_LIMIT + 1);
    let length = 0;
    while (length < buffer.length) {
      const read = await handle.read(buffer, length, buffer.length - length, null);
      if (!read.bytesRead) break;
      length += read.bytesRead;
    }
    if (length > FILE_LIMIT) throw new ScanError('limit');
    const bytes = buffer.subarray(0, length);
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return decoded.replace(/^\uFEFF/u, '');
  } finally {
    await handle.close();
  }
}

async function readJsonFile(filePath: string): Promise<Data> {
  const text = await readTextBounded(filePath);
  const parsed = JSON.parse(stripJsonComments(text));
  return record(parsed);
}

function readSqliteRows(dbPath: string, sql: string): Data[] {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    return db
      .prepare(sql)
      .all()
      .map((row) => record(row));
  } finally {
    db?.close();
  }
}

/**
 * Minimal safe TOML parser covering top-level keys and `[section]` / `[section.sub]`
 * tables needed for Codex `config.toml` (`model_providers.*`).
 */
function parseSimpleToml(text: string): Data {
  const root: Data = {};
  let current: Data = root;
  for (const rawLine of text.split(/\r?\n/u)) {
    const line = rawLine.replace(/#.*$/u, '').trim();
    if (!line) continue;
    const header = line.match(/^\[([^\]]+)\]$/u);
    if (header) {
      const segments = header[1]
        .split('.')
        .map((part) => part.trim().replace(/^["']|["']$/gu, ''))
        .filter(Boolean);
      let cursor: Data = root;
      for (const segment of segments) {
        if (!cursor[segment] || typeof cursor[segment] !== 'object' || Array.isArray(cursor[segment])) {
          cursor[segment] = {};
        }
        cursor = cursor[segment] as Data;
      }
      current = cursor;
      continue;
    }
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line
      .slice(0, eq)
      .trim()
      .replace(/^["']|["']$/gu, '');
    const rawVal = line.slice(eq + 1).trim();
    if (!key) continue;
    if ((rawVal.startsWith('"') && rawVal.endsWith('"')) || (rawVal.startsWith("'") && rawVal.endsWith("'"))) {
      current[key] = rawVal.slice(1, -1);
    } else if (rawVal === 'true' || rawVal === 'false') {
      current[key] = rawVal === 'true';
    } else if (/^-?\d+(\.\d+)?$/u.test(rawVal)) {
      current[key] = Number(rawVal);
    }
  }
  return root;
}

function maskKeyHint(apiKey: string | undefined): string | undefined {
  if (!apiKey) return undefined;
  const trimmed = apiKey.trim();
  if (trimmed.length < 8) return '••••';
  return `••••${trimmed.slice(-4)}`;
}

function parseModelsList(raw: unknown): Array<{ modelId: string; name: string }> {
  if (!raw) return [];
  if (typeof raw === 'string') {
    try {
      return parseModelsList(JSON.parse(raw));
    } catch {
      const trimmed = raw.trim();
      if (!trimmed) return [];
      try {
        const cleanId = validModelId(trimmed);
        return [{ modelId: cleanId, name: cleanId }];
      } catch {
        return [];
      }
    }
  }
  const pairs: Array<[string, Data]> = Array.isArray(raw)
    ? raw.map((item) => [str(item) ?? str(record(item).id) ?? str(record(item).modelId) ?? '', record(item)])
    : Object.entries(record(raw)).map(([id, value]) => [id, record(value)]);
  const unique = new Map<string, { modelId: string; name: string }>();
  for (const [id, info] of pairs) {
    if (!id || id.length > 256) continue;
    try {
      const cleanId = validModelId(id);
      const name = str(info.name)?.trim() || cleanId;
      unique.set(cleanId, { modelId: cleanId, name: name.slice(0, 256) });
    } catch {
      // Skip invalid model IDs.
    }
  }
  return [...unique.values()].slice(0, 500);
}

function mapWireProtocol(raw: unknown, fallback: ModelProtocol = 'openai-chat'): ModelProtocol {
  const value = str(raw)?.toLowerCase() ?? '';
  if (value.includes('anthropic')) return 'anthropic-messages';
  if (value.includes('responses')) return 'openai-responses';
  if (value.includes('openai') || value.includes('chat')) return 'openai-chat';
  return modelProtocol(fallback);
}

const OFFICIAL_URLS: Record<string, [string, ModelProtocol]> = {
  openai: ['https://api.openai.com/v1', 'openai-responses'],
  anthropic: ['https://api.anthropic.com', 'anthropic-messages'],
  xai: ['https://api.x.ai/v1', 'openai-chat'],
  openrouter: ['https://openrouter.ai/api/v1', 'openai-chat'],
  deepseek: ['https://api.deepseek.com/v1', 'openai-chat'],
  moonshot: ['https://api.moonshot.ai/v1', 'openai-chat'],
};

function buildRow(
  source: LocalImportSourceId,
  ref: string,
  name: string,
  rawBaseUrl: string,
  protocol: ModelProtocol,
  rawApiKey: string | undefined,
  models: Array<{ modelId: string; name: string }>,
  rawHeaders?: unknown,
  disabled?: boolean,
): Omit<ScannedRow, 'id' | 'conflict'> {
  try {
    const baseUrl = normalizeBase(rawBaseUrl);
    const cleanedKey = rawApiKey && !/\{(?:env|file):/u.test(rawApiKey) ? rawApiKey.trim() : undefined;
    const headersObj =
      rawHeaders && typeof rawHeaders === 'string'
        ? (() => {
            try {
              return record(JSON.parse(rawHeaders));
            } catch {
              return undefined;
            }
          })()
        : rawHeaders && typeof rawHeaders === 'object'
          ? record(rawHeaders)
          : undefined;
    const { apiKey, headers } = readCredentials({ apiKey: cleanedKey, headers: headersObj });
    return {
      source,
      ref,
      name: asText(name, 100),
      endpoint: baseUrl,
      protocol,
      models,
      hasApiKey: !!apiKey,
      keyHint: maskKeyHint(apiKey),
      disabled,
      config: { name: asText(name, 100), kind: 'pi', baseUrl, protocol, apiKey, headers, models },
    };
  } catch {
    return {
      source,
      ref,
      name: name.slice(0, 100) || source,
      endpoint: rawBaseUrl || undefined,
      protocol,
      models,
      hasApiKey: !!rawApiKey,
      keyHint: maskKeyHint(rawApiKey),
      disabled,
      issue: 'invalid',
    };
  }
}

async function scanSource(
  source: LocalImportSourceId,
  ctx: LocalScanContext,
): Promise<{
  entries: Array<Omit<ScannedRow, 'id' | 'conflict'>>;
  issue?: LocalImportIssue;
}> {
  const configRoot =
    ctx.env.XDG_CONFIG_HOME && isAbsolute(ctx.env.XDG_CONFIG_HOME)
      ? ctx.env.XDG_CONFIG_HOME
      : join(ctx.home, '.config');
  const dataRoot =
    ctx.env.XDG_DATA_HOME && isAbsolute(ctx.env.XDG_DATA_HOME)
      ? ctx.env.XDG_DATA_HOME
      : join(ctx.home, '.local', 'share');

  try {
    if (source === 'claude-code') {
      const dir =
        ctx.env.CLAUDE_CONFIG_DIR && isAbsolute(ctx.env.CLAUDE_CONFIG_DIR)
          ? ctx.env.CLAUDE_CONFIG_DIR
          : join(ctx.home, '.claude');
      const settings = await readJsonFile(join(dir, 'settings.json'));
      const env = record(settings.env);
      const baseUrl =
        str(env.ANTHROPIC_BASE_URL) ??
        (str(env.ANTHROPIC_AUTH_TOKEN) || str(env.ANTHROPIC_API_KEY) ? 'https://api.anthropic.com' : '');
      const apiKey = str(env.ANTHROPIC_AUTH_TOKEN) ?? str(env.ANTHROPIC_API_KEY);
      if (!baseUrl && !apiKey) return { entries: [] };
      const models = parseModelsList(
        [
          str(settings.model),
          str(env.ANTHROPIC_MODEL),
          str(env.ANTHROPIC_DEFAULT_SONNET_MODEL),
          str(env.ANTHROPIC_DEFAULT_OPUS_MODEL),
          str(env.ANTHROPIC_DEFAULT_HAIKU_MODEL),
        ].filter(Boolean),
      );
      return {
        entries: [
          buildRow(
            'claude-code',
            'claude-settings',
            'Claude Code (Imported)',
            baseUrl || 'https://api.anthropic.com',
            'anthropic-messages',
            apiKey,
            models,
          ),
        ],
      };
    }

    if (source === 'codex') {
      const dir = ctx.env.CODEX_HOME && isAbsolute(ctx.env.CODEX_HOME) ? ctx.env.CODEX_HOME : join(ctx.home, '.codex');
      const tomlText = await readTextBounded(join(dir, 'config.toml'));
      const parsed = parseSimpleToml(tomlText);
      let authKey: string | undefined;
      try {
        const auth = await readJsonFile(join(dir, 'auth.json'));
        authKey = str(auth.OPENAI_API_KEY);
      } catch {
        // auth.json is optional when scanning saved API endpoints.
      }
      const providers = record(parsed.model_providers);
      const defaultModel = str(parsed.model);
      const entries = Object.entries(providers).map(([id, raw]) => {
        const provider = record(raw);
        const baseUrl = str(provider.base_url) ?? '';
        const wire = mapWireProtocol(provider.wire_api, 'openai-responses');
        const key = str(provider.api_key) ?? authKey;
        return buildRow(
          'codex',
          id,
          str(provider.name) ?? `Codex · ${id}`,
          baseUrl,
          wire,
          key,
          parseModelsList(defaultModel ? [defaultModel] : []),
        );
      });
      return { entries };
    }

    if (source === 'opencode') {
      let config: Data;
      try {
        config = await readJsonFile(join(configRoot, 'opencode', 'opencode.json'));
      } catch {
        config = await readJsonFile(join(configRoot, 'opencode', 'opencode.jsonc'));
      }
      let auth: Data = {};
      try {
        auth = await readJsonFile(join(dataRoot, 'opencode', 'auth.json'));
      } catch {
        /* optional */
      }
      const providers = record(config.provider ?? config.providers);
      const entries = Object.entries(providers).map(([id, raw]) => {
        const p = record(raw);
        const opts = record(p.options ?? p.settings);
        const known = OFFICIAL_URLS[id];
        const baseUrl = str(opts.baseURL) ?? str(opts.baseUrl) ?? known?.[0] ?? '';
        const protocol = mapWireProtocol(p.npm ?? p.package ?? p.protocol, known?.[1] ?? 'openai-chat');
        const key = str(opts.apiKey) ?? str(record(auth[id]).key);
        return buildRow(
          'opencode',
          id,
          str(p.name) ?? id,
          baseUrl,
          protocol,
          key,
          parseModelsList(p.models),
          opts.headers,
        );
      });
      return { entries };
    }

    if (source === 'cc-switch') {
      const dir = join(ctx.home, '.cc-switch');
      let rows: Data[];
      try {
        rows = readSqliteRows(
          join(dir, 'cc-switch.db'),
          `SELECT id, app_type, name, substr(settings_config,1,4194305) AS settings_config FROM providers LIMIT ${ENTRY_LIMIT}`,
        );
      } catch {
        const cfg = await readJsonFile(join(dir, 'config.json'));
        rows = Object.entries(cfg).flatMap(([app, sec]) =>
          Object.entries(record(record(sec).providers)).map(([id, val]) => ({
            id,
            app_type: app,
            name: record(val).name,
            settings_config: JSON.stringify(record(val).settingsConfig ?? record(val)),
          })),
        );
      }
      const entries = rows.map((row) => {
        const appType = str(row.app_type) ?? 'custom';
        const ref = `${appType}/${str(row.id) ?? 'entry'}`;
        const name = str(row.name) ?? ref;
        try {
          const settings = record(JSON.parse(stripJsonComments(str(row.settings_config) ?? '{}')));
          const env = record(settings.env);
          const baseUrl = str(env.ANTHROPIC_BASE_URL) ?? str(settings.baseUrl) ?? str(settings.base_url) ?? '';
          const apiKey =
            str(env.ANTHROPIC_AUTH_TOKEN) ??
            str(env.ANTHROPIC_API_KEY) ??
            str(settings.apiKey) ??
            str(settings.api_key);
          const wire =
            appType === 'claude' || str(env.ANTHROPIC_BASE_URL)
              ? 'anthropic-messages'
              : mapWireProtocol(settings.protocol);
          const models = parseModelsList(settings.models ?? (str(settings.model) ? [settings.model] : []));
          return buildRow('cc-switch', ref, name, baseUrl, wire, apiKey, models);
        } catch {
          return { source: 'cc-switch' as const, ref, name, models: [], hasApiKey: false, issue: 'invalid' as const };
        }
      });
      return { entries };
    }

    // Alma SQLite read-only scan
    const almaRows = readSqliteRows(
      join(configRoot, 'alma', 'chat_threads.db'),
      `SELECT id, name, type, api_key, substr(models,1,4194305) AS models, base_url, enabled, api_format, is_response_api, substr(custom_headers,1,4194305) AS custom_headers FROM providers LIMIT ${ENTRY_LIMIT}`,
    );
    const unsupportedTypes = new Set([
      'acp',
      'copilot',
      'claude-subscription',
      'codex-subscription',
      'gemini-cli',
      'antigravity',
      'cursor',
      'azure',
    ]);
    const entries = almaRows.map((row) => {
      const ref = str(row.id) ?? 'alma';
      const type = str(row.type) ?? '';
      const name = str(row.name) ?? (type || 'Alma');
      const disabled = row.enabled === 0;
      if (unsupportedTypes.has(type)) {
        return {
          source: 'alma' as const,
          ref,
          name,
          models: [],
          hasApiKey: !!str(row.api_key),
          disabled,
          issue: 'unsupported' as const,
        };
      }
      const format = str(row.api_format) ?? '';
      const known = OFFICIAL_URLS[type];
      const wire: ModelProtocol =
        format === 'anthropic' || type === 'anthropic'
          ? 'anthropic-messages'
          : row.is_response_api || format === 'openai-responses'
            ? 'openai-responses'
            : (known?.[1] ?? 'openai-chat');
      const baseUrl = str(row.base_url) || known?.[0] || '';
      return buildRow(
        'alma',
        ref,
        name,
        baseUrl,
        wire,
        str(row.api_key),
        parseModelsList(row.models),
        row.custom_headers,
        disabled,
      );
    });
    return { entries };
  } catch (error) {
    if (error instanceof ScanError) return { entries: [], issue: error.issue };
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || String(error).includes('unable to open database'))
      return { entries: [], issue: 'missing' };
    if (code === 'EACCES' || code === 'EPERM' || code === 'SQLITE_BUSY') return { entries: [], issue: 'readFailed' };
    return { entries: [], issue: 'invalid' };
  }
}

/**
 * Read-only local configuration scanner and preview-before-commit importer for
 * Claude Code, Codex, OpenCode, Alma, and CC Switch.
 */
export function createLocalProviderImport(
  store: Store,
  save: Handler,
  getContext: () => LocalScanContext = defaultLocalScanContext,
  refreshCatalog?: Handler,
) {
  let draft: { id: string; rows: ScannedRow[]; expire: number } | undefined;
  let busy = false;

  return {
    async preview() {
      if (busy) throw new HostError('MODEL_IMPORT_BUSY');
      busy = true;
      draft = undefined;
      try {
        const ctx = getContext();
        const existing = store.list<Connection>(TABLE.connection).filter((item) => !item.removed);
        const sources: SourceSummary[] = [];
        const rows: ScannedRow[] = [];
        let nextId = 0;

        for (const source of LOCAL_IMPORT_SOURCES) {
          const scanned = await scanSource(source, ctx);
          sources.push({ source, count: scanned.entries.length, issue: scanned.issue });
          for (const entry of scanned.entries) {
            if (rows.length >= ENTRY_LIMIT) break;
            const endpointConflict = entry.endpoint
              ? existing.find(
                  (item) => item.baseUrl === entry.endpoint && (item.protocol ?? 'openai-chat') === entry.protocol,
                )
              : undefined;
            const nameConflict = !endpointConflict
              ? existing.find((item) => item.name.toLowerCase() === entry.name.toLowerCase())
              : undefined;
            const matched = endpointConflict ?? nameConflict;
            rows.push({
              ...entry,
              id: nextId++,
              conflict: matched
                ? {
                    connectionId: matched.id,
                    connectionName: matched.name,
                    kind: endpointConflict ? 'endpoint' : 'name',
                  }
                : undefined,
            });
          }
        }

        const id = randomUUID();
        draft = { id, rows, expire: Date.now() + DRAFT_TTL_MS };
        setTimeout(() => {
          if (draft?.id === id) draft = undefined;
        }, DRAFT_TTL_MS).unref();

        // Strip secret material before returning preview to renderer.
        return {
          id,
          sources,
          rows: rows.map(({ config: _config, ...publicRow }) => ({
            ...publicRow,
            modelCount: publicRow.models.length,
          })),
        };
      } finally {
        busy = false;
      }
    },

    async commit(input: Data) {
      if (busy) throw new HostError('MODEL_IMPORT_BUSY');
      if (!draft || input.id !== draft.id || draft.expire < Date.now() || !Array.isArray(input.rows)) {
        throw new HostError('MODEL_IMPORT_EXPIRED');
      }
      const selected = new Set(input.rows);
      const rows = draft.rows.filter((row) => selected.has(row.id) && row.config);
      if (!rows.length || rows.length !== selected.size) throw new HostError('MODEL_IMPORT_INVALID');
      busy = true;
      try {
        const results = [];
        const savedIds: string[] = [];
        for (const row of rows) {
          try {
            const { apiKey, headers, models, ...rest } = row.config!;
            const saved = (await save({
              ...rest,
              ...(apiKey ? { apiKey } : {}),
              ...(headers ? { headers } : {}),
              configuredModels: models.length > 0,
              models,
            })) as { id?: string } | undefined;
            if (saved?.id) savedIds.push(saved.id);
            results.push({ id: row.id, ok: true });
            row.config = undefined;
          } catch (error) {
            results.push({ id: row.id, ok: false, error: failureCode(error, 'MODEL_IMPORT_INVALID') });
          }
        }
        await runBoundedCatalogRefreshBatch(refreshCatalog, savedIds);
        return results;
      } finally {
        busy = false;
      }
    },

    cancel(input: Data) {
      if (!busy && input.id === draft?.id) draft = undefined;
    },
  };
}
