import { realpathSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { McpTransportKind } from '../../../shared/app-catalog';
import { HostError, type Data, type ToolAnnotations } from '../../../shared/host';
import { redactText } from '../../diagnostics/redact';
import { digest, object, optionalText, sortByCodeUnit, text } from '../common';
import { sanitizeUrlForLog, type McpTransport } from '../mcp-http';
import { normalizeToolDescription, normalizeToolInputSchema } from '../mcp-schema';
import type { McpServerRecord, McpToolEntry } from './types';

const REQUESTED_PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const;
const ACCEPTED_PROTOCOLS = new Set<string>(['2026-07-28', ...REQUESTED_PROTOCOLS]);
const MAX_TOOL_PAGES = 50;
const MAX_TOOL_COUNT = 500;
const HEADER_NAME_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

export function inspectDirectory(value: string) {
  if (!isAbsolute(value)) throw new HostError('INVALID_FIELD', { field: 'cwd' });
  try {
    const resolved = realpathSync(value);
    if (statSync(resolved).isDirectory()) return resolved;
  } catch {
    /* Return the same error for inaccessible paths. */
  }
  throw new HostError('MCP_CWD_INVALID');
}

export function environment(value: unknown, secret: boolean) {
  if (value === undefined) return {};
  const entries = Object.entries(object(value, secret ? 'secretEnv' : 'env'));
  if (entries.length > 24) throw new HostError('MCP_ENV_LIMIT');
  for (const [name, item] of entries) {
    if (
      !/^[A-Z_][A-Z_0-9]{0,63}$/.test(name) ||
      /^(?:PATH|HOME|PWD|ENV|BASH_ENV|NODE_OPTIONS|ELECTRON_.*|DYLD_.*|LD_.*|XDG_.*)$/.test(name) ||
      typeof item !== 'string' ||
      item.length > 16_000 ||
      item.includes('\0')
    )
      throw new HostError('MCP_ENV_INVALID');
    if (!secret && /TOKEN|KEY|PASS|AUTH|SECRET/i.test(name)) throw new HostError('MCP_SECRET_FIELD_REQUIRED');
  }
  return Object.fromEntries(entries) as Record<string, string>;
}

export function parseHeaders(value: unknown, secret: boolean) {
  if (value === undefined) return {};
  const entries = Object.entries(object(value, secret ? 'secretHeaders' : 'headers'));
  if (entries.length > 24) throw new HostError('MCP_HEADER_LIMIT');
  for (const [name, item] of entries) {
    if (
      !HEADER_NAME_RE.test(name) ||
      name.length > 80 ||
      typeof item !== 'string' ||
      item.length > 16_000 ||
      /[\r\n\0]/.test(item)
    ) {
      throw new HostError('MCP_HEADER_INVALID');
    }
    const lower = name.toLowerCase();
    if (lower === 'host' || lower === 'content-length' || lower === 'transfer-encoding') {
      throw new HostError('MCP_HEADER_INVALID');
    }
    if (!secret && /authorization|token|key|secret|cookie|password/i.test(name)) {
      throw new HostError('MCP_SECRET_FIELD_REQUIRED');
    }
  }
  return Object.fromEntries(entries) as Record<string, string>;
}

export function parseArguments(value: unknown) {
  if (value === undefined) return [];
  if (
    !Array.isArray(value) ||
    value.length > 60 ||
    value.some((part) => typeof part !== 'string' || part.length > 8192 || part.includes('\0'))
  )
    throw new HostError('INVALID_FIELD', { field: 'args' });
  return value as string[];
}

export function parseRemovedSecretKeys(value: unknown, field: string): string[] {
  if (value === undefined) return [];
  if (
    !Array.isArray(value) ||
    value.length > 24 ||
    value.some((item) => typeof item !== 'string' || !item.trim() || item.length > 120 || /[\r\n\0]/.test(item))
  ) {
    throw new HostError('INVALID_FIELD', { field });
  }
  return value.map((item) => item.trim());
}

export function mergeSecretEntries(
  existing: Record<string, string>,
  supplied: Record<string, string>,
  removedKeys: readonly string[],
  caseInsensitive: boolean,
): Record<string, string> {
  const next: Record<string, string> = { ...existing };
  const deleteKey = (target: string) => {
    if (!caseInsensitive) {
      delete next[target];
      return;
    }
    const lower = target.toLowerCase();
    for (const key of Object.keys(next)) {
      if (key.toLowerCase() === lower) delete next[key];
    }
  };
  for (const key of removedKeys) deleteKey(key);
  for (const [key, value] of Object.entries(supplied)) {
    deleteKey(key);
    next[key] = value;
  }
  return next;
}

function sanitizeDiagnosticDetails(details: Data | undefined): Data | undefined {
  if (!details) return undefined;
  const safe: Data = {};
  for (const [key, value] of Object.entries(details)) {
    if (/auth|token|secret|password|cookie|key|wwwauthenticate/i.test(key)) continue;
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      safe[key] = typeof value === 'string' ? value.slice(0, 240) : value;
    }
  }
  return Object.keys(safe).length ? safe : undefined;
}

export function extractSanitizedErrorDetail(error: HostError): string | undefined {
  const details = error.details;
  if (!details) return undefined;
  const parts: string[] = [];
  if (typeof details.status === 'number') parts.push(`HTTP ${details.status}`);
  if (typeof details.rpcCode === 'number') parts.push(`RPC ${details.rpcCode}`);
  if (typeof details.rpcMessage === 'string' && details.rpcMessage.trim()) {
    parts.push(redactText(details.rpcMessage.trim(), { maxLength: 240 }));
  } else if (typeof details.protocolMessage === 'string' && details.protocolMessage.trim()) {
    parts.push(redactText(details.protocolMessage.trim(), { maxLength: 240 }));
  } else if (typeof details.message === 'string' && details.message.trim()) {
    parts.push(redactText(details.message.trim(), { maxLength: 400 }));
  }
  if (Array.isArray(details.stderrTail) && details.stderrTail.length > 0 && !details.message) {
    const tail = details.stderrTail
      .filter((line): line is string => typeof line === 'string' && Boolean(line.trim()))
      .slice(-5)
      .join('\n');
    if (tail) parts.push(redactText(tail, { maxLength: 400 }));
  }
  if (typeof details.reason === 'string' && details.reason.trim() && parts.length === 0) {
    parts.push(details.reason.trim());
  }
  const combined = parts.join(' · ').trim();
  return combined ? combined.slice(0, 600) : undefined;
}

export function logMcpDiagnostic(stage: string, server: McpServerRecord, error: unknown): void {
  const code = error instanceof HostError ? error.code : 'MCP_CONNECTION_FAILED';
  const details = error instanceof HostError ? sanitizeDiagnosticDetails(error.details) : undefined;
  const cause = !(error instanceof HostError) && error instanceof Error ? error.message.slice(0, 200) : undefined;
  console.warn('[mcp]', stage, {
    serverId: server.id,
    serverName: server.name,
    transport: server.transport,
    endpoint: server.transport === 'http' ? sanitizeUrlForLog(server.url) : server.command,
    code,
    ...(details ? { details } : {}),
    ...(cause ? { cause } : {}),
  });
}

export async function initializeConnection(
  connection: McpTransport,
  signal?: AbortSignal,
): Promise<{ protocol: string; capabilities: Data }> {
  let lastError: unknown;
  for (const candidate of REQUESTED_PROTOCOLS) {
    try {
      const hello = await connection.request(
        'initialize',
        { protocolVersion: candidate, clientInfo: { name: 'tidehand', version: '0.1' }, capabilities: {} },
        undefined,
        signal,
      );
      const protocol = hello.protocolVersion;
      if (typeof protocol !== 'string' || !ACCEPTED_PROTOCOLS.has(protocol)) {
        throw new HostError('MCP_PROTOCOL_UNSUPPORTED', {
          serverProtocol: typeof protocol === 'string' ? protocol.slice(0, 40) : typeof protocol,
        });
      }
      connection.setProtocolVersion?.(protocol);
      const capabilities =
        hello.capabilities && typeof hello.capabilities === 'object' && !Array.isArray(hello.capabilities)
          ? (hello.capabilities as Data)
          : {};
      await connection.notify('notifications/initialized');
      return { protocol, capabilities };
    } catch (error) {
      lastError = error;
      const shouldFallback =
        error instanceof HostError &&
        ((error.code === 'MCP_CONNECTION_FAILED' && error.details?.status === 400) ||
          (error.code === 'MCP_PROTOCOL_ERROR' && error.details?.rpcCode === -32602));
      if (!shouldFallback) throw error;
    }
  }
  throw lastError instanceof HostError ? lastError : new HostError('MCP_CONNECTION_FAILED');
}

function normalizeToolAnnotations(raw: unknown): ToolAnnotations | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Data;
  const out: ToolAnnotations = {};
  if (typeof obj.readOnlyHint === 'boolean') out.readOnlyHint = obj.readOnlyHint;
  if (typeof obj.destructiveHint === 'boolean') out.destructiveHint = obj.destructiveHint;
  if (typeof obj.idempotentHint === 'boolean') out.idempotentHint = obj.idempotentHint;
  if (typeof obj.openWorldHint === 'boolean') out.openWorldHint = obj.openWorldHint;
  return Object.keys(out).length > 0 ? out : undefined;
}

export async function listServerTools(
  connection: McpTransport,
  serverId: string,
  hasToolsCapability: boolean,
  signal?: AbortSignal,
): Promise<McpToolEntry[]> {
  if (!hasToolsCapability) return [];
  for (let attempt = 0; attempt < 2; attempt++) {
    const revision = connection.directoryVersion;
    const tools = new Map<string, McpToolEntry>();
    const seen = new Set<string>();
    let cursor: string | undefined;
    let restarted = false;
    for (let page = 0; page < MAX_TOOL_PAGES; page++) {
      const result = await connection.request('tools/list', cursor ? { cursor } : {}, undefined, signal);
      if (!Array.isArray(result.tools)) {
        throw new HostError('MCP_INVALID_FRAME', { method: 'tools/list', reason: 'tools_not_array' });
      }
      if (tools.size + result.tools.length > MAX_TOOL_COUNT) {
        throw new HostError('MCP_DIRECTORY_LIMIT', {
          count: tools.size + result.tools.length,
          maxTools: MAX_TOOL_COUNT,
        });
      }
      for (const data of result.tools) {
        const row = object(data, 'tool');
        const name = text(row.name, 'toolName', 256);
        if (tools.has(name)) throw new HostError('MCP_DUPLICATE_TOOL', { toolName: name });
        const inputSchema = normalizeToolInputSchema(row.inputSchema, name);
        const description = normalizeToolDescription(row.description);
        const annotations = normalizeToolAnnotations(row.annotations);
        const rawDescription =
          typeof row.description === 'string' && row.description.trim() ? row.description.trim() : undefined;
        const rawMeta = row._meta && typeof row._meta === 'object' ? (row._meta as Data) : undefined;
        const rawUi = rawMeta?.ui && typeof rawMeta.ui === 'object' ? (rawMeta.ui as Data) : undefined;
        const rawUri = typeof rawUi?.resourceUri === 'string' ? rawUi.resourceUri.trim() : undefined;
        const uiResourceUri = rawUri?.startsWith('ui://') && rawUri.length <= 2000 ? rawUri : undefined;
        const outputSchema =
          row.outputSchema && typeof row.outputSchema === 'object' && !Array.isArray(row.outputSchema)
            ? (row.outputSchema as Data)
            : undefined;
        tools.set(name, {
          name,
          description,
          inputSchema,
          ...(outputSchema ? { outputSchema } : {}),
          ...(annotations ? { annotations } : {}),
          ...(uiResourceUri ? { uiResourceUri } : {}),
          qualifiedName: 'mcp_' + digest([serverId, name]).slice(0, 32),
          schemaDigest: digest({
            inputSchema: row.inputSchema ?? inputSchema,
            description: rawDescription,
            annotations: row.annotations,
            outputSchema: row.outputSchema,
            uiResourceUri,
          }),
        });
      }
      cursor = optionalText(result.nextCursor, 'nextCursor', 2000);
      if (!cursor) {
        if (revision !== connection.directoryVersion && attempt === 0) {
          restarted = true;
          break;
        }
        return sortByCodeUnit([...tools.values()], (tool) => tool.name);
      }
      if (seen.has(cursor)) throw new HostError('MCP_INVALID_CURSOR');
      seen.add(cursor);
    }
    if (!restarted) {
      throw new HostError('MCP_DIRECTORY_LIMIT', { maxPages: MAX_TOOL_PAGES });
    }
  }
  throw new HostError('MCP_DIRECTORY_LIMIT', { maxPages: MAX_TOOL_PAGES });
}

export async function discover(connection: McpTransport, serverId: string, signal?: AbortSignal) {
  const { protocol, capabilities } = await initializeConnection(connection, signal);
  const tools = await listServerTools(connection, serverId, Boolean(capabilities.tools), signal);
  return { tools, protocol, hasToolsCapability: Boolean(capabilities.tools) };
}

export function normalizeServerRow(row: McpServerRecord): McpServerRecord {
  const transport: McpTransportKind = row.transport === 'http' ? 'http' : 'stdio';
  return { ...row, transport };
}

export function parseUiResourceResponse(uri: string, res: Data): { uri: string; mimeType: string; html: string } {
  const contents = Array.isArray(res.contents) ? res.contents : [];
  const first = contents.find((item) => item && typeof item === 'object' && typeof (item as Data).text === 'string') as
    | Data
    | undefined;
  if (!first || typeof first.text !== 'string') throw new HostError('MCP_RESOURCE_UNAVAILABLE');
  const mimeType =
    typeof first.mimeType === 'string' && first.mimeType.trim() ? first.mimeType.trim() : 'text/html;profile=mcp-app';
  const baseMime = mimeType.toLowerCase().split(';')[0]?.trim();
  if (baseMime !== 'text/html') throw new HostError('MCP_RESOURCE_UNSUPPORTED_MIME');
  if (Buffer.byteLength(first.text, 'utf8') > 512_000) throw new HostError('MCP_RESOURCE_TOO_LARGE');
  return { uri, mimeType, html: first.text };
}
