/**
 * Canonical sensitive path and credential file predicates shared across
 * workspace inspection, turn-change snapshots, skill packaging, and harness sandboxes.
 */

export const SENSITIVE_WORKSPACE_DIR_SEGMENTS: ReadonlySet<string> = new Set([
  '.git',
  '.ssh',
  '.aws',
  '.kube',
  '.docker',
  '.gnupg',
  '.claude',
  '.codex',
  '.cursor',
  '.gemini',
]);

export const SENSITIVE_CREDENTIAL_DIR_SEGMENTS: ReadonlySet<string> = new Set(['.ssh', '.gnupg', '.aws', '.kube']);

export const SENSITIVE_FILE_PATTERN =
  /(?:^|[\\/])(?:\.env(?:\.[^\\/]+)?|\.npmrc|\.pypirc|\.netrc|\.git-credentials|\.htpasswd|id_rsa(?:\.[^\\/]+)?|id_ed25519(?:\.[^\\/]+)?|id_ecdsa(?:\.[^\\/]+)?|id_dsa(?:\.[^\\/]+)?|credentials\.json|application_default_credentials\.json|service-account[^\\/]*\.json|kubeconfig|secrets\.ya?ml|.*\.(?:pem|key|p12|pfx|keystore|jks))$/i;

const SSH_PRIVATE_KEY_BASENAME_RE =
  /^(?:id_rsa|id_ed25519|id_ecdsa|id_dsa|id_ecdsa_sk|id_ed25519_sk|authorized_keys|environment|rc)(?:\..+)?$/i;
const SSH_PRIVATE_KEY_EXT_RE = /\.(?:pem|key|p12|pfx|keystore|jks)$/i;

const SENSITIVE_CREDENTIAL_PATTERNS: readonly RegExp[] = [
  /(^|[\\/])\.ssh([\\/]|$)/i,
  /(^|[\\/])\.aws([\\/]|$)/i,
  /(^|[\\/])\.gnupg([\\/]|$)/i,
  /(^|[\\/])\.kube([\\/]|$)/i,
  /(^|[\\/])\.netrc$/i,
  /(^|[\\/])\.env(\.[^\\/]+)?$/i,
  /(^|[\\/])id_(rsa|ed25519|ecdsa)(\.pub)?$/i,
  /(^|[\\/])Library[\\/]Keychains([\\/]|$)/i,
];

/**
 * Returns true if a workspace-relative path enters sensitive config/credential directories
 * or matches well-known secret filenames (`.env`, private keys, credentials, keystores).
 */
export function isSensitiveWorkspacePath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, '/');
  const segments = normalized.split('/').filter(Boolean);
  for (const segment of segments) {
    if (SENSITIVE_WORKSPACE_DIR_SEGMENTS.has(segment.toLowerCase())) return true;
  }
  return SENSITIVE_FILE_PATTERN.test(normalized);
}

/**
 * Returns true if a path targets OS/CLI credential stores or secret files
 * (used by ACP directory guards and sandbox checks).
 */
export function isSensitiveCredentialPath(filePath: string): boolean {
  return SENSITIVE_CREDENTIAL_PATTERNS.some((re) => re.test(filePath));
}

/**
 * Returns true strictly for non-secret OpenSSH metadata files inside a `.ssh`
 * directory (`config`, `config.d/*`, `known_hosts`, `known_hosts.old`, and
 * public keys `*.pub`). All private keys and unrelated files return false.
 */
export function isSafeSshConfigOrPublicKeyPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/');
  const segments = normalized.split('/').filter(Boolean);
  let sshIdx = -1;
  for (let i = segments.length - 1; i >= 0; i -= 1) {
    if (segments[i]!.toLowerCase() === '.ssh') {
      sshIdx = i;
      break;
    }
  }
  if (sshIdx < 0 || sshIdx >= segments.length - 1) return false;
  const ancestors = segments.slice(0, sshIdx);
  for (let i = 0; i < ancestors.length; i += 1) {
    const lowerAnc = ancestors[i]!.toLowerCase();
    if (SENSITIVE_CREDENTIAL_DIR_SEGMENTS.has(lowerAnc)) return false;
    if (lowerAnc === 'library' && ancestors[i + 1]?.toLowerCase() === 'keychains') return false;
  }
  const tail = segments.slice(sshIdx + 1);
  if (tail.some((seg) => seg === '.' || seg === '..' || seg.startsWith('.'))) return false;

  if (tail.length === 1) {
    const file = tail[0]!;
    const lower = file.toLowerCase();
    if (lower === 'config' || lower === 'known_hosts' || lower === 'known_hosts.old') return true;
    if (lower.endsWith('.pub') && !SSH_PRIVATE_KEY_EXT_RE.test(lower)) return true;
    return false;
  }

  if (tail[0]!.toLowerCase() === 'config.d') {
    const leaf = tail[tail.length - 1]!;
    const lowerLeaf = leaf.toLowerCase();
    if (SSH_PRIVATE_KEY_EXT_RE.test(lowerLeaf)) return false;
    if (SENSITIVE_FILE_PATTERN.test(lowerLeaf)) return false;
    if (!lowerLeaf.endsWith('.pub') && SSH_PRIVATE_KEY_BASENAME_RE.test(lowerLeaf)) return false;
    return true;
  }

  return false;
}
