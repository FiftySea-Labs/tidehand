import { HostError, type Data, type Domains, type Handlers, type Models } from '../../../shared/host';
import { oauthAllowedHosts } from '../../../shared/provider-oauth';
import type { CoreHostPlatformHooks } from '../host';

const MODEL_ONBOARDING_CONNECTION_ACTIONS = [
  'models.saveConnection',
  'models.connectFreeOpenCode',
  'models.connectLocalCodex',
  'models.connectLocalClaude',
  'models.connectLocalAntigravity',
  'models.commitOAuthConnection',
  'models.connectClaudeSetupToken',
] as const;

export interface HostModelAndAuthDeps {
  models: Pick<Models, 'handlers' | 'invalidateColdStartProbe'>;
  domains: Pick<Domains, 'handlers'>;
  platform: Pick<CoreHostPlatformHooks, 'openExternalUrl'>;
  recordModelConfigured: () => void;
  onModelPrefsChanged?: () => void;
  now?: () => number;
}

/**
 * Wraps model connection handlers with cold-start probe invalidation & onboarding telemetry,
 * and tracks short-lived external OAuth/login URLs validated by `links.open`.
 */
export function createHostModelAndAuthWrappers(deps: HostModelAndAuthDeps): Handlers {
  const nowFn = deps.now ?? Date.now;
  const pendingLoginUrls = new Map<string, { expiresAt: number; kind: 'model' | 'mcp' }>();

  function rememberExternalAuthUrl(url: unknown, kind: 'model' | 'mcp') {
    if (typeof url !== 'string') return;
    const now = nowFn();
    for (const [key, entry] of pendingLoginUrls) {
      if (entry.expiresAt <= now) pendingLoginUrls.delete(key);
    }
    pendingLoginUrls.set(url, { expiresAt: now + (kind === 'mcp' ? 600_000 : 300_000), kind });
  }

  const handlers: Handlers = {
    'models.disconnect': async (input: Data) => {
      const result = await deps.models.handlers['models.disconnect']!(input);
      deps.models.invalidateColdStartProbe?.();
      deps.onModelPrefsChanged?.();
      return result;
    },

    'models.toggleFavorite': async (input: Data) => {
      const result = await deps.models.handlers['models.toggleFavorite']!(input);
      deps.onModelPrefsChanged?.();
      return result;
    },

    'models.recordRecent': async (input: Data) => {
      const result = await deps.models.handlers['models.recordRecent']!(input);
      deps.onModelPrefsChanged?.();
      return result;
    },

    'models.login': async (input: Data) => {
      const result = (await deps.models.handlers['models.login']?.(input)) as Data | undefined;
      rememberExternalAuthUrl(result?.authUrl, 'model');
      return result;
    },

    'models.startChatGptSignIn': async (input: Data) => {
      const result = (await deps.models.handlers['models.startChatGptSignIn']?.(input)) as Data | undefined;
      rememberExternalAuthUrl(result?.authUrl, 'model');
      return result;
    },

    'models.chatGptSignInStatus': async (input: Data) => {
      const result = (await deps.models.handlers['models.chatGptSignInStatus']?.(input)) as Data | undefined;
      rememberExternalAuthUrl(result?.authUrl, 'model');
      return result;
    },

    'models.completeAntigravityLogin': async (input: Data) => {
      const result = (await deps.models.handlers['models.completeAntigravityLogin']?.(input)) as Data | undefined;
      rememberExternalAuthUrl(result?.authUrl, 'model');
      rememberExternalAuthUrl(result?.validationUrl, 'model');
      if (result?.connected === true) {
        deps.models.invalidateColdStartProbe?.();
        deps.recordModelConfigured();
        deps.onModelPrefsChanged?.();
      }
      return result;
    },

    'models.inspectAntigravity': async (input: Data) => {
      const result = (await deps.models.handlers['models.inspectAntigravity']?.(input)) as Data | undefined;
      rememberExternalAuthUrl(result?.authUrl, 'model');
      rememberExternalAuthUrl(result?.validationUrl, 'model');
      return result;
    },

    'models.startOAuth': async (input: Data) => {
      const result = (await deps.models.handlers['models.startOAuth']?.(input)) as Data | undefined;
      rememberExternalAuthUrl(result?.authUrl, 'model');
      rememberExternalAuthUrl(result?.verificationUrl, 'model');
      return result;
    },

    'models.oauthStatus': async (input: Data) => {
      const result = (await deps.models.handlers['models.oauthStatus']?.(input)) as Data | undefined;
      rememberExternalAuthUrl(result?.authUrl, 'model');
      rememberExternalAuthUrl(result?.verificationUrl, 'model');
      return result;
    },

    'tools.oauthStart': async (input: Data) => {
      const result = (await deps.domains.handlers['tools.oauthStart']?.(input)) as Data | undefined;
      rememberExternalAuthUrl(result?.authorizeUrl, 'mcp');
      return result;
    },

    'links.open': async (input: Data) => {
      const entry = typeof input.url === 'string' ? pendingLoginUrls.get(input.url) : undefined;
      if (!entry || entry.expiresAt <= nowFn()) {
        throw new HostError('LINK_NOT_ALLOWED');
      }
      let url: URL;
      try {
        url = new URL(input.url as string);
      } catch {
        throw new HostError('LINK_NOT_ALLOWED');
      }
      if (entry.kind === 'mcp') {
        const loopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost';
        if (url.username || url.password || (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback))) {
          throw new HostError('LINK_NOT_ALLOWED');
        }
      } else if (
        url.protocol !== 'https:' ||
        url.port ||
        url.username ||
        url.password ||
        !oauthAllowedHosts.has(url.hostname)
      ) {
        throw new HostError('LINK_NOT_ALLOWED');
      }
      if (!deps.platform.openExternalUrl) throw new HostError('ACTION_UNSUPPORTED');
      await deps.platform.openExternalUrl(url.href);
    },
  };

  for (const action of MODEL_ONBOARDING_CONNECTION_ACTIONS) {
    handlers[action] = async (input: Data) => {
      const saved = await deps.models.handlers[action]!(input);
      deps.models.invalidateColdStartProbe?.();
      deps.recordModelConfigured();
      deps.onModelPrefsChanged?.();
      return saved;
    };
  }

  return handlers;
}
