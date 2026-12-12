import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { HostError, type Data, type Handler } from '../../shared/host';
import { modelProtocols, providerPreset } from '../../shared/provider-presets';
import { normalizeBase, readCredentials } from './network';
import { asText, failureCode, record, validModelId } from './types';

const byteLimit = 4 * 1024 * 1024;
const draftLifetime = 5 * 60_000;

async function readFile(path: string): Promise<unknown> {
  try {
    const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > byteLimit) throw new HostError('MODEL_IMPORT_INVALID');
      const bytes = Buffer.alloc(byteLimit + 1);
      let length = 0;
      while (length < bytes.length) {
        const { bytesRead } = await handle.read(bytes, length, bytes.length - length, null);
        if (!bytesRead) break;
        length += bytesRead;
      }
      if (!length || length > byteLimit) throw new HostError('MODEL_IMPORT_INVALID');
      return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length)));
    } finally {
      await handle.close();
    }
  } catch {
    throw new HostError('MODEL_IMPORT_INVALID');
  }
}

function importedEndpoint(name: string, raw: unknown, auth: Data = {}, presetId?: string): Data {
  const entry = record(raw);
  const baseUrl = normalizeBase(entry.baseUrl);
  const protocol = entry.protocol === 'openai-completions' ? 'openai-chat' : (entry.protocol ?? 'openai-chat');
  if (
    !modelProtocols.some((value) => value === protocol) ||
    entry.requestPath ||
    entry.modelsUrl ||
    auth.method === 'oauth'
  ) {
    throw new HostError('MODEL_PROTOCOL_UNAVAILABLE');
  }
  const { apiKey, headers } = readCredentials({ apiKey: entry.apiKey ?? auth.apiKey, headers: entry.headers });
  const models = entry.models ?? [];
  if (!Array.isArray(models) || models.length > 2_000) throw new HostError('MODEL_IMPORT_INVALID');
  const configured = [
    ...new Map(
      models.map((value) => {
        const model = record(value);
        const rawId = typeof value === 'string' ? value : (model.modelId ?? model.id);
        const id = validModelId(rawId);
        return [id, { modelId: id, name: asText(model.name ?? id, 256) }];
      }),
    ).values(),
  ];
  return {
    name,
    kind: 'pi',
    baseUrl,
    protocol,
    apiKey,
    headers,
    presetId,
    configuredModels: configured.length > 0,
    models: configured,
  };
}

function parseRow(raw: unknown): Data[] {
  const entry = record(raw);
  if (entry.kind === 'builtin' || entry.kind === 'preset') {
    const id = entry.kind === 'builtin' ? String(entry.provider) + '-api' : asText(entry.preset, 128);
    const preset = providerPreset(id);
    if (!preset?.available || preset.editable) throw new HostError('MODEL_PROTOCOL_UNAVAILABLE');
    return [
      importedEndpoint(
        preset.name,
        {
          ...preset,
          apiKey: entry.apiKey,
          models: preset.models.filter((model) => model.available && model.recommended),
        },
        {},
        id,
      ),
    ];
  }
  const name = asText(entry.name, 100);
  if (entry.kind === 'custom' && Array.isArray(entry.endpoints)) {
    const endpoints = entry.endpoints.filter((value) => {
      const targets = record(value).targets;
      return !Array.isArray(targets) || targets.includes('pi');
    });
    if (!endpoints.length || endpoints.length > 8) throw new HostError('MODEL_PROTOCOL_UNAVAILABLE');
    return endpoints.map((endpoint, index) =>
      importedEndpoint(endpoints.length === 1 ? name : name + ' ' + (index + 1), endpoint, record(entry.auth)),
    );
  }
  if (entry.kind !== 'pi' && entry.kind !== 'custom' && entry.kind !== undefined)
    throw new HostError('MODEL_PROTOCOL_UNAVAILABLE');
  return [importedEndpoint(name, entry)];
}

export function createProviderImport(
  pickFile: () => Promise<string | undefined>,
  save: Handler,
  refreshCatalog?: Handler,
) {
  type Entry = { id: number; config?: Data; error?: string; sourceIndex?: number };
  let draft: { id: string; rows: Entry[]; expire: number } | undefined;
  let busy = false;
  return {
    async preview() {
      if (busy) throw new HostError('MODEL_IMPORT_BUSY');
      busy = true;
      draft = undefined;
      try {
        const path = await pickFile();
        if (!path) return null;
        const source = await readFile(path);
        const rows = Array.isArray(record(source).providers) ? (record(source).providers as unknown[]) : [source];
        if (!rows.length || rows.length > 50) throw new HostError('MODEL_IMPORT_INVALID');
        const parsed = rows
          .flatMap<Omit<Entry, 'id'>>((row, index) => {
            try {
              return parseRow(row).map((config) => ({ config }));
            } catch (error) {
              return [{ error: failureCode(error, 'MODEL_IMPORT_INVALID'), sourceIndex: index + 1 }];
            }
          })
          .map((row, id): Entry => ({ ...row, id }));
        const id = randomUUID();
        draft = { id, rows: parsed, expire: Date.now() + draftLifetime };
        setTimeout(() => {
          if (draft?.id === id) draft = undefined;
        }, draftLifetime).unref();
        return {
          id: draft.id,
          rows: parsed.map(({ config, ...row }) => ({
            ...row,
            name: config?.name,
            endpoint: config?.baseUrl,
            protocol: config?.protocol,
            modelCount: Array.isArray(config?.models) ? config.models.length : 0,
          })),
        };
      } finally {
        busy = false;
      }
    },
    async save(input: Data) {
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
        for (const row of rows) {
          try {
            const { apiKey, headers, ...config } = row.config!;
            const saved = (await save({
              ...config,
              ...(apiKey ? { apiKey } : {}),
              ...(headers ? { headers } : {}),
            })) as { id?: string } | undefined;
            if (refreshCatalog && saved?.id) {
              try {
                await new Promise<void>((resolve, reject) => {
                  const timer = setTimeout(() => reject(new Error('IMPORT_CATALOG_TIMEOUT')), 6_000);
                  timer.unref?.();
                  Promise.resolve(refreshCatalog({ connectionId: saved.id }))
                    .then(() => {
                      clearTimeout(timer);
                      resolve();
                    })
                    .catch((err) => {
                      clearTimeout(timer);
                      reject(err);
                    });
                });
              } catch {
                // Keep imported preset/configured models when initial live refresh fails or times out.
              }
            }
            results.push({ id: row.id, ok: true });
            row.config = undefined;
          } catch (error) {
            results.push({ id: row.id, ok: false, error: failureCode(error, 'MODEL_IMPORT_INVALID') });
          }
        }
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
