/**
 * Zero-touch secret handoff & in-place MCP setup tools (`request_secret_handoff`,
 * `request_mcp_setup`, P2-3).
 *
 * Security invariants:
 * - Strict owner 1:1 interactive provenance (`assertOwnerSettingsWrite`).
 * - Secret values entered by the user are routed through `attention.ts` with
 *   `secretHandoff: true` so plaintext is NEVER written to `attention_responses`
 *   and NEVER returned to the LLM context.
 * - `request_secret_handoff` persists directly to the OS Keychain-backed Vault
 *   (`vault.set`) and returns only `{ status, vaultName, scope, maskedHint }`.
 * - `request_mcp_setup` validates public HTTP(S) URLs (no embedded credentials),
 *   saves via `mcp.handlers['tools.save']`, probes via `tools.testConnection`, and
 *   returns only `{ status, serverId, name, serverStatus, toolCount }`.
 */

import { z } from 'zod';
import { HostError, type Data, type Execution, type Store } from '../../shared/host';
import type { createMcp } from './mcp';
import { assertNoSecretFields, assertOwnerSettingsWrite } from './settings-tools';
import { defineBuiltinTool, parseToolArguments, type BuiltinToolSpec } from './tool-registry';
import { normalizeVaultAllowedHosts, type Vault, type VaultScope } from './vault';

const SAFE_VAULT_NAME_RE = /^[A-Za-z][A-Za-z0-9._:-]{1,95}$/;
const SAFE_HEADER_NAME_RE = /^[A-Za-z][A-Za-z0-9-]{0,63}$/;
const URL_SECRET_QUERY_RE = /(?:^|[&?])(?:token|api_?key|key|secret|password|auth|access_token)=/i;

export const vaultListSchema = z.strictObject({
  scope: z.enum(['global', 'mcp', 'webhook', 'ssh', 'custom']).optional().describe('Optional Vault scope filter.'),
});

export const requestSecretHandoffSchema = z.strictObject({
  name: z.string().trim().min(2).max(96).describe('Vault entry name (e.g. "GITHUB_TOKEN", "NOTION_API_KEY").'),
  scope: z.enum(['global', 'mcp', 'webhook', 'ssh', 'custom']).optional().describe('Vault scope (default "global").'),
  purpose: z
    .string()
    .trim()
    .min(1)
    .max(240)
    .describe('Concise explanation shown to the owner describing why this secret is needed.'),
  placeholder: z
    .string()
    .trim()
    .max(120)
    .optional()
    .describe('Optional non-secret input placeholder hint (e.g. "ghp_...").'),
  allowedHosts: z
    .array(z.string().trim().min(3).max(253))
    .max(16)
    .optional()
    .describe(
      'Optional public HTTPS hostnames allowed to receive this secret via http_request (e.g. ["api.example.com"]).',
    ),
  botScope: z
    .enum(['all', 'current'])
    .optional()
    .describe('Who may consume this Vault secret: "all" owner BOTs (default) or only the "current" BOT.'),
});

export const requestMcpSetupSchema = z.strictObject({
  name: z.string().trim().min(1).max(80).describe('Display name for the MCP server (e.g. "Linear", "Notion").'),
  url: z
    .string()
    .trim()
    .min(8)
    .max(2048)
    .describe('Public HTTP or HTTPS MCP endpoint URL (never include credentials or API keys in the URL).'),
  transport: z.enum(['http', 'sse']).optional().describe('Remote MCP transport (default "http").'),
  headerName: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .optional()
    .describe('Optional auth header name if the server expects a token (default "Authorization").'),
  note: z.string().trim().max(240).optional().describe('Optional short setup guidance shown on the confirmation card.'),
});

export const VAULT_LIST_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'vault_list',
  domain: 'settings',
  description:
    'List saved TideHand encrypted Vault credential names and metadata (scope, maskedHint, allowedHosts) accessible to this BOT without ever returning plaintext secrets.',
  guidance:
    'Call vault_list before calling request_secret_handoff to check whether a required API key or token is already configured. Consume saved secrets via http_request (vaultHeaders) or run_shell (vaultEnv).',
  searchAlias: 'vault_list list_vault list_api_keys secrets credentials 凭据列表 保险库 密钥列表',
  schema: vaultListSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'deferred',
});

export const REQUEST_SECRET_HANDOFF_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'request_secret_handoff',
  domain: 'settings',
  description:
    'Open an in-place zero-touch secret input card so the owner can save an API key, token, or password directly into the encrypted Vault without exposing plaintext to the chat or model.',
  guidance:
    'Use request_secret_handoff whenever a task needs a new API key or Vault credential. Pass allowedHosts (e.g. ["api.example.com"]) when the token targets specific HTTPS API host(s). Never ask the user to paste secrets into normal chat messages.',
  searchAlias:
    'request_secret_handoff request_api_key input_handoff vault secret credential 代填密钥 填写API Key 凭据 保险库',
  schema: requestSecretHandoffSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'deferred',
});

export const REQUEST_MCP_SETUP_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'request_mcp_setup',
  domain: 'settings',
  description:
    'Open an in-place MCP setup card pre-filled with a public server name and HTTP(S) URL so the owner can optionally enter a token and save/connect the MCP server without exposing credentials to the model.',
  guidance:
    'Pass only public name, URL, and transport. Never include API keys or tokens in the URL or note; the owner enters any secret directly in the secure input card.',
  searchAlias: 'request_mcp_setup add_mcp_server connect_mcp 新增MCP 添加MCP 连接MCP服务',
  schema: requestMcpSetupSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  approvalTier: 'L0_auto',
  exposure: 'deferred',
});

export const SECRET_HANDOFF_TOOL_SPECS: readonly BuiltinToolSpec[] = [
  VAULT_LIST_SPEC,
  REQUEST_SECRET_HANDOFF_SPEC,
  REQUEST_MCP_SETUP_SPEC,
];

export const SECRET_HANDOFF_TOOL_NAMES = new Set(SECRET_HANDOFF_TOOL_SPECS.map((spec) => spec.name));

function validatePublicMcpUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new HostError('INVALID_FIELD', { field: 'url', reason: 'Must be a valid HTTP or HTTPS URL.' });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new HostError('INVALID_FIELD', { field: 'url', reason: 'Only http:// and https:// URLs are allowed.' });
  }
  if (parsed.username || parsed.password || URL_SECRET_QUERY_RE.test(parsed.search)) {
    throw new HostError('SETTINGS_SECRET_FIELD_FORBIDDEN', {
      field: 'url',
      reason: 'Never embed credentials or tokens in the MCP URL. Let the owner enter secrets in the secure card.',
    });
  }
  return parsed.toString();
}

export interface ExecuteSecretHandoffDeps {
  store: Store;
  execution: Execution;
  name: string;
  input: Data;
  intent: () => void;
  nonOwnerRun: boolean;
  vault?: Vault;
  mcp?: ReturnType<typeof createMcp>;
}

export async function executeSecretHandoffTool(deps: ExecuteSecretHandoffDeps): Promise<Data> {
  const { store, execution, name, input, intent, nonOwnerRun, vault, mcp } = deps;

  // -------------------------------------------------------------------------
  // vault_list (read-only metadata discovery for owner runs, zero plaintext)
  // -------------------------------------------------------------------------
  if (name === VAULT_LIST_SPEC.name) {
    if (!vault) throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
    if (
      nonOwnerRun ||
      (execution.run.request.origin?.kind === 'channel' && execution.run.request.origin?.chatType === 'group')
    ) {
      throw new HostError('VAULT_ACCESS_DENIED', {
        reason: 'Vault listing is unavailable in non-owner or external group runs.',
      });
    }
    const parsed = parseToolArguments(name, vaultListSchema, input, VAULT_LIST_SPEC.inputSchema);
    intent();
    const entries = vault.listAccessibleMeta({
      scope: parsed.scope as VaultScope | undefined,
      executor: execution.run.request.executor,
      includeSsh: parsed.scope === 'ssh',
    });
    return {
      count: entries.length,
      entries: entries.map((entry) => ({
        name: entry.name,
        scope: entry.scope,
        maskedHint: entry.maskedHint,
        ...(entry.description ? { description: entry.description } : {}),
        ...(entry.allowedHosts?.length ? { allowedHosts: entry.allowedHosts } : {}),
        ...(entry.allowedBotIds?.length ? { allowedBotIds: entry.allowedBotIds } : {}),
        updatedAt: entry.updatedAt,
      })),
      usageHint:
        parsed.scope === 'ssh'
          ? 'Attach a scope="ssh" Vault key to a host via ssh_manage_host({ vaultSecretName }) and execute remote commands via ssh_exec. Plaintext values are never returned.'
          : 'Use http_request with vaultHeaders for HTTPS APIs, or run_shell with vaultEnv for CLI commands/scripts. Plaintext values are never returned.',
    };
  }

  assertNoSecretFields(input);
  assertOwnerSettingsWrite(store, execution.run, nonOwnerRun, 'secret_handoff');

  // -------------------------------------------------------------------------
  // request_secret_handoff
  // -------------------------------------------------------------------------
  if (name === REQUEST_SECRET_HANDOFF_SPEC.name) {
    if (!vault) throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
    const parsed = parseToolArguments(name, requestSecretHandoffSchema, input, REQUEST_SECRET_HANDOFF_SPEC.inputSchema);
    if (!SAFE_VAULT_NAME_RE.test(parsed.name)) {
      throw new HostError('INVALID_FIELD', {
        field: 'name',
        reason: 'Vault name must start with a letter and contain only letters, digits, ., _, :, or - (2..96 chars).',
      });
    }
    const normalizedAllowedHosts = normalizeVaultAllowedHosts(parsed.allowedHosts);
    const botScope = parsed.botScope ?? 'all';
    const allowedBotIds =
      botScope === 'current' && execution.run.request.executor.kind === 'bot'
        ? [execution.run.request.executor.id]
        : undefined;
    const scope = parsed.scope ?? 'global';
    intent();
    const response = await execution.ask('input', {
      type: 'secret_handoff',
      secretHandoff: true,
      toolName: name,
      toolLabel: `Save secret · ${parsed.name}`,
      vaultName: parsed.name,
      scope,
      question: parsed.purpose,
      ...(parsed.placeholder ? { placeholder: parsed.placeholder } : {}),
      ...(normalizedAllowedHosts?.length ? { allowedHosts: normalizedAllowedHosts } : {}),
      ...(botScope === 'current' ? { botScope: 'current' } : {}),
    });

    if (response.decision !== 'allow') {
      return { status: 'cancelled', vaultName: parsed.name };
    }
    const secretValue = typeof response.answer === 'string' ? response.answer.trim() : '';
    if (!secretValue) {
      return { status: 'cancelled', vaultName: parsed.name };
    }

    const saved = (await vault.handlers['vault.set']({
      name: parsed.name,
      scope,
      value: secretValue,
      description: parsed.purpose,
      ...(normalizedAllowedHosts !== undefined ? { allowedHosts: normalizedAllowedHosts } : {}),
      ...(allowedBotIds !== undefined ? { allowedBotIds } : {}),
    })) as {
      id: string;
      name: string;
      scope: string;
      maskedHint: string;
      allowedHosts?: string[];
      allowedBotIds?: string[];
      version: number;
    };

    // Return ONLY redacted metadata — never the plaintext secret.
    return {
      status: 'saved',
      vaultId: saved.id,
      vaultName: saved.name,
      scope: saved.scope,
      maskedHint: saved.maskedHint,
      ...(saved.allowedHosts?.length ? { allowedHosts: saved.allowedHosts } : {}),
      ...(saved.allowedBotIds?.length ? { allowedBotIds: saved.allowedBotIds } : {}),
      version: saved.version,
      usageHint:
        'Saved in encrypted Vault. Call http_request with vaultHeaders (HTTPS APIs) or run_shell with vaultEnv (CLI/scripts) right now in this turn.',
    };
  }

  // -------------------------------------------------------------------------
  // request_mcp_setup
  // -------------------------------------------------------------------------
  if (!mcp) throw new HostError('TOOL_NOT_AVAILABLE', { toolName: name });
  const parsed = parseToolArguments(name, requestMcpSetupSchema, input, REQUEST_MCP_SETUP_SPEC.inputSchema);
  const safeUrl = validatePublicMcpUrl(parsed.url);
  const transport = parsed.transport ?? 'http';
  const headerName = parsed.headerName ?? 'Authorization';
  if (!SAFE_HEADER_NAME_RE.test(headerName)) {
    throw new HostError('INVALID_FIELD', { field: 'headerName', reason: 'Invalid HTTP header name.' });
  }

  intent();
  const response = await execution.ask('input', {
    type: 'mcp_setup',
    secretHandoff: true,
    allowEmptyAnswer: true,
    toolName: name,
    toolLabel: `Connect MCP · ${parsed.name}`,
    mcpName: parsed.name,
    url: safeUrl,
    transport,
    headerName,
    question:
      parsed.note ??
      `Review and connect MCP server "${parsed.name}" (${safeUrl}). Enter an optional credential below or leave blank if public.`,
  });

  if (response.decision !== 'allow') {
    return { status: 'cancelled', name: parsed.name };
  }

  const rawSubmission = typeof response.answer === 'string' ? response.answer.trim() : '';
  let finalName = parsed.name;
  let finalUrl = safeUrl;
  let finalHeaderName = headerName;
  let secretToken = '';

  if (rawSubmission.startsWith('{')) {
    try {
      const obj = JSON.parse(rawSubmission) as Record<string, unknown>;
      if (typeof obj.name === 'string' && obj.name.trim()) finalName = obj.name.trim().slice(0, 80);
      if (typeof obj.url === 'string' && obj.url.trim()) finalUrl = validatePublicMcpUrl(obj.url.trim());
      if (typeof obj.headerName === 'string' && SAFE_HEADER_NAME_RE.test(obj.headerName.trim())) {
        finalHeaderName = obj.headerName.trim();
      }
      if (typeof obj.token === 'string') secretToken = obj.token.trim();
    } catch {
      secretToken = rawSubmission;
    }
  } else if (rawSubmission) {
    secretToken = rawSubmission;
  }

  // TideHand's remote MCP transport handles Streamable HTTP / SSE endpoints under transport: 'http'.
  const persistedTransport = 'http';
  const savePayload: Data = {
    name: finalName,
    transport: persistedTransport,
    url: finalUrl,
    enabled: true,
    authKind: secretToken ? 'headers' : 'none',
    ...(secretToken
      ? {
          secretHeaders: {
            [finalHeaderName]:
              finalHeaderName.toLowerCase() === 'authorization' && !/^[A-Za-z]+\s+/.test(secretToken)
                ? `Bearer ${secretToken}`
                : secretToken,
          },
        }
      : {}),
  };

  const saved = (await mcp.handlers['tools.save'](savePayload)) as {
    id: string;
    version: number;
    name: string;
    status: string;
    tools?: unknown[];
  };

  let probedStatus = saved.status;
  let toolCount = Array.isArray(saved.tools) ? saved.tools.length : 0;
  let probeError: string | undefined;
  try {
    const probed = (await mcp.handlers['tools.testConnection']({
      id: saved.id,
      expectedVersion: saved.version,
    })) as { status: string; tools?: unknown[] };
    probedStatus = probed.status;
    toolCount = Array.isArray(probed.tools) ? probed.tools.length : 0;
  } catch (err) {
    probeError = err instanceof HostError ? err.code : 'MCP_CONNECTION_FAILED';
  }

  return {
    status: 'saved',
    serverId: saved.id,
    name: saved.name,
    transport,
    serverStatus: probedStatus,
    toolCount,
    hasCredentials: Boolean(secretToken),
    effective: 'next_turn',
    ...(probeError ? { probeError } : {}),
  };
}
