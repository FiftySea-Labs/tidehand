export const CHATGPT_SIWC_PRESET_ID = 'openai-chatgpt';
export const CHATGPT_SIWC_NAMESPACE = 'tidehand';
export const CHATGPT_SIWC_BASE_URL = 'https://api.openai.com/v1';
export const CHATGPT_SIWC_DEFAULT_ISSUER = 'https://auth.openai.com';
export const CHATGPT_SIWC_DYNAMIC_CLIENT_ID = 'dynamic_agent_client';
export const CHATGPT_SIWC_SCOPES = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
export const CHATGPT_SIWC_MAX_BODY_BYTES = 32 * 1024 * 1024;

export type ChatGptSignInState =
  | 'unsupported'
  | 'signed-out'
  | 'signing-in'
  | 'connected'
  | 'plan-usage-off'
  | 'needs-sign-in'
  | 'temporarily-unavailable';

export interface ChatGptSignInSnapshot {
  state: ChatGptSignInState;
  supported: boolean;
  connectionId?: string;
  accountEmail?: string;
  planUsageEnabled?: boolean;
  authUrl?: string;
  sessionId?: string;
  modelCount?: number;
  error?: string;
  remoteRevocationConfirmed?: boolean;
}

/**
 * Masks an email address for non-secret status display while keeping it recognizable
 * (e.g. `al***@example.com`).
 */
export function maskAccountEmail(email: string | undefined): string | undefined {
  if (!email) return undefined;
  const trimmed = email.trim();
  const at = trimmed.indexOf('@');
  if (at <= 0 || at === trimmed.length - 1) return trimmed.length > 4 ? `${trimmed.slice(0, 2)}***` : '***';
  const local = trimmed.slice(0, at);
  const domain = trimmed.slice(at + 1);
  const prefix = local.length <= 2 ? local.slice(0, 1) : local.slice(0, 2);
  return `${prefix}***@${domain}`;
}
