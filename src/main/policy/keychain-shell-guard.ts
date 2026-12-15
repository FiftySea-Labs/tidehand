import { homedir } from 'node:os';
import { basename, isAbsolute, resolve } from 'node:path';
import { KEYCHAIN_SHELL_RE, resolveRealOrParent } from './sensitive-paths';
import {
  extractEmbeddedSubstitutions,
  isInputRedirOp,
  isOutputRedirOp,
  isSegmentSeparator,
  NESTED_SHELL_BINS,
  tokenizeShell,
  unwrapCommand,
} from './shell-guard/parser';

const MAX_KEYCHAIN_GUARD_DEPTH = 3;
const SECURITY_GLOBAL_VALUE_FLAGS = new Set(['-l', '-p']);

/**
 * macOS `security` subcommands that access, dump, export, unlock, enumerate,
 * or mutate Keychains, certificates, private keys, or trust settings.
 */
const SENSITIVE_SECURITY_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'find-generic-password',
  'find-internet-password',
  'find-certificate',
  'find-identity',
  'find-key',
  'dump-keychain',
  'export',
  'export-smartcard',
  'import',
  'unlock-keychain',
  'lock-keychain',
  'list-keychains',
  'default-keychain',
  'login-keychain',
  'show-keychain-info',
  'dump-trust-settings',
  'add-generic-password',
  'add-internet-password',
  'delete-generic-password',
  'delete-internet-password',
  'delete-keychain',
  'delete-certificate',
  'delete-identity',
  'create-keychain',
  'set-keychain-password',
  'set-keychain-settings',
  'set-generic-password-partition-list',
  'set-key-partition-list',
  'cms',
  'authorizationdb',
]);

function expandHomeToken(token: string, home: string): string {
  if (token === '~' || token === '$HOME' || token === '$' + '{HOME}') return home;
  if (token.startsWith('~/')) return resolve(home, token.slice(2));
  return token.replace(/\$\{HOME\}|\$HOME(?=$|[\\/])/g, home);
}

function hasKeychainsPathSegments(filePath: string): boolean {
  const segments = filePath.split(/[/\\]+/u).filter(Boolean);
  for (let i = 0; i < segments.length - 1; i += 1) {
    if (segments[i]!.toLowerCase() === 'library' && segments[i + 1]!.toLowerCase() === 'keychains') {
      return true;
    }
  }
  return false;
}

function pathCandidateReferencesKeychain(candidate: string, baseDir: string, home: string): boolean {
  const expanded = expandHomeToken(candidate, home);
  if (!expanded) return false;
  if (hasKeychainsPathSegments(expanded)) return true;
  const looksLikePath =
    expanded.includes('/') ||
    expanded.includes('\\') ||
    expanded.startsWith('.') ||
    isAbsolute(expanded) ||
    expanded.toLowerCase() === 'keychains';
  if (!looksLikePath) return false;
  const abs = isAbsolute(expanded) ? expanded : resolve(baseDir, expanded);
  if (hasKeychainsPathSegments(abs)) return true;
  try {
    const resolved = resolveRealOrParent(abs);
    if (hasKeychainsPathSegments(resolved)) return true;
  } catch {
    // Ignore resolution error; lexical check already ran.
  }
  return false;
}

function isSensitiveSecurityCliInvocation(bin: string, args: readonly string[]): boolean {
  if (basename(bin).toLowerCase() !== 'security') return false;
  let subcommand: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--') {
      subcommand = args[i + 1]?.toLowerCase();
      break;
    }
    if (arg.startsWith('-') && arg.length > 1) {
      // `security -i` (including bundled flags like `-qi` / `-vi`) reads commands from stdin.
      if (!arg.startsWith('--') && arg.slice(1).includes('i')) {
        return true;
      }
      if (SECURITY_GLOBAL_VALUE_FLAGS.has(arg)) {
        i += 1;
      }
      continue;
    }
    subcommand = arg.toLowerCase();
    break;
  }
  // Bare `security` with no subcommand enters interactive mode when stdin is piped.
  if (!subcommand) return true;
  return SENSITIVE_SECURITY_SUBCOMMANDS.has(subcommand);
}

/**
 * Lexical shell guard for macOS Keychains and `security` CLI access.
 *
 * Uses `tokenizeShell`, `unwrapCommand`, recursive substitution inspection, and
 * `cd` directory tracking so quoted paths (`~/Library/"Keychains"/...`),
 * `cd ~/Library && cat Keychains/...`, absolute binary paths (`/usr/bin/security`),
 * global flags (`security -q find-generic-password`), stdin mode (`security -i`),
 * and certificate/key/identity dump subcommands are all caught deterministically.
 */
export function shellReferencesKeychain(command: string, cwd: string, depth = 0): boolean {
  if (!command.trim()) return false;
  if (KEYCHAIN_SHELL_RE.test(command)) return true;

  const topSubs = extractEmbeddedSubstitutions(command);
  if (topSubs.unclosed) {
    return /\b(?:security|keychains?)\b/i.test(command);
  }
  for (const sub of topSubs.substitutions) {
    if (depth >= MAX_KEYCHAIN_GUARD_DEPTH) return true;
    if (shellReferencesKeychain(sub, cwd, depth + 1)) return true;
  }

  const home = homedir();
  const { tokens } = tokenizeShell(command);
  let trackedCwd = resolve(cwd);
  let segmentWords: string[] = [];
  let redirTargets: string[] = [];
  let pendingRedir = false;

  const flushSegment = (): boolean => {
    if (segmentWords.length === 0 && redirTargets.length === 0) return false;
    const baseDir = trackedCwd;
    const { bin, args } = unwrapCommand(segmentWords);

    if (bin === 'cd') {
      const targetArg = args.find((a) => !a.startsWith('-'));
      const nextDir = !targetArg ? home : resolve(baseDir, expandHomeToken(targetArg, home));
      trackedCwd = nextDir;
      if (pathCandidateReferencesKeychain(nextDir, baseDir, home)) return true;
    }

    if (isSensitiveSecurityCliInvocation(bin, args)) {
      return true;
    }

    // Recursively inspect nested shell scripts (`sh -c ...`, `bash -c ...`).
    if (NESTED_SHELL_BINS.has(basename(bin).toLowerCase())) {
      for (let i = 0; i < args.length; i += 1) {
        const a = args[i]!;
        if (a === '-c' || a === '-lc' || a === '-cl') {
          const script = args[i + 1];
          if (script && (depth >= MAX_KEYCHAIN_GUARD_DEPTH || shellReferencesKeychain(script, baseDir, depth + 1))) {
            return true;
          }
          break;
        }
      }
    }

    for (const word of [...segmentWords, ...redirTargets]) {
      if (!word) continue;
      if (KEYCHAIN_SHELL_RE.test(word)) return true;
      if (pathCandidateReferencesKeychain(word, baseDir, home)) return true;
      const eqIdx = word.indexOf('=');
      if (eqIdx > 0 && eqIdx < word.length - 1) {
        const rhs = word.slice(eqIdx + 1);
        if (pathCandidateReferencesKeychain(rhs, baseDir, home)) return true;
      }
    }

    segmentWords = [];
    redirTargets = [];
    pendingRedir = false;
    return false;
  };

  for (const tok of tokens) {
    if (tok.kind === 'op') {
      if (isSegmentSeparator(tok.value)) {
        if (flushSegment()) return true;
      } else if (isOutputRedirOp(tok.value) || isInputRedirOp(tok.value)) {
        pendingRedir = true;
      } else {
        pendingRedir = false;
      }
      continue;
    }
    if (pendingRedir) {
      redirTargets.push(tok.value);
      pendingRedir = false;
    } else {
      segmentWords.push(tok.value);
    }
  }
  if (flushSegment()) return true;

  return false;
}

/**
 * Tracks `cd` directory changes inside a shell payload so stateful background
 * terminal sessions (`terminal_write`) maintain an accurate working directory
 * across consecutive writes.
 */
export function trackShellCwdAfterPayload(payload: string, currentCwd: string): string {
  if (!payload.trim()) return currentCwd;
  const home = homedir();
  const { tokens } = tokenizeShell(payload);
  let trackedCwd = resolve(currentCwd);
  let segmentWords: string[] = [];

  const flush = () => {
    if (segmentWords.length === 0) return;
    const { bin, args } = unwrapCommand(segmentWords);
    if (bin === 'cd') {
      const targetArg = args.find((a) => !a.startsWith('-'));
      trackedCwd = !targetArg ? home : resolve(trackedCwd, expandHomeToken(targetArg, home));
    }
    segmentWords = [];
  };

  for (const tok of tokens) {
    if (tok.kind === 'op') {
      if (isSegmentSeparator(tok.value)) flush();
      continue;
    }
    segmentWords.push(tok.value);
  }
  flush();
  return trackedCwd;
}
