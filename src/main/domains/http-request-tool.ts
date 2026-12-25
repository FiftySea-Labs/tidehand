import { z } from 'zod';
import { HostError, type Data, type Execution, type Store } from '../../shared/host';
import type { TrustedLanEndpoint } from '../../shared/trusted-lan';
import { redactInlineSecrets } from '../policy/redact';
import { listTrustedLanEndpoints, matchTrustedLanEndpoint } from './trusted-lan';
import type { PrincipalAclPolicy } from '../remote/acl';
import { guardedFetch, readBodyLimited, type DnsLookupFn } from './net-guard';
import {
  defineBuiltinTool,
  MAX_LIFECYCLE_INPUT_CHARS,
  parseToolArguments,
  type BuiltinToolSpec,
} from './tool-registry';
import {
  isExternalGroupChannel,
  isNativeGroupChatRun,
  isNonOwnerRun,
  isPrivateOwnerNativeGroupChat,
  isTrustedOwnerBypass,
} from './trusted-policy';
import type { Vault } from './vault';
import { redactHeaderRecord, redactVaultSecrets, type RedactableVaultSecret } from './vault-redactor';
import { resolveExecutorWorkspace } from './workspace-tools';

const MAX_REQUEST_BODY_BYTES = 256 * 1024;
const MAX_RESPONSE_BODY_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_CHARS = 16_000;
const HARD_MAX_CHARS = 40_000;
const DEFAULT_TIMEOUT_MS = 20_000;
const MAX_TIMEOUT_MS = 60_000;

const SAFE_HEADER_NAME_RE = /^[A-Za-z][A-Za-z0-9-]{0,63}$/;
const HEADER_CRLF_RE = /[\r\n]/;
const FORBIDDEN_REQUEST_HEADERS = new Set([
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'upgrade',
  'proxy-authorization',
  'cookie',
]);
const SECRET_LITERAL_HEADERS = new Set(['authorization', 'proxy-authorization', 'cookie']);
const READ_ONLY_METHODS = new Set(['GET', 'HEAD']);
const RESPONSE_HEADERS_ALLOWLIST = new Set([
  'content-type',
  'content-length',
  'cache-control',
  'etag',
  'last-modified',
  'location',
  'retry-after',
  'x-request-id',
  'x-ratelimit-limit',
  'x-ratelimit-remaining',
  'x-ratelimit-reset',
]);

export const httpRequestVaultHeaderSchema = z.strictObject({
  header: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .describe('HTTP header name to populate (e.g. "Authorization", "X-API-Key").'),
  vaultName: z
    .string()
    .trim()
    .min(2)
    .max(96)
    .describe('Exact Vault entry name stored in TideHand Vault (never pass plaintext secrets).'),
  format: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .optional()
    .describe('Optional header template containing "{value}" (e.g. "Bearer {value}"). Defaults to "{value}".'),
});

export const httpRequestSchema = z.strictObject({
  url: z
    .string()
    .trim()
    .min(8)
    .max(2048)
    .describe('Public HTTP or HTTPS URL. HTTPS is strictly required whenever vaultHeaders is used.'),
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']).optional().describe('HTTP method (default "GET").'),
  headers: z
    .record(z.string(), z.string())
    .optional()
    .describe(
      'Optional non-secret request headers (e.g. Accept, Content-Type, Idempotency-Key). Never pass raw tokens here — use vaultHeaders.',
    ),
  vaultHeaders: z
    .array(httpRequestVaultHeaderSchema)
    .max(8)
    .optional()
    .describe('Host-injected Vault credentials mapped into HTTPS request headers without exposing plaintext.'),
  body: z
    .string()
    .max(MAX_REQUEST_BODY_BYTES)
    .optional()
    .describe(
      'Optional raw UTF-8 text request body string for POST/PUT/PATCH/DELETE (mutually exclusive with json). For JSON objects or arrays, prefer the json parameter.',
    ),
  json: z
    .unknown()
    .optional()
    .describe(
      'Optional structured JSON value (pass a native JSON object, array, number, boolean, or null directly — do NOT stringify); host serializes it as UTF-8 with Content-Type: application/json (mutually exclusive with body).',
    ),
  timeoutMs: z
    .number()
    .int()
    .min(1000)
    .max(MAX_TIMEOUT_MS)
    .optional()
    .describe('Request timeout in ms (default 20000, max 60000).'),
  maxChars: z
    .number()
    .int()
    .min(100)
    .max(HARD_MAX_CHARS)
    .optional()
    .describe('Max response body characters returned (default 16000, max 40000).'),
});

export const HTTP_REQUEST_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'http_request',
  domain: 'web',
  description:
    'Send an SSRF-guarded HTTP(S) API request (GET/POST/PUT/PATCH/DELETE/HEAD) with optional host-side Vault credential header injection (zero plaintext exposure).',
  guidance:
    'Use http_request for authenticated REST APIs and JSON endpoints across all runtimes. Check vault_list first to verify Vault entry names, and pass credentials exclusively via vaultHeaders (e.g. { header: "Authorization", vaultName: "API_TOKEN", format: "Bearer {value}" }). HTTPS is strictly required when injecting Vault secrets.',
  searchAlias: 'http_request api rest curl fetch bearer token vault header post put patch delete auth',
  schema: httpRequestSchema,
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: true,
  },
  approvalTier: 'L2_confirm',
  exposure: 'deferred',
  maxInputChars: MAX_LIFECYCLE_INPUT_CHARS,
  spillEligible: true,
});

export interface HttpRequestApprovalRequest {
  method: string;
  url: string;
  host: string;
  path: string;
  isMutating: boolean;
  vaultNames: string[];
  vaultHeaders: Array<{ header: string; vaultName: string }>;
  bodyPreview?: string;
}

export interface ExecuteHttpRequestDeps {
  store: Store;
  execution: Execution;
  rawInput: Data;
  intent: () => void;
  approveRequest: (req: HttpRequestApprovalRequest) => Promise<void>;
  vault?: Vault;
  principalPolicy?: PrincipalAclPolicy;
  dataRoot?: string;
  trustedLanEndpoints?: readonly TrustedLanEndpoint[];
  fetchImpl?: typeof fetch;
  lookupImpl?: DnsLookupFn;
}

function sanitizeHeaderValue(name: string, value: string): string {
  if (HEADER_CRLF_RE.test(value)) {
    throw new HostError('INVALID_FIELD', { field: `headers.${name}`, reason: 'Header values must not contain CR/LF.' });
  }
  return value;
}

function collectSafeResponseHeaders(
  headers: Headers,
  secrets: readonly RedactableVaultSecret[],
): Record<string, string> {
  const picked: Record<string, string> = {};
  headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (RESPONSE_HEADERS_ALLOWLIST.has(lower)) {
      picked[lower] = value;
    }
  });
  return redactHeaderRecord(picked, secrets);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function normalizeHttpRequestInput(rawInput: Data): Data {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) return rawInput;
  const rawBody = rawInput.body;
  // Models frequently pass a plain JSON object or array into `body` instead of `json`.
  // When `json` is not also set, safely normalize structured plain objects/arrays to `json`
  // so Content-Type: application/json and size/method guards apply consistently while still
  // rejecting non-plain objects (Date, Map, Set, RegExp, Buffer).
  if (rawInput.json === undefined && (Array.isArray(rawBody) || isPlainObject(rawBody))) {
    const { body: _movedBody, ...rest } = rawInput;
    return { ...rest, json: rawBody };
  }
  return rawInput;
}

export async function executeHttpRequest(deps: ExecuteHttpRequestDeps): Promise<Data> {
  const { store, execution, rawInput, intent, approveRequest, vault, principalPolicy, dataRoot } = deps;
  const normalizedInput = normalizeHttpRequestInput(rawInput);
  const args = parseToolArguments(
    HTTP_REQUEST_SPEC.name,
    httpRequestSchema,
    normalizedInput,
    HTTP_REQUEST_SPEC.inputSchema,
    'Pass raw text in "body" (string) OR pass a native JSON object/array directly in "json" (mutually exclusive). Call tool_describe({ name: "http_request" }) for the full schema.',
  );
  const method = args.method ?? 'GET';
  const isMutating = !READ_ONLY_METHODS.has(method);
  const vaultHeaders = args.vaultHeaders ?? [];
  const usesVault = vaultHeaders.length > 0;
  const timeoutMs = args.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxChars = args.maxChars ?? DEFAULT_MAX_CHARS;

  if (args.body !== undefined && args.json !== undefined) {
    throw new HostError('INVALID_FIELD', { field: 'body', reason: 'Provide either body or json, not both.' });
  }
  if ((args.body !== undefined || args.json !== undefined) && !isMutating) {
    throw new HostError('INVALID_FIELD', { field: 'body', reason: `${method} requests cannot include a body.` });
  }

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(args.url);
  } catch {
    throw new HostError('WEB_URL_INVALID', { url: args.url.slice(0, 200) });
  }
  if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
    throw new HostError('WEB_URL_BLOCKED', { reason: 'UNSUPPORTED_SCHEME', protocol: parsedUrl.protocol });
  }
  if (parsedUrl.username || parsedUrl.password) {
    throw new HostError('WEB_URL_BLOCKED', { reason: 'CREDENTIALS_IN_URL' });
  }
  const nonOwner = isNonOwnerRun(execution.run, principalPolicy);
  const isGroupChannel = isExternalGroupChannel(execution.run);
  const lanAllowlist = deps.trustedLanEndpoints ?? listTrustedLanEndpoints(store);
  const matchedTrustedLan = matchTrustedLanEndpoint(parsedUrl, lanAllowlist, {
    nonOwner,
    isGroupChannel,
    executorId: execution.run.request.executor.id,
  });

  if (usesVault && parsedUrl.protocol !== 'https:' && !matchedTrustedLan?.allowVaultHeaders) {
    throw new HostError('WEB_URL_BLOCKED', {
      reason: 'HTTPS_REQUIRED_FOR_VAULT',
      message:
        'Vault credentials can only be injected over HTTPS URLs (or an owner-approved trusted LAN endpoint with allowVaultHeaders enabled).',
    });
  }

  if (usesVault) {
    if (nonOwner || isGroupChannel) {
      throw new HostError('VAULT_ACCESS_DENIED', {
        reason: 'Vault credentials are unavailable in non-owner or external group runs.',
      });
    }
    if (!vault) {
      throw new HostError('VAULT_SECRET_STORE_UNAVAILABLE');
    }
  }

  const mergedHeaders: Record<string, string> = {};
  const usedHeaderNames = new Set<string>();

  if (args.headers) {
    for (const [rawKey, rawValue] of Object.entries(args.headers)) {
      const key = rawKey.trim();
      if (!SAFE_HEADER_NAME_RE.test(key)) {
        throw new HostError('INVALID_FIELD', { field: 'headers', reason: `Invalid HTTP header name "${rawKey}".` });
      }
      const lower = key.toLowerCase();
      if (SECRET_LITERAL_HEADERS.has(lower)) {
        throw new HostError('SETTINGS_SECRET_FIELD_FORBIDDEN', {
          field: `headers.${key}`,
          reason:
            'Never pass Authorization or Cookie credentials in headers. Store them in Vault and use vaultHeaders.',
        });
      }
      if (FORBIDDEN_REQUEST_HEADERS.has(lower)) {
        throw new HostError('INVALID_FIELD', {
          field: `headers.${key}`,
          reason: `Header "${key}" is managed by the host and cannot be overridden.`,
        });
      }
      if (usedHeaderNames.has(lower)) {
        throw new HostError('INVALID_FIELD', { field: 'headers', reason: `Duplicate header "${key}".` });
      }
      usedHeaderNames.add(lower);
      mergedHeaders[key] = sanitizeHeaderValue(key, rawValue);
    }
  }
  if (!usedHeaderNames.has('accept')) {
    mergedHeaders.Accept = 'application/json, text/plain;q=0.9, text/markdown;q=0.8, */*;q=0.1';
  }
  if (!usedHeaderNames.has('user-agent')) {
    mergedHeaders['User-Agent'] = 'TideHand/1.0 (+https://github.com/FiftySea-Labs/tidehand)';
  }

  let bodyText: string | undefined;
  if (args.json !== undefined) {
    try {
      bodyText = JSON.stringify(args.json);
    } catch {
      throw new HostError('INVALID_FIELD', { field: 'json', reason: 'JSON payload is not serializable.' });
    }
    if (Buffer.byteLength(bodyText, 'utf8') > MAX_REQUEST_BODY_BYTES) {
      throw new HostError('INVALID_FIELD', {
        field: 'json',
        reason: `Serialized JSON exceeds ${MAX_REQUEST_BODY_BYTES} bytes.`,
      });
    }
    if (!usedHeaderNames.has('content-type')) {
      mergedHeaders['Content-Type'] = 'application/json';
    }
  } else if (args.body !== undefined) {
    if (Buffer.byteLength(args.body, 'utf8') > MAX_REQUEST_BODY_BYTES) {
      throw new HostError('INVALID_FIELD', {
        field: 'body',
        reason: `Request body exceeds ${MAX_REQUEST_BODY_BYTES} bytes.`,
      });
    }
    bodyText = args.body;
  }

  const vaultHeaderNames: string[] = [];
  const vaultNames: string[] = [];
  const vaultHeaderBindings: Array<{ header: string; vaultName: string }> = [];
  const pendingVaultHeaders: Array<{ headerKey: string; format: string; vaultName: string }> = [];

  // Phase 1 (Pre-approval): validate header names, formats, and Vault metadata/ACL/host rules ONLY.
  // Never decrypt OS Keychain plaintext before interactive approval succeeds.
  for (const vh of vaultHeaders) {
    const headerKey = vh.header.trim();
    if (!SAFE_HEADER_NAME_RE.test(headerKey)) {
      throw new HostError('INVALID_FIELD', {
        field: 'vaultHeaders',
        reason: `Invalid HTTP header name "${vh.header}".`,
      });
    }
    const lower = headerKey.toLowerCase();
    if (FORBIDDEN_REQUEST_HEADERS.has(lower)) {
      throw new HostError('INVALID_FIELD', {
        field: 'vaultHeaders',
        reason: `Header "${headerKey}" cannot receive Vault credentials.`,
      });
    }
    if (usedHeaderNames.has(lower)) {
      throw new HostError('INVALID_FIELD', {
        field: 'vaultHeaders',
        reason: `Header "${headerKey}" is specified more than once.`,
      });
    }
    const format = vh.format ?? '{value}';
    if (!format.includes('{value}') || HEADER_CRLF_RE.test(format)) {
      throw new HostError('INVALID_FIELD', {
        field: 'vaultHeaders',
        reason: 'format must contain "{value}" and must not include line breaks.',
      });
    }

    const entry = vault!.preflightForExecution({
      name: vh.vaultName,
      purpose: 'http',
      executor: execution.run.request.executor,
      hostname: parsedUrl.hostname,
    });

    usedHeaderNames.add(lower);
    vaultHeaderNames.push(headerKey);
    vaultHeaderBindings.push({ header: headerKey, vaultName: entry.name });
    if (!vaultNames.includes(entry.name)) {
      vaultNames.push(entry.name);
    }
    pendingVaultHeaders.push({ headerKey, format, vaultName: entry.name });
  }

  const ws = resolveExecutorWorkspace(store, execution.run, principalPolicy, dataRoot);
  const isNativeGroupChat = isNativeGroupChatRun(execution.run);
  const trustedOwnerBypass = isTrustedOwnerBypass(ws.policy, {
    isGroupChannel,
    nonOwnerRun: nonOwner,
    isNativeGroupChat,
    privateOwnerGroup: isNativeGroupChat ? isPrivateOwnerNativeGroupChat(store, execution.run, principalPolicy) : false,
    allowNonOwnerTrusted: principalPolicy?.capabilities.allowTrustedMode === true,
  });
  const mustApprove = isGroupChannel ? true : (isMutating || usesVault) && !trustedOwnerBypass;

  if (mustApprove) {
    const safeDisplayUrl = redactInlineSecrets(`${parsedUrl.origin}${parsedUrl.pathname}${parsedUrl.search}`);
    const bodyPreview =
      bodyText !== undefined
        ? redactInlineSecrets(bodyText.length > 4096 ? `${bodyText.slice(0, 4096)}…` : bodyText)
        : undefined;
    await approveRequest({
      method,
      url: safeDisplayUrl,
      host: parsedUrl.hostname,
      path: `${parsedUrl.pathname || '/'}${parsedUrl.search}`,
      isMutating,
      vaultNames,
      vaultHeaders: vaultHeaderBindings,
      ...(bodyPreview !== undefined ? { bodyPreview } : {}),
    });
  }

  // Phase 2 (Post-approval): decrypt Vault secrets just-in-time and re-validate ACL/host pinning.
  const resolvedSecrets: RedactableVaultSecret[] = [];
  try {
    for (const spec of pendingVaultHeaders) {
      const resolved = await vault!.resolveForExecution({
        name: spec.vaultName,
        purpose: 'http',
        executor: execution.run.request.executor,
        hostname: parsedUrl.hostname,
      });
      const secretVal = resolved.value;
      if (HEADER_CRLF_RE.test(secretVal)) {
        throw new HostError('INVALID_FIELD', {
          field: 'vaultHeaders',
          reason: `Vault entry "${resolved.entry.name}" contains line breaks and cannot be injected into an HTTP header.`,
        });
      }
      resolvedSecrets.push({ name: resolved.entry.name, value: secretVal });
      mergedHeaders[spec.headerKey] = spec.format.split('{value}').join(secretVal);
    }

    intent();

    const { response, finalUrl } = await guardedFetch(args.url, {
      method,
      headers: mergedHeaders,
      ...(bodyText !== undefined ? { body: bodyText } : {}),
      signal: execution.signal,
      timeoutMs,
      maxRedirects: 5,
      trustedLanEndpoint: matchedTrustedLan,
      requireHttps: usesVault && !matchedTrustedLan?.allowVaultHeaders,
      extraSensitiveHeaders: vaultHeaderNames,
      fetchImpl: deps.fetchImpl,
      lookupImpl: deps.lookupImpl,
    });

    const contentType = response.headers.get('content-type') ?? '';
    const { buffer, truncated: bodyBytesTruncated } = await readBodyLimited(response.body, MAX_RESPONSE_BODY_BYTES);
    const rawText = buffer.toString('utf8');
    const scrubbedText = redactVaultSecrets(rawText, resolvedSecrets);

    const lowerMime = contentType.toLowerCase().split(';', 1)[0]?.trim() ?? '';
    let parsedJson: unknown;
    if (
      scrubbedText.length > 0 &&
      !bodyBytesTruncated &&
      (lowerMime === 'application/json' || lowerMime.endsWith('+json'))
    ) {
      try {
        parsedJson = JSON.parse(scrubbedText);
      } catch {
        parsedJson = undefined;
      }
    }

    const charTruncated = scrubbedText.length > maxChars;
    const bodyOut = charTruncated ? scrubbedText.slice(0, maxChars) : scrubbedText;
    const safeHeaders = collectSafeResponseHeaders(response.headers, resolvedSecrets);
    const safeRequestUrl = redactVaultSecrets(args.url, resolvedSecrets);
    const safeFinalUrl = redactVaultSecrets(finalUrl, resolvedSecrets);
    const safeStatusText = redactVaultSecrets(response.statusText, resolvedSecrets);
    const returnParsedJson = parsedJson !== undefined && !charTruncated;

    return {
      ok: response.ok,
      status: response.status,
      statusText: safeStatusText,
      method,
      url: safeRequestUrl,
      finalUrl: safeFinalUrl,
      contentType: lowerMime || 'text/plain',
      headers: safeHeaders,
      ...(returnParsedJson ? { json: parsedJson } : { body: bodyOut }),
      truncated: bodyBytesTruncated || charTruncated,
      ...(vaultNames.length > 0 ? { vaultInjected: vaultNames } : {}),
    };
  } finally {
    for (const headerName of vaultHeaderNames) {
      delete mergedHeaders[headerName];
    }
    resolvedSecrets.length = 0;
  }
}
