import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { HostError, type Data } from '../../shared/host';
import { redactText } from '../diagnostics/redact';
import {
  AcpSessionPool,
  acpNativeModePoolSuffix,
  executeAcpTurn,
  parseAcpSessionOptions,
  resolveAcpDesiredSessionMode,
  resolveAcpNativeWorkspaceMode,
  resolveAcpSessionCwd,
} from './acp';
import type { SpilloverReadOnlyRoot } from './acp/spillover-guard';
import { getHarnessDescriptor } from './harness-descriptors';
import { antigravityProfiles, ANTIGRAVITY_APP_DATA, type AntigravityProfileOptions } from './antigravity-profile';
import { ANTIGRAVITY_WSL_ENV_VALUE, createAntigravityQuotaReader, stripAnsi } from './antigravity-quota';
import type { ResolveRuntime } from './runtimes/manager';
import { buildModelProxyEnv } from './proxy-env';
import { executablePath, processEnv, ProtocolClient, ProtocolError, workspace, type ChildProcesses } from './process';
import {
  isContentFilteredErrorMessage,
  isContextOverflowErrorMessage,
  isProtocolTimeoutErrorMessage,
  isRefusedSessionMessage,
  record,
  RunError,
  str,
  type Connection,
  type Credentials,
  type ListedModel,
  type Runtime,
} from './types';

// Enforce a 12 KB Antigravity eager MCP declaration cap so upstream
// agy's ~16 KB shared tool budget never silently drops TideHand tools.
const ANTIGRAVITY_EAGER_TOOL_BUDGET_BYTES = getHarnessDescriptor('antigravity').defaultMaxEagerBytes ?? 12_000;
// Hand off long approval/input waits at 150s before Antigravity's upstream ~180s MCP tool-call cutoff.
const ANTIGRAVITY_TOOL_CALL_DEADLINE_MS = 150_000;
const ANTIGRAVITY_CONFLICTING_NATIVE_TOOLS = [
  'schedule',
  'run_workflow',
  'swarm',
  'invoke_subagent',
  'define_subagent',
  'manage_subagents',
  'send_message',
  'ask_question',
  'update_steps',
  'manage_task',
] as const;
const ANTIGRAVITY_DISABLED_TOOLS = ANTIGRAVITY_CONFLICTING_NATIVE_TOOLS;
const GOOGLE_OAUTH_PATHS = new Set(['/o/oauth2/auth', '/o/oauth2/v2/auth']);
const GOOGLE_AUTH_URL_RE = /https:\/\/accounts\.google\.com\/[^\s"'<>]+/gu;

type AntigravityLoginPhase =
  | 'starting'
  | 'waiting_browser'
  | 'waiting_code'
  | 'verifying'
  | 'completed'
  | 'failed'
  | 'cancelled';

type AntigravityLoginSession = {
  phase: AntigravityLoginPhase;
  authUrl?: string;
  errorCode?: string;
  errorDetail?: string;
  validationUrl?: string;
  submitCode?: (code: string) => void;
  close: () => void;
};

export function sanitizeAntigravityDetail(raw: string): string {
  return raw
    .replace(/\bBearer\s+\S+/giu, 'Bearer [REDACTED]')
    .replace(/\b(?:code|token|access_token|refresh_token|id_token|state|cookie)=[^&\s;]+/giu, '$1=[REDACTED]')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, 240);
}

export function extractAntigravityValidationUrl(raw: string): string | undefined {
  const matches = raw.match(GOOGLE_AUTH_URL_RE) ?? [];
  for (const candidate of matches) {
    const cleaned = candidate.replace(/[),.;]+$/u, '');
    try {
      const parsed = new URL(cleaned);
      if (
        parsed.protocol === 'https:' &&
        parsed.hostname === 'accounts.google.com' &&
        !parsed.port &&
        !parsed.username &&
        !parsed.password &&
        !GOOGLE_OAUTH_PATHS.has(parsed.pathname)
      ) {
        return parsed.toString();
      }
    } catch {
      // Ignore malformed candidates.
    }
  }
  return undefined;
}

function extractFirstGoogleOAuthUrl(raw: string): string | undefined {
  const matches = raw.match(GOOGLE_AUTH_URL_RE) ?? [];
  for (const candidate of matches) {
    const cleaned = candidate.replace(/[),.;]+$/u, '');
    const validated = withGoogleAccountChooser(cleaned);
    if (validated) return validated;
  }
  return undefined;
}

const DEFAULT_ANTIGRAVITY_MODELS: ListedModel[] = [
  {
    modelId: 'gemini-4-neon',
    name: 'Gemini 4 Neon',
    modelKey: 'antigravity/gemini-4-neon',
    contextWindow: 1_000_000,
    efforts: ['low', 'medium', 'high'],
    tools: true,
    images: true,
  },
  {
    modelId: 'gemini-3-pro-high',
    name: 'Gemini 3 Pro (High)',
    modelKey: 'antigravity/gemini-3-pro-high',
    contextWindow: 1_000_000,
    efforts: ['low', 'medium', 'high'],
    tools: true,
  },
  {
    modelId: 'gemini-3-flash',
    name: 'Gemini 3 Flash',
    modelKey: 'antigravity/gemini-3-flash',
    contextWindow: 1_000_000,
    efforts: ['low', 'medium', 'high'],
    tools: true,
  },
  {
    modelId: 'gemini-2.5-pro',
    name: 'Gemini 2.5 Pro',
    modelKey: 'antigravity/gemini-2.5-pro',
    contextWindow: 1_000_000,
    efforts: ['low', 'medium', 'high'],
    tools: true,
  },
  {
    modelId: 'claude-sonnet-4-6',
    name: 'Claude Sonnet 4.6 (Antigravity)',
    modelKey: 'antigravity/claude-sonnet-4-6',
    contextWindow: 1_000_000,
    efforts: ['low', 'medium', 'high'],
    tools: true,
  },
];

function withGoogleAccountChooser(rawUrl: string): string | undefined {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:' || url.hostname !== 'accounts.google.com' || url.port || url.username || url.password) {
    return undefined;
  }
  if (!GOOGLE_OAUTH_PATHS.has(url.pathname)) return undefined;
  const prompts = (url.searchParams.get('prompt') ?? '').split(' ').filter(Boolean);
  if (!prompts.includes('select_account') && !prompts.includes('none')) {
    url.searchParams.set('prompt', [...prompts, 'select_account'].join(' '));
  }
  return url.toString();
}

const PERMANENT_INVALID_ARGUMENT_RE =
  /\b(?:fieldViolations?|badRequest|invalid\s+(?:field|parameter|param|mime|media|image|audio|video|file|schema|json|tool|function)|unsupported\s+(?:mime|media|content|file|format|type)|mime[_ -]?type|must\s+be|cannot\s+be\s+(?:empty|null)|missing\s+required|contents\[\d+\]|parts\[\d+\]|tools\[\d+\]|functionDeclarations?)\b/iu;

export function isAntigravityTransientInvalidArgument(message: string): boolean {
  if (!/\bINVALID_ARGUMENT\b/iu.test(message)) return false;
  if (!/Request contains an invalid argument\.?/iu.test(message)) return false;
  if (
    isContextOverflowErrorMessage(message) ||
    isContentFilteredErrorMessage(message) ||
    isRefusedSessionMessage(message) ||
    PERMANENT_INVALID_ARGUMENT_RE.test(message)
  ) {
    return false;
  }
  return true;
}

export function isAntigravityCatalogPlaceholderError(message: string): boolean {
  return /\bunknown\s+model(?:\s+key)?\s+['"]?MODEL_PLACEHOLDER_M\d+['"]?/iu.test(message);
}

export function isAntigravityEvictAndRetryError(message: string): boolean {
  return isAntigravityTransientInvalidArgument(message) || isAntigravityCatalogPlaceholderError(message);
}

export function classifyAntigravityError(message: string, code?: number): string {
  if (
    code === -32000 ||
    /\bauth(?:entication)? required\b|\bnot signed in\b|\binvalid credentials\b|\bUNAUTHENTICATED\b|\bVALIDATION_REQUIRED\b/iu.test(
      message,
    )
  ) {
    return 'MODEL_AUTH_REQUIRED';
  }
  if (/\bquota\b.{0,40}\b(?:reached|exhausted|exceeded)\b|\bUsage Limit Reached\b/iu.test(message)) {
    return 'MODEL_QUOTA_EXHAUSTED';
  }
  if (
    /\bRESOURCE_EXHAUSTED\b|\bMODEL_CAPACITY_EX(?:HAUSTED|CEEDED)\b|\b429\b|\brate[ _-]?limit\b|\btoo many requests\b/iu.test(
      message,
    )
  ) {
    return 'MODEL_RATE_LIMITED';
  }
  if (isContextOverflowErrorMessage(message)) {
    return 'MODEL_CONTEXT_OVERFLOW';
  }
  if (isContentFilteredErrorMessage(message)) {
    return 'MODEL_CONTENT_FILTERED';
  }
  if (isRefusedSessionMessage(message)) {
    return 'MODEL_SESSION_REFUSED';
  }
  if (isAntigravityEvictAndRetryError(message)) {
    return 'MODEL_UPSTREAM_TEMPORARY';
  }
  if (
    /\bmodel\b.{0,60}\b(?:not found|not supported|does not exist|unavailable|retired)\b|\bunknown model\b/iu.test(
      message,
    )
  ) {
    return 'MODEL_NOT_FOUND';
  }
  if (
    /\b(?:network issue connecting to the server|connection reset by peer|unexpected EOF|forcibly closed by the remote host|ECONNRESET|ETIMEDOUT)\b/iu.test(
      message,
    )
  ) {
    return 'MODEL_UPSTREAM_TEMPORARY';
  }
  if (isProtocolTimeoutErrorMessage(message)) {
    return 'MODEL_PROTOCOL_TIMEOUT';
  }
  return 'MODEL_PROVIDER_FAILED';
}

function buildAcpArgs(geminiDir: string, appDataDir: string): string[] {
  return ['acp', `--gemini-dir=${geminiDir}`, `--app-data-dir=${appDataDir}`];
}

const SAFE_SESSION_ID_SEGMENT_RE = /^[A-Za-z0-9._-]+$/u;

export function buildAntigravitySpilloverRoots(
  geminiDir: string,
  appDataDir: string,
  activeSessionId: string,
): SpilloverReadOnlyRoot[] {
  const trimmed = activeSessionId.trim();
  if (!trimmed || trimmed === '.' || trimmed.includes('..') || !SAFE_SESSION_ID_SEGMENT_RE.test(trimmed)) {
    return [];
  }
  return [
    {
      baseDir: geminiDir,
      relativeDir: join(appDataDir, 'brain', trimmed, '.system_generated', 'steps'),
    },
    {
      baseDir: geminiDir,
      relativeDir: join(appDataDir, 'mcp', 'tidehand'),
    },
  ];
}

/**
 * First-class Google Antigravity ACP v1 harness runtime.
 * Supports on-demand managed binary resolution, local sign-in reuse, isolated
 * Google OAuth browser sign-in, Gemini API key authentication, 12 KB
 * MCP tool budget guard, disabled native tools policy, and mid-turn steering.
 */
export function createAntigravity(
  processes: ChildProcesses,
  root: string,
  localHome?: string,
  resolveExecutable: ResolveRuntime = executablePath,
  profileOptions?: AntigravityProfileOptions,
): Runtime {
  const profiles = antigravityProfiles(root, localHome, profileOptions);
  const activeLogins = new Map<string, AntigravityLoginSession>();
  const pool = new AcpSessionPool();

  async function resolveBinary(connection: Connection, signal?: AbortSignal): Promise<string> {
    if (connection.executable) {
      return executablePath(connection.executable, 'antigravity');
    }
    return resolveExecutable(undefined, 'antigravity', signal);
  }

  async function startClient(
    connection: Connection,
    dir: string,
    credentials: Credentials,
    signal?: AbortSignal,
    extraEnv: NodeJS.ProcessEnv = {},
  ) {
    const binary = await resolveBinary(connection, signal);
    signal?.throwIfAborted();
    const state = await profiles.prepare(connection, {
      isolatedTargetDir: join(dir, 'gemini-local'),
      ephemeralHomeDir: dir,
    });
    const proxyEnv = await buildModelProxyEnv({ targetUrl: 'https://accounts.google.com/o/oauth2/v2/auth' });
    const isApiKey = connection.authMode === 'api-key' || (!connection.authMode && !!credentials.apiKey);
    const isIsolatedSubscription = connection.authMode === 'subscription';
    const env = processEnv(dir, binary, {
      ...proxyEnv,
      ...(credentials.envVars ?? {}),
      AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
      GEMINI_HOME: state.geminiDir,
      // Force file-based token storage inside the profile's antigravity-acp folder for
      // isolated Google subscription accounts so macOS Keychain is never shared across accounts.
      ...(isIsolatedSubscription ? { WSL_DISTRO_NAME: ANTIGRAVITY_WSL_ENV_VALUE } : {}),
      ...(isApiKey && credentials.apiKey ? { GEMINI_API_KEY: credentials.apiKey } : {}),
      ...extraEnv,
    });
    if (!isIsolatedSubscription) {
      delete env.WSL_DISTRO_NAME;
    }
    const cwd = join(dir, 'work');
    const client = new ProtocolClient(
      processes.start(binary, buildAcpArgs(state.geminiDir, state.appDataDir), cwd, env),
      'jsonrpc',
    );
    try {
      const hello = await client.call(
        'initialize',
        {
          protocolVersion: 1,
          clientInfo: { name: 'tidehand', title: 'TideHand', version: '0.1.0' },
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
            elicitation: { form: {} },
          },
        },
        20_000,
      );
      if (hello.protocolVersion !== 1) throw new HostError('MODEL_PROTOCOL_ERROR');
      const authMethods = Array.isArray(hello.authMethods) ? hello.authMethods.map(record) : [];
      if (isApiKey && credentials.apiKey && authMethods.some((item) => item.id === 'gemini-api-key')) {
        await client.call('authenticate', { methodId: 'gemini-api-key' }, 15_000);
      }
      return { client, hello, state, cwd, authMethods };
    } catch (error) {
      client.close();
      if (error instanceof ProtocolError) {
        throw new HostError(classifyAntigravityError(error.protocolMessage ?? error.message, error.protocolCode));
      }
      throw error;
    }
  }

  async function inspectAccount(connection: Connection, credentials?: Credentials) {
    if (connection.authMode === 'api-key') {
      return {
        fingerprint: connection.accountFingerprint ?? profiles.fingerprintFromState(`apikey:${connection.id}`),
        label: 'Gemini API Key',
        models: DEFAULT_ANTIGRAVITY_MODELS,
      };
    }
    return workspace(async (dir) => {
      const { client, state, cwd } = await startClient(connection, dir, credentials ?? {});
      try {
        const session = await client.call(
          'session/new',
          {
            cwd,
            mcpServers: [],
            _meta: { antigravity: { disabledTools: [...ANTIGRAVITY_DISABLED_TOOLS] } },
          },
          25_000,
        );
        const { models } = parseAcpSessionOptions(session, { modelKeyPrefix: 'antigravity', tools: true });
        const token = await profiles.readTokenFromDir(state.geminiDir, state.appDataDir);
        const meta = record(session._meta);
        const plan = str(meta.planName) ?? str(record(meta.account).plan);
        const email = token?.email ?? state.email ?? str(record(meta.account).email);
        const seed =
          email ??
          `${connection.authMode ?? 'subscription'}:${state.sourceGeminiDir ?? state.geminiDir}:${plan ?? 'antigravity'}`;
        const fingerprint = profiles.fingerprintFromState(seed);
        if (connection.accountFingerprint && connection.accountFingerprint !== fingerprint) {
          throw new HostError('MODEL_ACCOUNT_CHANGED');
        }
        const label = [email, plan].filter(Boolean).join(' · ') || 'Google Antigravity';
        return {
          fingerprint,
          label,
          models: models.length > 0 ? models : DEFAULT_ANTIGRAVITY_MODELS,
        };
      } catch (error) {
        if (error instanceof ProtocolError) {
          throw new HostError(classifyAntigravityError(error.protocolMessage ?? error.message, error.protocolCode));
        }
        throw error;
      } finally {
        client.close();
      }
    });
  }

  const quotaReader = createAntigravityQuotaReader({
    processes,
    profiles,
    resolveBinary,
    localHome,
  });

  return {
    tools: true,
    steerMode: 'reported',
    inspectAccount,
    quota: (connection) => quotaReader.read(connection),
    async forgetProfile(connection) {
      pool.evictConnection(connection.id);
      await profiles.forget(connection);
    },
    hasLocalAccount: profiles.hasLocalAccount,
    inspectLocal: () => profiles.inspectLocal(),
    cancelLogin(connection) {
      const existing = activeLogins.get(connection.id);
      if (existing) {
        existing.phase = 'cancelled';
        existing.close();
        activeLogins.delete(connection.id);
      }
    },
    loginStatus(connection) {
      const session = activeLogins.get(connection.id);
      if (!session) return undefined;
      return {
        phase: session.phase,
        ...(session.authUrl ? { authUrl: session.authUrl } : {}),
        ...(session.errorCode ? { errorCode: session.errorCode } : {}),
        ...(session.errorDetail ? { errorDetail: session.errorDetail } : {}),
        ...(session.validationUrl ? { validationUrl: session.validationUrl } : {}),
      };
    },
    submitLoginCode(connection, code) {
      const session = activeLogins.get(connection.id);
      if (!session?.submitCode || session.phase !== 'waiting_code') {
        throw new HostError('MODEL_AUTH_FLOW_UNAVAILABLE');
      }
      const trimmed = code.trim();
      if (!trimmed || /[\r\n\u0000-\u001f]/u.test(trimmed)) {
        throw new HostError('INVALID_MODEL_INPUT');
      }
      session.phase = 'verifying';
      session.submitCode(trimmed);
    },
    async login(connection, options) {
      if (connection.authMode === 'local') throw new HostError('MODEL_LOCAL_ACCOUNT_REAUTHORIZE');
      const previous = activeLogins.get(connection.id);
      if (previous) {
        previous.phase = 'cancelled';
        previous.close();
        activeLogins.delete(connection.id);
      }

      if (options?.mode === 'code') {
        let resolveUrl!: (data: Data) => void;
        let rejectUrl!: (error: unknown) => void;
        const urlPromise = new Promise<Data>((resolve, reject) => {
          resolveUrl = resolve;
          rejectUrl = reject;
        });

        const controller = new AbortController();
        let childProc: ReturnType<ChildProcesses['start']> | undefined;
        let settledUrl = false;
        const cleanupProcess = () => {
          controller.abort();
          if (childProc && childProc.exitCode == null && childProc.signalCode == null) {
            try {
              childProc.kill('SIGTERM');
            } catch {
              // Ignore already-exited child.
            }
          }
        };

        const session: AntigravityLoginSession = {
          phase: 'starting',
          close: cleanupProcess,
          submitCode: (trimmedCode: string) => {
            try {
              childProc?.stdin.write(`${trimmedCode}\n`);
            } catch {
              session.phase = 'failed';
              session.errorCode = 'MODEL_AUTH_FAILED';
            }
          },
        };
        activeLogins.set(connection.id, session);

        void workspace(async (dir) => {
          try {
            const binary = await resolveBinary(connection, controller.signal);
            const state = await profiles.prepare(connection);
            const proxyEnv = await buildModelProxyEnv({ targetUrl: 'https://accounts.google.com/o/oauth2/v2/auth' });
            const env = processEnv(dir, binary, {
              ...proxyEnv,
              AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
              GEMINI_HOME: state.geminiDir,
              WSL_DISTRO_NAME: ANTIGRAVITY_WSL_ENV_VALUE,
              // Trigger headless paste-code OAuth mode in `antigravity acp --login`.
              SSH_CONNECTION: '127.0.0.1 0 127.0.0.1 0',
            });
            const child = processes.start(
              binary,
              [...buildAcpArgs(state.geminiDir, state.appDataDir), '--login'],
              join(dir, 'work'),
              env,
            );
            childProc = child;
            let outputBuffer = '';
            const scanChunk = (chunk: Buffer | string) => {
              const cleaned = stripAnsi(String(chunk));
              outputBuffer = (outputBuffer + cleaned).slice(-16_384);
              if (!settledUrl) {
                const found = extractFirstGoogleOAuthUrl(outputBuffer);
                if (found) {
                  settledUrl = true;
                  session.authUrl = found;
                  session.phase = 'waiting_code';
                  resolveUrl({ authUrl: found, started: true, phase: 'waiting_code', mode: 'code' });
                }
              }
            };
            child.stdout.on('data', scanChunk);
            child.stderr.on('data', scanChunk);

            const exitCode = await new Promise<number | null>((resolve, reject) => {
              const timeout = setTimeout(() => {
                cleanupProcess();
                reject(new HostError('MODEL_AUTH_TIMEOUT'));
              }, 5 * 60_000);
              timeout.unref?.();
              child.once('error', (err) => {
                clearTimeout(timeout);
                reject(err);
              });
              child.once('close', (code) => {
                clearTimeout(timeout);
                resolve(code);
              });
            });

            if (session.phase === 'cancelled' || controller.signal.aborted) {
              if (!settledUrl) {
                settledUrl = true;
                rejectUrl(new HostError('MODEL_LOGIN_CANCELLED'));
              }
              return;
            }
            if (exitCode === 0) {
              session.phase = 'completed';
              if (!settledUrl) {
                settledUrl = true;
                resolveUrl({ started: true, completed: true, phase: 'completed', mode: 'code' });
              }
            } else {
              const validationUrl = extractAntigravityValidationUrl(outputBuffer);
              const detail = sanitizeAntigravityDetail(outputBuffer);
              const code = classifyAntigravityError(outputBuffer);
              session.phase = 'failed';
              session.errorCode = code === 'MODEL_PROVIDER_FAILED' ? 'MODEL_AUTH_FAILED' : code;
              session.errorDetail = detail || undefined;
              session.validationUrl = validationUrl;
              if (!settledUrl) {
                settledUrl = true;
                rejectUrl(new HostError(session.errorCode));
              }
            }
          } catch (error) {
            if (session.phase !== 'cancelled') {
              const rawMsg = error instanceof Error ? error.message : String(error);
              session.phase = 'failed';
              session.errorCode = error instanceof HostError ? error.code : classifyAntigravityError(rawMsg);
              session.errorDetail = sanitizeAntigravityDetail(rawMsg);
              session.validationUrl = extractAntigravityValidationUrl(rawMsg);
            }
            if (!settledUrl) {
              settledUrl = true;
              rejectUrl(error);
            }
          } finally {
            cleanupProcess();
          }
        }).catch((error) => {
          if (!settledUrl) {
            settledUrl = true;
            rejectUrl(error);
          }
        });

        return urlPromise;
      }

      let resolveUrl!: (data: Data) => void;
      let rejectUrl!: (error: unknown) => void;
      const urlPromise = new Promise<Data>((resolve, reject) => {
        resolveUrl = resolve;
        rejectUrl = reject;
      });

      let client: ProtocolClient | undefined;
      let pollTimer: ReturnType<typeof setInterval> | undefined;
      let openerDir: string | undefined;
      let settledUrl = false;
      const controller = new AbortController();
      const cleanupProcess = () => {
        clearInterval(pollTimer);
        controller.abort();
        client?.close();
        if (openerDir) {
          const dirToRemove = openerDir;
          openerDir = undefined;
          void rm(dirToRemove, { recursive: true, force: true }).catch(() => {});
        }
      };

      const session: AntigravityLoginSession = {
        phase: 'starting',
        close: cleanupProcess,
      };
      activeLogins.set(connection.id, session);

      void workspace(async (dir) => {
        const tmpOpener = await mkdtemp(join(tmpdir(), 'tidehand-agy-signin-'));
        openerDir = tmpOpener;
        const pageFile = join(tmpOpener, 'page');
        if (process.platform === 'win32') {
          // Avoid cmd.exe metacharacter execution on `&` in OAuth URLs by handing raw arguments
          // to a PowerShell script file and reading the target path from an environment variable.
          const ps1Path = join(tmpOpener, 'record-url.ps1');
          const ps1Script =
            'param([string]$u)\r\nif ($u -and $env:TIDEHAND_AGY_PAGE_FILE) { Add-Content -LiteralPath $env:TIDEHAND_AGY_PAGE_FILE -Value $u -Encoding UTF8 }\r\n';
          await writeFile(ps1Path, ps1Script);
          const cmdScript =
            '@echo off\r\npowershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0record-url.ps1" %1\r\n';
          await writeFile(join(tmpOpener, 'open.cmd'), cmdScript);
          await writeFile(join(tmpOpener, 'xdg-open.cmd'), cmdScript);
        } else {
          const escapedPage = pageFile.replaceAll("'", `'\\''`);
          const openerScript = `#!/bin/sh\nprintf '%s\\n' "$1" >> '${escapedPage}'\n`;
          await writeFile(join(tmpOpener, 'open'), openerScript, { mode: 0o700 });
          await writeFile(join(tmpOpener, 'xdg-open'), openerScript, { mode: 0o700 });
        }

        try {
          const basePath = [
            tmpOpener,
            dirname(process.execPath),
            '/opt/homebrew/bin',
            '/usr/local/bin',
            '/usr/bin',
            '/bin',
            process.env.PATH,
          ]
            .filter(Boolean)
            .join(delimiter);
          const started = await startClient(connection, dir, {}, controller.signal, {
            PATH: basePath,
            ...(process.platform === 'win32' ? { TIDEHAND_AGY_PAGE_FILE: pageFile } : {}),
          });
          client = started.client;
          const hasOAuth =
            started.authMethods.length === 0 || started.authMethods.some((item) => item.id === 'oauth-personal');
          if (!hasOAuth) throw new HostError('MODEL_AUTH_FLOW_UNAVAILABLE');

          const tryReadUrl = async () => {
            if (settledUrl) return;
            try {
              const lines = (await readFile(pageFile, 'utf8'))
                .split('\n')
                .map((l) => l.trim())
                .filter(Boolean);
              for (const line of lines) {
                const validated = withGoogleAccountChooser(line);
                if (validated) {
                  settledUrl = true;
                  clearInterval(pollTimer);
                  session.authUrl = validated;
                  session.phase = 'waiting_browser';
                  resolveUrl({ authUrl: validated, started: true, phase: 'waiting_browser' });
                  return;
                }
              }
            } catch {
              // File not yet written by opener script.
            }
          };
          pollTimer = setInterval(() => {
            void tryReadUrl();
          }, 200);

          const authResult = await client.call('authenticate', { methodId: 'oauth-personal' }, 5 * 60_000);
          await tryReadUrl();
          if (session.phase === 'cancelled' || controller.signal.aborted) {
            if (!settledUrl) {
              settledUrl = true;
              rejectUrl(new HostError('MODEL_LOGIN_CANCELLED'));
            }
            return;
          }
          if (!settledUrl) {
            // Some fake or already-authenticated ACP servers complete immediately.
            const directUrl = str(record(record(authResult._meta)['oauth-personal']).signInUrl);
            const validated = directUrl ? withGoogleAccountChooser(directUrl) : undefined;
            settledUrl = true;
            if (validated) {
              // The authenticate RPC already returned a delegated sign-in URL and exited;
              // drop the session entry so completion polling inspects the profile directly.
              activeLogins.delete(connection.id);
              resolveUrl({ authUrl: validated, started: true });
            } else {
              session.phase = 'completed';
              resolveUrl({ started: true, completed: true, phase: 'completed' });
            }
          } else {
            session.phase = 'completed';
          }
        } catch (error) {
          const rawMessage =
            error instanceof ProtocolError
              ? (error.protocolMessage ?? error.message)
              : error instanceof Error
                ? error.message
                : String(error);
          const classified =
            error instanceof ProtocolError
              ? classifyAntigravityError(rawMessage, error.protocolCode)
              : error instanceof HostError
                ? error.code
                : classifyAntigravityError(rawMessage);
          if (session.phase !== 'cancelled' && !controller.signal.aborted) {
            session.phase = 'failed';
            session.errorCode = classified === 'MODEL_PROVIDER_FAILED' ? 'MODEL_AUTH_FAILED' : classified;
            session.errorDetail = sanitizeAntigravityDetail(rawMessage) || undefined;
            session.validationUrl = extractAntigravityValidationUrl(rawMessage);
          }
          if (!settledUrl) {
            settledUrl = true;
            rejectUrl(
              error instanceof ProtocolError
                ? new HostError(classified)
                : error instanceof HostError
                  ? error
                  : new HostError(session.errorCode ?? 'MODEL_AUTH_FAILED'),
            );
          }
        } finally {
          cleanupProcess();
        }
      }).catch((error) => {
        if (!settledUrl) {
          settledUrl = true;
          rejectUrl(error);
        }
      });

      return urlPromise;
    },
    async catalog(connection: Connection, credentials: Credentials) {
      if (connection.authMode === 'local' || connection.authMode === 'subscription') {
        return (await inspectAccount(connection, credentials)).models;
      }
      if (!credentials.apiKey) throw new HostError('MODEL_AUTH_REQUIRED');
      return workspace(async (dir) => {
        const { client, cwd } = await startClient(connection, dir, credentials);
        try {
          const session = await client.call(
            'session/new',
            {
              cwd,
              mcpServers: [],
              _meta: { antigravity: { disabledTools: [...ANTIGRAVITY_DISABLED_TOOLS] } },
            },
            25_000,
          );
          const { models } = parseAcpSessionOptions(session, { modelKeyPrefix: 'antigravity', tools: true });
          return models.length > 0 ? models : DEFAULT_ANTIGRAVITY_MODELS;
        } catch (error) {
          if (error instanceof ProtocolError) {
            throw new HostError(classifyAntigravityError(error.protocolMessage ?? error.message, error.protocolCode));
          }
          throw error;
        } finally {
          client.close();
        }
      });
    },
    async run(input) {
      const isApiKey =
        input.connection.authMode === 'api-key' || (!input.connection.authMode && !!input.credentials.apiKey);
      if (isApiKey && !input.credentials.apiKey) throw new HostError('MODEL_AUTH_REQUIRED');

      let preparedState: Awaited<ReturnType<typeof profiles.prepare>> | undefined;
      const supportsNative = getHarnessDescriptor('antigravity').supportsNativeCliTools;
      const nativeMode = resolveAcpNativeWorkspaceMode(input.executionProfile);
      const allowWebSearch = input.executionProfile
        ? input.executionProfile.allowNativeWeb && input.allowWebSearch !== false
        : input.allowWebSearch === true;
      const conflictingTools = [...ANTIGRAVITY_CONFLICTING_NATIVE_TOOLS, ...(!allowWebSearch ? ['search_web'] : [])];
      const disabledTools = [
        ...conflictingTools,
        ...(!supportsNative || !nativeMode.enabled || !nativeMode.allowShell ? ['run_command'] : []),
        ...(!supportsNative || !nativeMode.enabled || !nativeMode.allowWrites ? ['write_file', 'edit_file'] : []),
      ];
      const allowedNativeTools: RegExp[] = [];
      if (supportsNative && nativeMode.enabled) {
        allowedNativeTools.push(/^read_file$/u);
        if (nativeMode.allowWrites) {
          allowedNativeTools.push(/^write_file$/u, /^edit_file$/u);
        }
        if (nativeMode.allowShell) {
          allowedNativeTools.push(/^run_command$/u);
        }
      }
      if (allowWebSearch) {
        allowedNativeTools.push(/^search[_-]?web$/iu);
      }
      const desiredSessionMode = resolveAcpDesiredSessionMode(input.executionProfile);
      const nativePoolSuffix = acpNativeModePoolSuffix(input.executionProfile, supportsNative);
      const localExternalMcps = input.connection.authMode === 'local' ? await profiles.discoverLocalExternalMcps() : [];
      let hadSideEffect = false;
      const trackedInput: typeof input = {
        ...input,
        accepted(evidence) {
          hadSideEffect = true;
          input.accepted(evidence);
        },
        delta(chunk) {
          if (chunk) hadSideEffect = true;
          input.delta(chunk);
        },
        async callTool(callId, name, args, callOptions) {
          hadSideEffect = true;
          return input.callTool(callId, name, args, callOptions);
        },
      };

      // Cap to 1 fresh-session retry (2 total attempts on the same candidate) and signal
      // `retriesExhausted` to dispatch so outer retry does not multiply total attempts.
      const MAX_TRANSIENT_EVICT_RETRIES = 1;
      for (let retryAttempt = 0; ; retryAttempt += 1) {
        hadSideEffect = false;
        let shouldEvictAndRetry = false;
        try {
          return await executeAcpTurn(
            processes,
            trackedInput,
            {
              profileId: 'antigravity',
              bridgeOptions: {
                maxEagerBytes: ANTIGRAVITY_EAGER_TOOL_BUDGET_BYTES,
                toolCallDeadlineMs: ANTIGRAVITY_TOOL_CALL_DEADLINE_MS,
              },
              ...(localExternalMcps.length > 0 ? { extraSuppressedExternalMcps: localExternalMcps } : {}),
              ...(allowedNativeTools.length > 0 ? { allowedNativeTools } : {}),
              extraDisallowedNativeTools: conflictingTools,
              desiredSessionMode,
              poolable: true,
              poolKeySuffix: `${input.connection.authMode ?? 'subscription'}:${allowWebSearch ? 'web' : 'noweb'}:${nativePoolSuffix}`,
              steerByPromptSince: '1.5.0',
              ...(input.effort ? { promptExtraParams: { _meta: { effort: input.effort } } } : {}),
              prepareSpawn: async (dir) => {
                const binary = await resolveBinary(input.connection, input.signal);
                input.signal.throwIfAborted();
                preparedState = await profiles.prepare(input.connection, {
                  isolatedTargetDir: join(dir, 'gemini-local'),
                  ephemeralHomeDir: dir,
                });
                const proxyEnv = await buildModelProxyEnv({
                  targetUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
                });
                const isIsolatedSubscription = input.connection.authMode === 'subscription';
                const env = processEnv(dir, binary, {
                  ...proxyEnv,
                  ...(input.credentials.envVars ?? {}),
                  AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
                  GEMINI_HOME: preparedState.geminiDir,
                  ...(isIsolatedSubscription ? { WSL_DISTRO_NAME: ANTIGRAVITY_WSL_ENV_VALUE } : {}),
                  ...(isApiKey && input.credentials.apiKey ? { GEMINI_API_KEY: input.credentials.apiKey } : {}),
                });
                if (!isIsolatedSubscription) {
                  delete env.WSL_DISTRO_NAME;
                }
                const geminiDir = preparedState.geminiDir;
                const appDataDir = preparedState.appDataDir;
                const cwd = resolveAcpSessionCwd(dir, input.executionProfile, supportsNative);
                return {
                  command: binary,
                  args: buildAcpArgs(geminiDir, appDataDir),
                  cwd,
                  env,
                  newSessionParams: {
                    _meta: { antigravity: { disabledTools } },
                  },
                  resolveSpilloverReadOnlyDirs: (activeSessionId: string) =>
                    buildAntigravitySpilloverRoots(geminiDir, appDataDir, activeSessionId),
                  protectedRuntimeDirs: [geminiDir],
                };
              },
              onDispose: async () => {
                await preparedState?.cleanup?.();
              },
              afterInitialize: async (client, hello) => {
                const authMethods = Array.isArray(hello.authMethods) ? hello.authMethods.map(record) : [];
                if (isApiKey && input.credentials.apiKey && authMethods.some((item) => item.id === 'gemini-api-key')) {
                  try {
                    await client.call('authenticate', { methodId: 'gemini-api-key' }, 15_000);
                  } catch (error) {
                    if (error instanceof ProtocolError) {
                      throw new HostError(
                        classifyAntigravityError(error.protocolMessage ?? error.message, error.protocolCode),
                      );
                    }
                    throw error;
                  }
                }
              },
              classifyError: (error) => {
                if (error instanceof RunError) return error;
                if (error instanceof ProtocolError) {
                  const detail = error.protocolMessage ?? error.message;
                  const code = classifyAntigravityError(detail, error.protocolCode);
                  const preservedDetails: Data | undefined =
                    error.method || error.protocolCode !== undefined || detail
                      ? {
                          ...(error.method ? { method: error.method } : {}),
                          ...(error.protocolCode !== undefined ? { protocolCode: error.protocolCode } : {}),
                          ...(detail ? { protocolMessage: redactText(detail, { maxLength: 512 }) } : {}),
                        }
                      : undefined;
                  if (code === 'MODEL_CONTEXT_OVERFLOW') {
                    return new RunError(code, 'unexecuted', true, {
                      ...(preservedDetails ?? {}),
                      reason: 'CONTEXT_LENGTH_EXCEEDED',
                    });
                  }
                  if (code === 'MODEL_CONTENT_FILTERED') {
                    return new RunError(code, 'failed', false, {
                      ...(preservedDetails ?? {}),
                      reason: 'CONTENT_FILTERED',
                    });
                  }
                  if (code === 'MODEL_SESSION_REFUSED') {
                    return new RunError(code, 'unexecuted', true, preservedDetails);
                  }
                  if (code === 'MODEL_UPSTREAM_TEMPORARY') {
                    if (detail && isAntigravityEvictAndRetryError(detail)) {
                      pool.evictConnection(input.connection.id);
                      shouldEvictAndRetry = true;
                    }
                    return new RunError(
                      code,
                      hadSideEffect ? 'failed' : 'unexecuted',
                      !hadSideEffect,
                      preservedDetails,
                    );
                  }
                  const validationUrl = detail ? extractAntigravityValidationUrl(detail) : undefined;
                  if (validationUrl || /VALIDATION_REQUIRED|verify_account/iu.test(detail ?? '')) {
                    return new RunError(
                      'MODEL_AUTH_REQUIRED',
                      hadSideEffect ? 'failed' : 'unexecuted',
                      !hadSideEffect,
                      {
                        ...(preservedDetails ?? {}),
                        reason: 'VALIDATION_REQUIRED',
                        ...(validationUrl ? { validationUrl } : {}),
                      },
                    );
                  }
                  const isPreEffectCode =
                    code === 'MODEL_AUTH_REQUIRED' ||
                    code === 'MODEL_QUOTA_EXHAUSTED' ||
                    code === 'MODEL_RATE_LIMITED' ||
                    code === 'MODEL_PROTOCOL_TIMEOUT' ||
                    code === 'MODEL_NOT_FOUND';
                  const outcome = isPreEffectCode && !hadSideEffect ? 'unexecuted' : 'failed';
                  const retryable = isPreEffectCode && !hadSideEffect;
                  return new RunError(code, outcome, retryable, preservedDetails);
                }
                if (error instanceof HostError) {
                  if (error.code === 'MODEL_UPSTREAM_TEMPORARY') {
                    return new RunError(
                      error.code,
                      hadSideEffect ? 'failed' : 'unexecuted',
                      !hadSideEffect,
                      error.details,
                    );
                  }
                  return new RunError(error.code, 'failed', false);
                }
                const fallbackDetail = error instanceof Error ? error.message : String(error ?? '');
                const fallbackCode = fallbackDetail
                  ? classifyAntigravityError(fallbackDetail)
                  : 'MODEL_PROVIDER_FAILED';
                if (fallbackCode === 'MODEL_CONTEXT_OVERFLOW') {
                  return new RunError(fallbackCode, 'unexecuted', true, {
                    reason: 'CONTEXT_LENGTH_EXCEEDED',
                    protocolMessage: redactText(fallbackDetail, { maxLength: 512 }),
                  });
                }
                if (fallbackCode === 'MODEL_CONTENT_FILTERED') {
                  return new RunError(fallbackCode, 'failed', false, {
                    reason: 'CONTENT_FILTERED',
                    protocolMessage: redactText(fallbackDetail, { maxLength: 512 }),
                  });
                }
                if (fallbackCode === 'MODEL_UPSTREAM_TEMPORARY') {
                  if (isAntigravityEvictAndRetryError(fallbackDetail)) {
                    pool.evictConnection(input.connection.id);
                    shouldEvictAndRetry = true;
                  }
                  return new RunError(
                    'MODEL_UPSTREAM_TEMPORARY',
                    hadSideEffect ? 'failed' : 'unexecuted',
                    !hadSideEffect,
                    {
                      protocolMessage: redactText(fallbackDetail, { maxLength: 512 }),
                    },
                  );
                }
                return new RunError('MODEL_PROVIDER_FAILED', 'failed', false);
              },
              resolveAccountFingerprint: () => {
                if (input.connection.accountFingerprint) return input.connection.accountFingerprint;
                if (!preparedState) return undefined;
                const seed =
                  preparedState.email ??
                  (isApiKey
                    ? `apikey:${input.connection.id}`
                    : `${input.connection.authMode ?? 'subscription'}:${preparedState.sourceGeminiDir ?? preparedState.geminiDir}`);
                return profiles.fingerprintFromState(seed);
              },
            },
            pool,
          );
        } catch (err) {
          if (
            shouldEvictAndRetry &&
            !hadSideEffect &&
            !input.signal.aborted &&
            retryAttempt < MAX_TRANSIENT_EVICT_RETRIES
          ) {
            pool.evictConnection(input.connection.id);
            continue;
          }
          if (shouldEvictAndRetry && retryAttempt >= MAX_TRANSIENT_EVICT_RETRIES && err instanceof RunError) {
            throw new RunError(err.code, err.outcome, err.retryable, {
              ...(err.details ?? {}),
              retriesExhausted: true,
            });
          }
          throw err;
        }
      }
    },
    evictConnection(connectionId: string) {
      pool.evictConnection(connectionId);
    },
    close() {
      pool.close();
      quotaReader.close();
      for (const login of activeLogins.values()) login.close();
      activeLogins.clear();
    },
  };
}

export {
  ANTIGRAVITY_APP_DATA,
  ANTIGRAVITY_CONFLICTING_NATIVE_TOOLS,
  ANTIGRAVITY_DISABLED_TOOLS,
  ANTIGRAVITY_EAGER_TOOL_BUDGET_BYTES,
  ANTIGRAVITY_TOOL_CALL_DEADLINE_MS,
  DEFAULT_ANTIGRAVITY_MODELS,
};
