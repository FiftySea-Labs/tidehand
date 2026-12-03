/**
 * Desktop/Node wrapper over `@tidehand/telemetry/redact` that injects the local
 * OS `homedir()` as the default username-masking hint while sharing one unified
 * redaction engine across Desktop, Mobile, diagnostics, and telemetry.
 */

import { homedir } from 'node:os';
import {
  clearRegisteredSecretsForTest,
  maskEmail,
  maskPath,
  redactOutboundText as baseRedactOutboundText,
  redactText as baseRedactText,
  redactValue as baseRedactValue,
  registerPublicValues,
  registerSecretValue,
  registerSecretValues,
  removeSecretGroup,
  replaceSecretGroup,
  type RedactOptions,
} from '@tidehand/telemetry/redact';

export {
  clearRegisteredSecretsForTest,
  maskEmail,
  maskPath,
  registerPublicValues,
  registerSecretValue,
  registerSecretValues,
  removeSecretGroup,
  replaceSecretGroup,
  type RedactOptions,
};

function withDefaultHomeDir(options: RedactOptions = {}): RedactOptions {
  if (options.homeDir !== undefined) return options;
  return { ...options, homeDir: homedir() };
}

export function redactText(text: string, options: RedactOptions = {}): string {
  return baseRedactText(text, withDefaultHomeDir(options));
}

export function redactValue(
  value: unknown,
  options: RedactOptions = {},
  seen = new WeakSet<object>(),
  depth = 0,
): unknown {
  return baseRedactValue(value, withDefaultHomeDir(options), seen, depth);
}

export function redactOutboundText(text: string, extraSecrets: readonly string[] = []): string {
  return baseRedactOutboundText(text, extraSecrets, homedir());
}
