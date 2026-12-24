import { isAbsolute } from 'node:path';
import { HostError, type Data, type Handlers, type Item, type Store } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { optionalText, text } from '../common';
import {
  discoverLocalCliMcpConfigs,
  exportMcpServersRedactedJson,
  parseMcpImportJson,
  type ExistingMcpSummary,
  type McpImportSource,
  type ParsedMcpImportEntry,
} from '../mcp-import';
import { normalizeServerRow } from './protocol';
import type { McpServerRecord } from './types';

function collectBoundWorkspacePaths(store: Store, extra?: unknown): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (val: unknown) => {
    if (typeof val !== 'string') return;
    const trimmed = val.trim();
    if (!trimmed || !isAbsolute(trimmed) || seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push(trimmed);
  };
  if (Array.isArray(extra)) {
    for (const item of extra.slice(0, 12)) push(item);
  }
  for (const bot of store.list<Item & { workspacePath?: string; archived?: boolean }>(STORE_TABLES.bots)) {
    if (!bot.archived) push(bot.workspacePath);
  }
  for (const flow of store.list<Item & { workspacePath?: string; archived?: boolean }>(STORE_TABLES.flows)) {
    if (!flow.archived) push(flow.workspacePath);
  }
  return out.slice(0, 24);
}

function listExistingSummaries(store: Store): ExistingMcpSummary[] {
  return store
    .list<McpServerRecord>(STORE_TABLES.mcp_servers)
    .filter((row) => row.status !== 'removed')
    .map(normalizeServerRow)
    .map((row) => ({
      id: row.id,
      name: row.name,
      transport: row.transport,
      url: row.url,
      command: row.command,
      args: row.args,
      cwd: row.cwd,
      env: row.env,
      secretNames: row.secretNames,
      headers: row.headers,
      secretHeaderNames: row.secretHeaderNames,
      authKind: row.authKind,
    }));
}

export function createMcpImportExportHandlers(deps: {
  store: Store;
  saveServerPublic: (payload: Data) => Promise<unknown>;
}): Handlers {
  const { store, saveServerPublic } = deps;

  return {
    'tools.previewImport': (input) => {
      const rawJson = text(input.rawJson, 'rawJson', 512 * 1024);
      const parsed = parseMcpImportJson(rawJson, listExistingSummaries(store), 'json');
      return { entries: parsed.map((item) => item.preview) };
    },

    'tools.discoverLocalConfigs': (input) => {
      const homeDir = optionalText(input.homeDir, 'homeDir', 1024);
      const workspacePaths = collectBoundWorkspacePaths(store, input.workspacePaths);
      const found = discoverLocalCliMcpConfigs(listExistingSummaries(store), {
        ...(homeDir ? { homeDir } : {}),
        ...(workspacePaths.length ? { workspacePaths } : {}),
      });
      return {
        sourcesScanned: found.sourcesScanned,
        entries: found.entries.map((item) => item.preview),
      };
    },

    'tools.importConfig': async (input) => {
      const skipDuplicates = input.skipDuplicates !== false;
      let candidates: ParsedMcpImportEntry[] = [];

      if (typeof input.rawJson === 'string' && input.rawJson.trim()) {
        const allParsed = parseMcpImportJson(input.rawJson, listExistingSummaries(store), 'json');
        const selectedKeys = Array.isArray(input.selectedKeys)
          ? new Set(input.selectedKeys.filter((k): k is string => typeof k === 'string'))
          : null;
        candidates = selectedKeys ? allParsed.filter((item) => selectedKeys.has(item.preview.key)) : allParsed;
      } else if (Array.isArray(input.fromLocalCli)) {
        const homeDir = optionalText(input.homeDir, 'homeDir', 1024);
        const workspacePaths = collectBoundWorkspacePaths(store, input.workspacePaths);
        const found = discoverLocalCliMcpConfigs(listExistingSummaries(store), {
          ...(homeDir ? { homeDir } : {}),
          ...(workspacePaths.length ? { workspacePaths } : {}),
        });
        const exactKeys = new Set<string>();
        const looseKeys = new Set<string>();
        for (const pair of input.fromLocalCli) {
          if (
            !pair ||
            typeof pair !== 'object' ||
            typeof (pair as { source?: unknown }).source !== 'string' ||
            typeof (pair as { key?: unknown }).key !== 'string'
          ) {
            continue;
          }
          const rec = pair as { source: McpImportSource; key: string; sourcePath?: unknown };
          if (typeof rec.sourcePath === 'string' && rec.sourcePath.trim()) {
            exactKeys.add(`${rec.source}:${rec.sourcePath.trim()}:${rec.key}`);
          } else {
            looseKeys.add(`${rec.source}:${rec.key}`);
          }
        }
        candidates = found.entries.filter((item) => {
          const exact = `${item.preview.source}:${item.preview.sourcePath ?? ''}:${item.preview.key}`;
          const loose = `${item.preview.source}:${item.preview.key}`;
          return exactKeys.has(exact) || looseKeys.has(loose);
        });
      } else {
        throw new HostError('INVALID_INPUT');
      }

      const imported: unknown[] = [];
      const skipped: Array<{ key: string; name: string; reason: string }> = [];
      const errors: Array<{ key: string; name: string; code: string }> = [];

      for (const item of candidates) {
        if (!item.preview.valid) {
          errors.push({ key: item.preview.key, name: item.preview.name, code: item.preview.error ?? 'INVALID_INPUT' });
          continue;
        }
        if (skipDuplicates && item.preview.duplicateOf) {
          skipped.push({ key: item.preview.key, name: item.preview.name, reason: 'duplicate' });
          continue;
        }
        try {
          const payload: Data =
            item.preview.transport === 'http'
              ? {
                  transport: 'http',
                  name: item.preview.name,
                  url: item.preview.url,
                  authKind: item.preview.authKind ?? 'oauth',
                  ...(Object.keys(item.headers).length ? { headers: item.headers } : {}),
                  ...(Object.keys(item.secretHeaders).length ? { secretHeaders: item.secretHeaders } : {}),
                }
              : {
                  transport: 'stdio',
                  name: item.preview.name,
                  command: item.preview.command,
                  args: item.preview.args ?? [],
                  ...(item.preview.cwd ? { cwd: item.preview.cwd } : {}),
                  ...(Object.keys(item.env).length ? { env: item.env } : {}),
                  ...(Object.keys(item.secretEnv).length ? { secretEnv: item.secretEnv } : {}),
                };
          const saved = await saveServerPublic(payload);
          imported.push(saved);
        } catch (err) {
          const code = err instanceof HostError ? err.code : 'APPLICATION_ERROR';
          errors.push({ key: item.preview.key, name: item.preview.name, code });
        }
      }

      return { imported, skipped, errors };
    },

    'tools.exportConfig': () => {
      const summaries = listExistingSummaries(store);
      return {
        count: summaries.length,
        json: exportMcpServersRedactedJson(summaries),
      };
    },
  };
}
