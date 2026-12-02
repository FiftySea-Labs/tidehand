import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { HostError, type Data } from '../../shared/host';
import { normalizeGenericUsage } from '../usage/normalize';
import { createControlledToolBridge, isControlledBridgeTool, wrapPromptEnvelope } from './acp-bridge';
import { antigravityProfiles, ANTIGRAVITY_APP_DATA, type AntigravityProfileOptions } from './antigravity-profile';
import { ANTIGRAVITY_WSL_ENV_VALUE, createAntigravityQuotaReader, stripAnsi } from './antigravity-quota';
import type { ResolveRuntime } from './runtimes/manager';
import { buildModelProxyEnv } from './proxy-env';
import {
  completion,
  DEFAULT_MAX_RUN_TIMEOUT_MS,
  executablePath,
  processEnv,
  ProtocolClient,
  ProtocolError,
  workspace,
  type ChildProcesses,
} from './process';
import {
  isRefusedSessionMessage,
  record,
  RunError,
  str,
  type Connection,
  type Credentials,
  type ListedModel,
  type Runtime,
  type RuntimeOutput,
} from './types';

// Enforce a 12 KB Antigravity eager MCP declaration cap so upstream
// agy's ~16 KB shared tool budget never silently drops TideHand tools.
const ANTIGRAVITY_EAGER_TOOL_BUDGET_BYTES = 12_000;
const ANTIGRAVITY_DISABLED_TOOLS = ['schedule', 'run_workflow'] as const;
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

function extractToolName(params: Record<string, unknown>): string | undefined {
  const toolCall = record(params.toolCall);
  return str(toolCall.title) ?? str(toolCall.name) ?? str(params.toolName) ?? str(params.name);
}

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

function classifyAntigravityError(message: string, code?: number): string {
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
  if (
    /\bmodel\b.{0,60}\b(?:not found|not supported|does not exist|unavailable|retired)\b|\bunknown model\b/iu.test(
      message,
    )
  ) {
    return 'MODEL_NOT_FOUND';
  }
  if (isRefusedSessionMessage(message)) {
    return 'MODEL_SESSION_REFUSED';
  }
  return 'MODEL_PROVIDER_FAILED';
}

function isSessionMissingError(error: unknown, sessionId: string): boolean {
  if (!(error instanceof ProtocolError)) return false;
  if (error.protocolCode === -32602 || error.protocolCode === -32002) return true;
  const text = error.protocolMessage ?? error.message;
  if (error.protocolCode === -32603 && (text.includes(sessionId) || /session not found/iu.test(text))) {
    return true;
  }
  return false;
}

function parseSessionModels(session: Data): { models: ListedModel[]; effortConfigId?: string } {
  const options = Array.isArray(session.configOptions) ? session.configOptions.map(record) : [];
  const effortOpt = options.find(
    (item) =>
      item.id === 'reasoning_effort' ||
      item.id === 'thinking_level' ||
      item.id === 'effort' ||
      item.category === 'thought_level',
  );
  const sharedEfforts = Array.isArray(effortOpt?.options)
    ? effortOpt.options
        .map((entry) => str(record(entry).value) ?? str(record(entry).id))
        .filter((v): v is string => !!v)
    : [];
  const effortConfigId = str(effortOpt?.id);

  const byId = new Map<string, ListedModel>();
  const modelOpt = options.find((item) => item.id === 'model' || item.category === 'model');
  const rawConfigModels = Array.isArray(modelOpt?.options) ? modelOpt.options.map(record) : [];
  for (const item of rawConfigModels) {
    const id = str(item.value) ?? str(item.id);
    if (!id) continue;
    const itemEfforts = Array.isArray(item.efforts)
      ? item.efforts.filter((value): value is string => typeof value === 'string' && value.length > 0)
      : sharedEfforts;
    byId.set(id, {
      modelId: id,
      name: str(item.name) ?? id,
      modelKey: `antigravity/${id}`,
      efforts: itemEfforts,
      tools: true,
    });
  }

  const rawAvailable = Array.isArray(record(session.models).availableModels)
    ? (record(session.models).availableModels as unknown[]).map(record)
    : [];
  for (const item of rawAvailable) {
    const id = str(item.modelId) ?? str(item.id);
    if (!id || byId.has(id)) continue;
    const itemEfforts = Array.isArray(item.efforts)
      ? item.efforts.filter((value): value is string => typeof value === 'string' && value.length > 0)
      : sharedEfforts;
    byId.set(id, {
      modelId: id,
      name: str(item.name) ?? id,
      modelKey: `antigravity/${id}`,
      efforts: itemEfforts,
      tools: true,
    });
  }

  return { models: [...byId.values()], effortConfigId };
}

function buildAcpArgs(geminiDir: string, appDataDir: string): string[] {
  return ['acp', `--gemini-dir=${geminiDir}`, `--app-data-dir=${appDataDir}`];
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
    const state = await profiles.prepare(connection);
    const proxyEnv = await buildModelProxyEnv({ targetUrl: 'https://accounts.google.com/o/oauth2/v2/auth' });
    const isApiKey = connection.authMode === 'api-key' || (!connection.authMode && !!credentials.apiKey);
    const isIsolatedSubscription = connection.authMode === 'subscription';
    const isLocalSystem = connection.authMode === 'local' && !localHome;
    const env = processEnv(isLocalSystem ? homedir() : dir, binary, {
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
            elicitation: { form: true },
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
        const { models } = parseSessionModels(session);
        const token = await profiles.readTokenFromDir(state.geminiDir, state.appDataDir);
        const meta = record(session._meta);
        const plan = str(meta.planName) ?? str(record(meta.account).plan);
        const email = token?.email ?? state.email ?? str(record(meta.account).email);
        const seed = email ?? `${connection.authMode ?? 'subscription'}:${state.geminiDir}:${plan ?? 'antigravity'}`;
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
    forgetProfile: profiles.forget,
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
        const escapedPage = pageFile.replaceAll("'", `'\\''`);
        const openerScript = `#!/bin/sh\nprintf '%s\\n' "$1" >> '${escapedPage}'\n`;
        await writeFile(join(tmpOpener, 'open'), openerScript, { mode: 0o700 });
        await writeFile(join(tmpOpener, 'xdg-open'), openerScript, { mode: 0o700 });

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
          const started = await startClient(connection, dir, {}, controller.signal, { PATH: basePath });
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
          const { models } = parseSessionModels(session);
          return models.length > 0 ? models : DEFAULT_ANTIGRAVITY_MODELS;
        } catch (error) {
          if (error instanceof ProtocolError) {
            throw new HostError(classifyAntigravityError(error.message, error.protocolCode));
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

      return workspace(async (dir) => {
        let activeComplete: ReturnType<typeof completion<RuntimeOutput>> | undefined;
        const bridgedInput: typeof input = {
          ...input,
          async callTool(callId, name, args) {
            const releaseIdle = activeComplete?.hold();
            try {
              return await input.callTool(callId, name, args);
            } finally {
              releaseIdle?.();
            }
          },
        };
        const bridge = input.tools.length
          ? await createControlledToolBridge(dir, bridgedInput, { maxEagerBytes: ANTIGRAVITY_EAGER_TOOL_BUDGET_BYTES })
          : undefined;
        let rpc: ProtocolClient | undefined;
        try {
          const { client, hello, state, cwd } = await startClient(
            input.connection,
            dir,
            input.credentials,
            input.signal,
          );
          rpc = client;

          const node = bridge ? await executablePath(undefined, 'node') : undefined;
          const mcpServers =
            bridge && node
              ? [
                  {
                    name: 'tidehand',
                    command: node,
                    args: [bridge.scriptPath],
                    env: [],
                  },
                ]
              : [];

          let sessionId: string | undefined;
          let sessionResult: Data | undefined;
          let prompting = false;

          if (input.sessionMode === 'resume_owned' && input.handle) {
            try {
              sessionResult = await client.call('session/resume', { sessionId: input.handle, cwd, mcpServers }, 20_000);
              sessionId = input.handle;
            } catch (resumeError) {
              if (!isSessionMissingError(resumeError, input.handle)) {
                try {
                  sessionResult = await client.call(
                    'session/load',
                    { sessionId: input.handle, cwd, mcpServers },
                    20_000,
                  );
                  sessionId = input.handle;
                } catch {
                  sessionId = undefined;
                }
              }
            }
          }

          if (!sessionId) {
            const disabledTools =
              input.allowWebSearch === false
                ? [...ANTIGRAVITY_DISABLED_TOOLS, 'search_web']
                : [...ANTIGRAVITY_DISABLED_TOOLS];
            sessionResult = await client.call(
              'session/new',
              {
                cwd,
                mcpServers,
                _meta: { antigravity: { disabledTools } },
              },
              25_000,
            );
            sessionId = str(sessionResult.sessionId);
          }
          if (!sessionId) throw new HostError('MODEL_PROTOCOL_ERROR');

          const { effortConfigId } = parseSessionModels(sessionResult ?? {});

          // Apply requested model via ACP config option (with session/set_model fallback).
          try {
            const configured = await client.call(
              'session/set_config_option',
              {
                sessionId,
                configId: 'model',
                value: input.modelId,
              },
              15_000,
            );
            const options = Array.isArray(configured.configOptions) ? configured.configOptions.map(record) : [];
            const effective = options.find((item) => item.id === 'model');
            if (effective && effective.currentValue && effective.currentValue !== input.modelId) {
              throw new HostError('MODEL_NOT_FOUND');
            }
          } catch (error) {
            if (error instanceof ProtocolError && error.protocolCode === -32601) {
              await client.call('session/set_model', { sessionId, modelId: input.modelId }, 15_000).catch(() => {});
            } else if (error instanceof ProtocolError) {
              throw new HostError(classifyAntigravityError(error.protocolMessage ?? error.message, error.protocolCode));
            } else {
              throw error;
            }
          }

          if (input.effort && effortConfigId) {
            await client
              .call(
                'session/set_config_option',
                {
                  sessionId,
                  configId: effortConfigId,
                  value: input.effort,
                },
                10_000,
              )
              .catch(() => {});
          }

          const agentMeta = record(record(hello.agentCapabilities)._meta);
          const supportsExplicitSteering = agentMeta.steering === true || agentMeta.sameTurnSteer === true;
          const supportsPromptSteer = agentMeta.steerByPrompt === true;

          let text = '';
          let usage: Data | undefined;
          const complete = completion<RuntimeOutput>(input.signal, () => {
            client.tell('session/cancel', { sessionId });
          });
          activeComplete = complete;
          client.disconnect = complete.reject;
          client.notify = (frame) => {
            if (!prompting) return;
            const params = record(frame.params);
            if (frame.method !== 'session/update' || params.sessionId !== sessionId) return;
            complete.touch();
            const update = record(params.update);
            if (update.sessionUpdate === 'agent_message_chunk') {
              const delta = str(record(update.content).text);
              if (delta) {
                input.accepted({ sessionId });
                text += delta;
                input.delta(delta);
              }
            } else if (update.sessionUpdate === 'agent_thought_chunk') {
              const thought = str(record(update.content).text);
              if (thought) {
                input.accepted({ sessionId });
                input.reasoningDelta?.(thought);
              }
            }
          };
          client.request = async (method, params) => {
            if (method === 'session/request_permission') {
              if (params.sessionId !== sessionId || input.signal.aborted || !bridge) {
                return { outcome: { outcome: 'cancelled' } };
              }
              const requestedTool = extractToolName(params);
              if (isControlledBridgeTool(requestedTool, bridge.exposedNames)) {
                const allowOption = Array.isArray(params.options)
                  ? params.options
                      .map(record)
                      .find((item) => item.kind === 'allow_once' || item.optionId === 'allow_once')
                  : undefined;
                return {
                  outcome: {
                    outcome: 'selected',
                    optionId: str(allowOption?.optionId) ?? 'allow_once',
                  },
                };
              }
              return { outcome: { outcome: 'cancelled' } };
            }
            if (method === 'elicitation/create' && params.sessionId === sessionId && !input.signal.aborted) {
              const releaseIdle = complete.hold();
              try {
                const answer = await input.ask({ message: params.message, schema: params.requestedSchema });
                return { action: 'accept', content: answer };
              } finally {
                releaseIdle();
              }
            }
            throw new HostError('MODEL_TOOL_DENIED');
          };

          const messages =
            input.sessionMode === 'resume_owned' && input.handle === sessionId
              ? input.messages.slice(-1)
              : input.messages;

          try {
            if (input.signal.aborted) throw new RunError('EXECUTION_CANCELLED', 'cancelled');
            input.sent();
            prompting = true;

            void client
              .call(
                'session/prompt',
                {
                  sessionId,
                  prompt: [{ type: 'text', text: wrapPromptEnvelope(messages) }],
                  ...(input.effort ? { _meta: { effort: input.effort } } : {}),
                },
                DEFAULT_MAX_RUN_TIMEOUT_MS,
              )
              .then(
                (answer) => {
                  const normalizedUsage = normalizeGenericUsage(answer.usage);
                  if (normalizedUsage) usage = normalizedUsage;
                  if (answer.stopReason === 'cancelled' && input.signal.aborted) {
                    complete.reject(new RunError('EXECUTION_CANCELLED', 'cancelled'));
                  } else if (answer.stopReason === 'end_turn') {
                    input.accepted({ sessionId });
                    const seed =
                      state.email ??
                      (isApiKey
                        ? `apikey:${input.connection.id}`
                        : `${input.connection.authMode ?? 'subscription'}:${state.geminiDir}`);
                    complete.resolve({
                      text,
                      usage,
                      handle: input.sessionMode === 'new_ephemeral' ? undefined : sessionId,
                      accountFingerprint: input.connection.accountFingerprint ?? profiles.fingerprintFromState(seed),
                    });
                  } else {
                    const errCode = answer.stopReason === 'refusal' ? 'MODEL_QUOTA_EXHAUSTED' : 'MODEL_PROVIDER_FAILED';
                    complete.reject(new RunError(errCode, 'failed'));
                  }
                },
                (error) => {
                  if (error instanceof ProtocolError) {
                    const code = classifyAntigravityError(error.protocolMessage ?? error.message, error.protocolCode);
                    if (code === 'MODEL_SESSION_REFUSED') {
                      complete.reject(new RunError(code, 'unexecuted', true));
                    } else {
                      const retryable = code === 'MODEL_RATE_LIMITED';
                      complete.reject(new RunError(code, 'failed', retryable));
                    }
                  } else {
                    complete.reject(error);
                  }
                },
              );

            if (supportsExplicitSteering || supportsPromptSteer) {
              input.onSteerReady?.(async (steered) => {
                if (input.signal.aborted || !sessionId) return false;
                const payload = [{ type: 'text', text: wrapPromptEnvelope([steered]) }];
                if (supportsExplicitSteering) {
                  await client.call('_session/steering', { sessionId, prompt: payload }, 15_000);
                  return true;
                }
                if (supportsPromptSteer) {
                  void client.call('session/prompt', { sessionId, prompt: payload }, 120_000).catch(() => {});
                  return true;
                }
                return false;
              });
            }

            return await complete.promise;
          } finally {
            input.onSteerReady?.(undefined);
            complete.clear();
          }
        } finally {
          rpc?.close();
          bridge?.close();
        }
      });
    },
    close() {
      quotaReader.close();
      for (const login of activeLogins.values()) login.close();
      activeLogins.clear();
    },
  };
}

export {
  ANTIGRAVITY_APP_DATA,
  ANTIGRAVITY_DISABLED_TOOLS,
  ANTIGRAVITY_EAGER_TOOL_BUDGET_BYTES,
  DEFAULT_ANTIGRAVITY_MODELS,
};
