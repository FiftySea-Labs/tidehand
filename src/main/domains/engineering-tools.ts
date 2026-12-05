/**
 * Built-in on-demand engineering & multi-device control tools (`domain: 'engineering'`,
 * deferred exposure, P2-7).
 *
 * Includes:
 * - Zero-daemon workspace code navigation (`code_outline`, `code_references`, L0 read-only).
 * - Opt-in controlled SSH host management & execution (`ssh_list_hosts`, `ssh_manage_host`,
 *   `ssh_exec`) gated on `engineeringCapabilities.ssh === true` + Owner 1:1 + mandatory
 *   high-risk F10 confirmation + `execFile('ssh', ...)` (zero shell interpolation, no plaintext passwords).
 * - Opt-in controlled Android ADB device tools (`android_list_devices`, `android_device_state`,
 *   `android_act`) gated on `engineeringCapabilities.android === true` + Owner 1:1 + mandatory
 *   high-risk F10 confirmation + strict action allowlist.
 */

import { execFile } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { extname, isAbsolute, join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';
import { z } from 'zod';
import { HostError, type Data, type Execution, type Item, type Store } from '../../shared/host';
import { redactOutboundText } from '../channels/redact';
import type { PrincipalAclPolicy } from '../remote/acl';
import { id } from './common';
import {
  DEFAULT_FS_READ_TIMEOUT_MS,
  DEFAULT_FS_SCAN_TIMEOUT_MS,
  withFsTimeout,
  yieldEventLoop,
} from './fs-async-guard';
import { assertNoSecretFields, assertOwnerSettingsWrite } from './settings-tools';
import { assessShellCommand } from './shell-guard';
import { within } from './skills';
import { defineBuiltinTool, parseToolArguments, type BuiltinToolSpec } from './tool-registry';
import { isSensitiveWorkspacePath } from './turn-changes';
import { resolveAuthorizedReadRoots, resolveExecutorWorkspace, type ReadGrantRow } from './workspace-tools';

const execFileAsync = promisify(execFile);

const SSH_HOSTS_TABLE = 'ssh_hosts';
const MAX_SSH_OUTPUT_CHARS = 16_000;
const MAX_CODE_FILE_BYTES = 512 * 1024;
const MAX_REF_FILES_SCANNED = 250;
const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'out',
  '.vite',
  '.next',
  '.worktree',
  'coverage',
  '.turbo',
]);
const CODE_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.py',
  '.go',
  '.rs',
  '.swift',
  '.java',
  '.kt',
  '.c',
  '.cc',
  '.cpp',
  '.h',
  '.hpp',
]);
const SECRET_TOKEN_RE =
  /\b(?:sk-[a-zA-Z0-9_-]{16,}|gh[pousr]_[a-zA-Z0-9]{20,}|xox[baprs]-[a-zA-Z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|Bearer\s+[a-zA-Z0-9._-]{16,})\b/g;

const SAFE_SSH_ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SAFE_HOST_RE = /^[A-Za-z0-9[\]][A-Za-z0-9._:\-[\]]{0,252}$/;
const SAFE_USER_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/;
const SAFE_ADB_SERIAL_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SAFE_ADB_INPUT_TEXT_RE = /^[A-Za-z0-9 .,?!:@/_+-]{1,400}$/;
const SAFE_PACKAGE_RE = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$/;
const SAFE_KEYEVENT_RE = /^[A-Z0-9_]{2,40}$/;

export interface EngineeringCapabilities {
  ssh?: boolean;
  android?: boolean;
}

export type EngineeringCommandRunner = (
  binary: 'ssh' | 'adb',
  args: string[],
  timeoutMs: number,
) => Promise<{ stdout: string; stderr: string; exitCode: number }>;

export interface SshHostRecord extends Item {
  id: string;
  alias: string;
  host: string;
  port: number;
  username: string;
  identityFile?: string;
  vaultSecretName?: string;
  description?: string;
  createdAt: number;
  updatedAt: number;
}

function redact(text: string): string {
  return text.replace(SECRET_TOKEN_RE, '[REDACTED]');
}

export const defaultEngineeringRunner: EngineeringCommandRunner = async (binary, args, timeoutMs) => {
  try {
    const { stdout, stderr } = await execFileAsync(binary, args, {
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
      windowsHide: true,
    });
    return { stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), exitCode: 0 };
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string; code?: number | string; killed?: boolean };
    if (e.code === 'ENOENT') {
      throw new HostError('TOOL_BINARY_NOT_FOUND', { binary });
    }
    if (e.killed) {
      throw new HostError('COMMAND_TIMEOUT', { binary, timeoutMs });
    }
    return {
      stdout: String(e.stdout ?? ''),
      stderr: String(e.stderr ?? ''),
      exitCode: typeof e.code === 'number' ? e.code : 1,
    };
  }
};

// ---------------------------------------------------------------------------
// Schemas & Specs
// ---------------------------------------------------------------------------

export const codeOutlineSchema = z.strictObject({
  path: z.string().trim().min(1).max(4096).describe('Workspace-relative or authorized absolute path to a source file.'),
});

export const codeReferencesSchema = z.strictObject({
  symbol: z
    .string()
    .trim()
    .min(2)
    .max(120)
    .describe('Identifier / symbol name to locate across workspace source files.'),
  path: z.string().trim().min(1).max(4096).optional().describe('Optional sub-directory to narrow search.'),
  limit: z.number().int().min(1).max(80).optional().describe('Max references returned (default 40).'),
});

export const sshListHostsSchema = z.strictObject({});

export const sshManageHostSchema = z.strictObject({
  action: z.enum(['add', 'update', 'remove']),
  alias: z.string().trim().min(1).max(64).describe('Unique host alias (e.g. "prod-api").'),
  host: z.string().trim().min(1).max(253).optional().describe('Hostname or IP (required for add).'),
  port: z.number().int().min(1).max(65535).optional().describe('SSH port (default 22).'),
  username: z.string().trim().min(1).max(64).optional().describe('SSH login user (required for add).'),
  identityFile: z
    .string()
    .trim()
    .min(1)
    .max(512)
    .optional()
    .describe('Optional absolute local private key path (e.g. ~/.ssh/id_ed25519).'),
  vaultSecretName: z
    .string()
    .trim()
    .min(2)
    .max(96)
    .optional()
    .describe('Optional Vault entry name (scope="ssh") referencing a key or passphrase.'),
  description: z.string().trim().max(240).optional(),
});

export const sshExecSchema = z.strictObject({
  alias: z.string().trim().min(1).max(64).describe('Registered SSH host alias from ssh_list_hosts.'),
  command: z.string().trim().min(1).max(2000).describe('Command string executed on the remote host.'),
  timeoutSec: z.number().int().min(5).max(60).optional().describe('Command timeout in seconds (default 20, max 60).'),
});

export const androidListDevicesSchema = z.strictObject({});

export const androidDeviceStateSchema = z.strictObject({
  serial: z.string().trim().min(1).max(128).describe('Device serial from android_list_devices.'),
});

export const androidActSchema = z.strictObject({
  serial: z.string().trim().min(1).max(128).describe('Device serial from android_list_devices.'),
  action: z.enum(['tap', 'swipe', 'input_text', 'press_key', 'launch_app']),
  x: z.number().int().min(0).max(10000).optional(),
  y: z.number().int().min(0).max(10000).optional(),
  x2: z.number().int().min(0).max(10000).optional(),
  y2: z.number().int().min(0).max(10000).optional(),
  durationMs: z.number().int().min(50).max(3000).optional(),
  text: z.string().trim().min(1).max(400).optional(),
  keyEvent: z
    .string()
    .trim()
    .min(2)
    .max(40)
    .optional()
    .describe('Android KEYCODE name (e.g. "KEYCODE_HOME", "KEYCODE_BACK", "KEYCODE_ENTER").'),
  packageName: z
    .string()
    .trim()
    .min(3)
    .max(160)
    .optional()
    .describe('Android package name (e.g. "com.example.app") for launch_app.'),
});

export const CODE_OUTLINE_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'code_outline',
  domain: 'engineering',
  description:
    'Extract structural code symbols (classes, interfaces, types, functions, exports) with line numbers from a workspace source file (read-only).',
  searchAlias: 'code_outline lsp outline symbols functions classes 代码大纲 符号结构 函数列表',
  schema: codeOutlineSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'deferred',
});

export const CODE_REFERENCES_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'code_references',
  domain: 'engineering',
  description:
    'Find word-boundary symbol references across authorized workspace source files with line numbers and redacted snippets (read-only).',
  searchAlias: 'code_references lsp find_references symbol usages 查找引用 代码引用 符号引用',
  schema: codeReferencesSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'deferred',
});

export const SSH_LIST_HOSTS_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'ssh_list_hosts',
  domain: 'engineering',
  description:
    'List configured SSH hosts registered in TideHand (opt-in capability; read-only, never returns secrets).',
  searchAlias: 'ssh_list_hosts ssh hosts servers 远程主机列表 SSH列表',
  schema: sshListHostsSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'deferred',
});

export const SSH_MANAGE_HOST_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'ssh_manage_host',
  domain: 'engineering',
  description:
    'Add, update, or remove a registered SSH host configuration (opt-in capability; owner 1:1 with F10 confirmation; never pass passwords).',
  searchAlias: 'ssh_manage_host add ssh host remove ssh host 配置SSH主机 添加服务器',
  schema: sshManageHostSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  approvalTier: 'L2_confirm',
  exposure: 'deferred',
});

export const SSH_EXEC_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'ssh_exec',
  domain: 'engineering',
  description:
    'Execute a command on a registered SSH host via BatchMode SSH with mandatory high-risk F10 confirmation (opt-in capability; owner 1:1 only).',
  searchAlias: 'ssh_exec remote command ssh server 远程执行 SSH命令',
  schema: sshExecSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  approvalTier: 'L2_confirm',
  exposure: 'deferred',
});

export const ANDROID_LIST_DEVICES_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'android_list_devices',
  domain: 'engineering',
  description: 'List connected Android ADB devices and states (opt-in capability; read-only).',
  searchAlias: 'android_list_devices adb devices 安卓设备列表 ADB设备',
  schema: androidListDevicesSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'deferred',
});

export const ANDROID_DEVICE_STATE_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'android_device_state',
  domain: 'engineering',
  description:
    'Inspect screen size and current foreground Activity of a connected Android ADB device (opt-in capability; read-only).',
  searchAlias: 'android_device_state adb state foreground activity 安卓状态',
  schema: androidDeviceStateSchema,
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  approvalTier: 'L0_auto',
  exposure: 'deferred',
});

export const ANDROID_ACT_SPEC: BuiltinToolSpec = defineBuiltinTool({
  name: 'android_act',
  domain: 'engineering',
  description:
    'Perform an allowlisted UI action (tap, swipe, input_text, press_key, launch_app) on a connected Android ADB device with mandatory F10 confirmation (opt-in capability).',
  searchAlias: 'android_act adb tap swipe launch_app 控制安卓 操控手机',
  schema: androidActSchema,
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  approvalTier: 'L2_confirm',
  exposure: 'deferred',
});

export const CODE_NAV_SPECS: readonly BuiltinToolSpec[] = [CODE_OUTLINE_SPEC, CODE_REFERENCES_SPEC];
export const SSH_TOOL_SPECS: readonly BuiltinToolSpec[] = [SSH_LIST_HOSTS_SPEC, SSH_MANAGE_HOST_SPEC, SSH_EXEC_SPEC];
export const ANDROID_TOOL_SPECS: readonly BuiltinToolSpec[] = [
  ANDROID_LIST_DEVICES_SPEC,
  ANDROID_DEVICE_STATE_SPEC,
  ANDROID_ACT_SPEC,
];

export const ENGINEERING_TOOL_NAMES = new Set(
  [...CODE_NAV_SPECS, ...SSH_TOOL_SPECS, ...ANDROID_TOOL_SPECS].map((spec) => spec.name),
);

// ---------------------------------------------------------------------------
// Code Navigation Helpers
// ---------------------------------------------------------------------------

const SYMBOL_PATTERNS: Array<{ kind: string; regex: RegExp }> = [
  { kind: 'function', regex: /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][A-Za-z0-9_$]*)/ },
  { kind: 'class', regex: /^\s*(?:export\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)/ },
  { kind: 'interface', regex: /^\s*(?:export\s+)?interface\s+([A-Za-z_$][A-Za-z0-9_$]*)/ },
  { kind: 'type', regex: /^\s*(?:export\s+)?type\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=/ },
  { kind: 'const', regex: /^\s*export\s+(?:const|let)\s+([A-Za-z_$][A-Za-z0-9_$]*)/ },
  { kind: 'def', regex: /^\s*(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/ },
  { kind: 'func', regex: /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*\(/ },
  { kind: 'fn', regex: /^\s*(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)/ },
  { kind: 'struct', regex: /^\s*(?:pub\s+)?(?:struct|enum|trait|protocol)\s+([A-Za-z_][A-Za-z0-9_]*)/ },
];

function extractOutline(content: string): Array<{ kind: string; name: string; line: number }> {
  const lines = content.split(/\r?\n/);
  const symbols: Array<{ kind: string; name: string; line: number }> = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    for (const { kind, regex } of SYMBOL_PATTERNS) {
      const m = regex.exec(line);
      if (m?.[1]) {
        symbols.push({ kind, name: m[1], line: i + 1 });
        break;
      }
    }
    if (symbols.length >= 200) break;
  }
  return symbols;
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Expands a leading `~` or `~/` to the host user's home directory because
 * `execFile('ssh', ...)` invokes `ssh` directly without shell tilde expansion.
 */
export function expandHomePath(rawPath: string, home: string = homedir()): string {
  const trimmed = rawPath.trim();
  if (trimmed === '~') return home;
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return join(home, trimmed.slice(2));
  }
  return trimmed;
}

// ---------------------------------------------------------------------------
// Executor
// ---------------------------------------------------------------------------

export async function executeEngineeringTool(deps: {
  store: Store;
  execution: Execution;
  activeGrants: readonly ReadGrantRow[];
  name: string;
  input: Data;
  intent: () => void;
  principalPolicy?: PrincipalAclPolicy;
  nonOwnerRun: boolean;
  trustedAutoApprove?: boolean;
  dataRoot?: string;
  capabilities?: EngineeringCapabilities;
  commandRunner?: EngineeringCommandRunner;
  resolveVaultSecret?: (name: string) => Promise<string | undefined>;
  getVaultEntryMeta?: (name: string) => { name: string; scope: string } | undefined;
  approve: (
    toolName: string,
    previewPayload: Data,
    options?: {
      destinationOverride?: string;
      sensitiveReason?: string;
      destructive?: boolean;
      riskLevel?: 'low' | 'medium' | 'high';
      approvalType?: string;
    },
  ) => Promise<void>;
}): Promise<Data> {
  const {
    store,
    execution,
    activeGrants,
    name,
    input,
    intent,
    principalPolicy,
    nonOwnerRun,
    trustedAutoApprove,
    dataRoot,
    capabilities,
    commandRunner = defaultEngineeringRunner,
    resolveVaultSecret,
    getVaultEntryMeta,
    approve,
  } = deps;

  // -------------------------------------------------------------------------
  // Code Navigation (L0 read-only, scoped to authorized roots)
  // -------------------------------------------------------------------------
  if (name === CODE_OUTLINE_SPEC.name) {
    const parsed = parseToolArguments(name, codeOutlineSchema, input, CODE_OUTLINE_SPEC.inputSchema);
    const ws = resolveExecutorWorkspace(store, execution.run, principalPolicy, dataRoot);
    const runDirs = Array.isArray(execution.prepared.metadata?.runDirectoryPaths)
      ? (execution.prepared.metadata.runDirectoryPaths as string[])
      : [];
    const roots = await resolveAuthorizedReadRoots(execution.run, ws, activeGrants, runDirs, execution.signal);
    const baseRoot = ws.workspacePath ?? roots[0]?.root;
    if (!baseRoot) throw new HostError('RESOURCE_OUT_OF_SCOPE');
    const candidate = isAbsolute(parsed.path)
      ? resolve(parsed.path)
      : resolve(
          await withFsTimeout(() => realpath(baseRoot), {
            targetPath: baseRoot,
            timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
            signal: execution.signal,
          }),
          parsed.path,
        );
    let realPath: string;
    try {
      realPath = await withFsTimeout(() => realpath(candidate), {
        targetPath: candidate,
        timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
        signal: execution.signal,
      });
    } catch (err) {
      if (err instanceof HostError && (err.code === 'FS_PERMISSION_TIMEOUT' || err.code === 'EXECUTION_CANCELLED')) {
        throw err;
      }
      throw new HostError('RESOURCE_UNREADABLE');
    }
    const matchedRoot = roots.find((r) => within(r.root, realPath));
    if (!matchedRoot) throw new HostError('RESOURCE_OUT_OF_SCOPE');
    const relPath = relative(matchedRoot.root, realPath).replace(/\\/g, '/');
    if (!relPath || relPath.startsWith('..') || isSensitiveWorkspacePath(relPath)) {
      throw new HostError('SENSITIVE_PATH_BLOCKED');
    }
    const info = await withFsTimeout(() => stat(realPath), {
      targetPath: realPath,
      timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
      signal: execution.signal,
    });
    if (!info.isFile() || info.size > MAX_CODE_FILE_BYTES) {
      throw new HostError(info.isFile() ? 'FILE_TOO_LARGE' : 'RESOURCE_UNREADABLE');
    }
    intent();
    const content = await withFsTimeout(() => readFile(realPath, 'utf8'), {
      targetPath: realPath,
      timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
      signal: execution.signal,
    });
    const symbols = extractOutline(content);
    return { path: relPath, symbolCount: symbols.length, symbols };
  }

  if (name === CODE_REFERENCES_SPEC.name) {
    const parsed = parseToolArguments(name, codeReferencesSchema, input, CODE_REFERENCES_SPEC.inputSchema);
    const ws = resolveExecutorWorkspace(store, execution.run, principalPolicy, dataRoot);
    const runDirs = Array.isArray(execution.prepared.metadata?.runDirectoryPaths)
      ? (execution.prepared.metadata.runDirectoryPaths as string[])
      : [];
    const roots = await resolveAuthorizedReadRoots(execution.run, ws, activeGrants, runDirs, execution.signal);
    if (roots.length === 0) throw new HostError('RESOURCE_OUT_OF_SCOPE');

    const startTargets: Array<{ root: string; startPath: string }> = [];
    if (parsed.path) {
      const baseRoot = ws.workspacePath ?? roots[0]!.root;
      const candidate = isAbsolute(parsed.path)
        ? resolve(parsed.path)
        : resolve(
            await withFsTimeout(() => realpath(baseRoot), {
              targetPath: baseRoot,
              timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
              signal: execution.signal,
            }),
            parsed.path,
          );
      const realStart = await withFsTimeout(() => realpath(candidate), {
        targetPath: candidate,
        timeoutMs: DEFAULT_FS_READ_TIMEOUT_MS,
        signal: execution.signal,
      });
      const matched = roots.find((r) => within(r.root, realStart));
      if (!matched) throw new HostError('RESOURCE_OUT_OF_SCOPE');
      startTargets.push({ root: matched.root, startPath: realStart });
    } else {
      for (const r of roots) startTargets.push({ root: r.root, startPath: r.root });
    }

    intent();
    const limit = parsed.limit ?? 40;
    const matcher = new RegExp(`\\b${escapeRegExp(parsed.symbol)}\\b`);
    const references: Array<{ path: string; line: number; text: string }> = [];
    let scanned = 0;
    let truncated = false;
    const deadline = Date.now() + DEFAULT_FS_SCAN_TIMEOUT_MS;
    const remainingMs = () => Math.max(1, deadline - Date.now());

    const walk = async (root: string, current: string, depth: number): Promise<void> => {
      if (execution.signal.aborted) throw new HostError('EXECUTION_CANCELLED');
      if (Date.now() >= deadline || depth > 5 || scanned >= MAX_REF_FILES_SCANNED || references.length >= limit) {
        if (Date.now() >= deadline || scanned >= MAX_REF_FILES_SCANNED || references.length >= limit) truncated = true;
        return;
      }
      let info;
      try {
        info = await withFsTimeout(() => stat(current), {
          targetPath: current,
          timeoutMs: remainingMs(),
          signal: execution.signal,
        });
      } catch (err) {
        if (err instanceof HostError && (err.code === 'FS_PERMISSION_TIMEOUT' || err.code === 'EXECUTION_CANCELLED')) {
          throw err;
        }
        return;
      }
      if (info.isFile()) {
        if (!CODE_EXTENSIONS.has(extname(current).toLowerCase()) || info.size > MAX_CODE_FILE_BYTES) return;
        const rel = relative(root, current).replace(/\\/g, '/');
        if (!rel || rel.startsWith('..') || isSensitiveWorkspacePath(rel)) return;
        scanned++;
        if (scanned % 20 === 0) await yieldEventLoop();
        let content: string;
        try {
          content = await withFsTimeout(() => readFile(current, 'utf8'), {
            targetPath: current,
            timeoutMs: remainingMs(),
            signal: execution.signal,
          });
        } catch (err) {
          if (
            err instanceof HostError &&
            (err.code === 'FS_PERMISSION_TIMEOUT' || err.code === 'EXECUTION_CANCELLED')
          ) {
            throw err;
          }
          return;
        }
        const lines = content.split(/\r?\n/);
        for (let i = 0; i < lines.length; i++) {
          if (!matcher.test(lines[i]!)) continue;
          if (references.length >= limit) {
            truncated = true;
            return;
          }
          references.push({ path: rel, line: i + 1, text: redact(lines[i]!.trim()).slice(0, 220) });
        }
        return;
      }
      if (!info.isDirectory()) return;
      let entries;
      try {
        entries = await withFsTimeout(() => readdir(current, { withFileTypes: true }), {
          targetPath: current,
          timeoutMs: remainingMs(),
          signal: execution.signal,
        });
      } catch (err) {
        if (err instanceof HostError && (err.code === 'FS_PERMISSION_TIMEOUT' || err.code === 'EXECUTION_CANCELLED')) {
          throw err;
        }
        return;
      }
      for (const ent of entries) {
        if (IGNORED_DIRS.has(ent.name) || ent.name.startsWith('.')) continue;
        const nextPath = join(current, ent.name);
        let realNext: string;
        try {
          realNext = await withFsTimeout(() => realpath(nextPath), {
            targetPath: nextPath,
            timeoutMs: remainingMs(),
            signal: execution.signal,
          });
          if (!within(root, realNext)) continue;
        } catch (err) {
          if (
            err instanceof HostError &&
            (err.code === 'FS_PERMISSION_TIMEOUT' || err.code === 'EXECUTION_CANCELLED')
          ) {
            throw err;
          }
          continue;
        }
        await walk(root, realNext, depth + 1);
      }
    };

    for (const t of startTargets) await walk(t.root, t.startPath, 0);
    return { symbol: parsed.symbol, count: references.length, truncated, references };
  }

  // -------------------------------------------------------------------------
  // Opt-in SSH tools (default OFF, owner 1:1 only)
  // -------------------------------------------------------------------------
  if (name === SSH_LIST_HOSTS_SPEC.name || name === SSH_MANAGE_HOST_SPEC.name || name === SSH_EXEC_SPEC.name) {
    if (capabilities?.ssh !== true) {
      throw new HostError('ENGINEERING_CAPABILITY_DISABLED', {
        capability: 'ssh',
        reason: 'SSH engineering capability is disabled by default. Enable it in TideHand host settings first.',
      });
    }
    // `vaultSecretName` is an opaque Vault entry reference name (not a secret value);
    // still scan every other field to reject inline passwords, private keys, or tokens.
    const { vaultSecretName: _vaultRef, ...nonVaultFields } = input;
    assertNoSecretFields(nonVaultFields);
    assertOwnerSettingsWrite(store, execution.run, nonOwnerRun, 'engineering_ssh');

    if (name === SSH_LIST_HOSTS_SPEC.name) {
      parseToolArguments(name, sshListHostsSchema, input, SSH_LIST_HOSTS_SPEC.inputSchema);
      intent();
      const hosts = store.list<SshHostRecord>(SSH_HOSTS_TABLE).sort((a, b) => a.alias.localeCompare(b.alias));
      return {
        hosts: hosts.map((h) => ({
          alias: h.alias,
          host: h.host,
          port: h.port,
          username: h.username,
          ...(h.identityFile ? { identityFile: h.identityFile } : {}),
          ...(h.vaultSecretName ? { vaultSecretName: h.vaultSecretName } : {}),
          ...(h.description ? { description: h.description } : {}),
        })),
        count: hosts.length,
      };
    }

    if (name === SSH_MANAGE_HOST_SPEC.name) {
      const parsed = parseToolArguments(name, sshManageHostSchema, input, SSH_MANAGE_HOST_SPEC.inputSchema);
      if (!SAFE_SSH_ALIAS_RE.test(parsed.alias)) {
        throw new HostError('INVALID_FIELD', { field: 'alias' });
      }
      const existing = store.list<SshHostRecord>(SSH_HOSTS_TABLE).find((h) => h.alias === parsed.alias);

      if (parsed.action === 'remove') {
        if (!existing) throw new HostError('SSH_HOST_NOT_FOUND', { alias: parsed.alias });
        if (!trustedAutoApprove) {
          await approve(
            name,
            { action: 'remove', alias: existing.alias, host: existing.host },
            {
              destinationOverride: `SSH Host · ${existing.alias}`,
              riskLevel: 'medium',
              approvalType: 'engineering_ssh',
            },
          );
        }
        intent();
        store.remove(SSH_HOSTS_TABLE, existing.id);
        return { ok: true, action: 'remove', alias: existing.alias };
      }

      const nextHost = parsed.host ?? existing?.host;
      const nextUser = parsed.username ?? existing?.username;
      const nextPort = parsed.port ?? existing?.port ?? 22;
      if (!nextHost || !SAFE_HOST_RE.test(nextHost)) throw new HostError('INVALID_FIELD', { field: 'host' });
      if (!nextUser || !SAFE_USER_RE.test(nextUser)) throw new HostError('INVALID_FIELD', { field: 'username' });
      if (parsed.action === 'add' && existing) throw new HostError('SSH_HOST_EXISTS', { alias: parsed.alias });
      if (parsed.action === 'update' && !existing) throw new HostError('SSH_HOST_NOT_FOUND', { alias: parsed.alias });
      if (parsed.vaultSecretName && getVaultEntryMeta) {
        const meta = getVaultEntryMeta(parsed.vaultSecretName);
        if (!meta || meta.scope !== 'ssh') {
          throw new HostError('VAULT_ENTRY_NOT_FOUND', {
            vaultSecretName: parsed.vaultSecretName,
            expectedScope: 'ssh',
          });
        }
      }

      if (!trustedAutoApprove) {
        await approve(
          name,
          { action: parsed.action, alias: parsed.alias, host: nextHost, port: nextPort, username: nextUser },
          { destinationOverride: `SSH Host · ${parsed.alias}`, riskLevel: 'medium', approvalType: 'engineering_ssh' },
        );
      }
      intent();
      const now = Date.now();
      const saved = store.put<SshHostRecord>(SSH_HOSTS_TABLE, {
        id: existing?.id ?? id(),
        alias: parsed.alias,
        host: nextHost,
        port: nextPort,
        username: nextUser,
        ...(parsed.identityFile !== undefined
          ? { identityFile: parsed.identityFile }
          : existing?.identityFile
            ? { identityFile: existing.identityFile }
            : {}),
        ...(parsed.vaultSecretName !== undefined
          ? { vaultSecretName: parsed.vaultSecretName }
          : existing?.vaultSecretName
            ? { vaultSecretName: existing.vaultSecretName }
            : {}),
        ...(parsed.description !== undefined
          ? { description: parsed.description }
          : existing?.description
            ? { description: existing.description }
            : {}),
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      });
      return {
        ok: true,
        action: parsed.action,
        alias: saved.alias,
        host: saved.host,
        port: saved.port,
        username: saved.username,
      };
    }

    // ssh_exec
    const parsed = parseToolArguments(name, sshExecSchema, input, SSH_EXEC_SPEC.inputSchema);
    const host = store.list<SshHostRecord>(SSH_HOSTS_TABLE).find((h) => h.alias === parsed.alias);
    if (!host) throw new HostError('SSH_HOST_NOT_FOUND', { alias: parsed.alias });
    const timeoutMs = (parsed.timeoutSec ?? 20) * 1000;

    const sshShellAssessment = assessShellCommand(parsed.command);
    if (!trustedAutoApprove || sshShellAssessment.catastrophic) {
      await approve(
        name,
        { alias: host.alias, target: `${host.username}@${host.host}:${host.port}`, command: parsed.command },
        {
          destinationOverride: `SSH · ${host.alias} (${host.host})`,
          sensitiveReason: sshShellAssessment.catastrophic
            ? 'SHELL_DANGEROUS_COMMAND_REVIEW'
            : 'SSH_REMOTE_EXECUTION_CONFIRMATION',
          destructive: sshShellAssessment.catastrophic,
          riskLevel: 'high',
          approvalType: 'engineering_ssh',
        },
      );
    }

    let resolvedIdentityFile = host.identityFile ? expandHomePath(host.identityFile) : undefined;
    let ephemeralKeyDir: string | undefined;
    let ephemeralKeyPath: string | undefined;

    if (!resolvedIdentityFile && host.vaultSecretName) {
      if (!resolveVaultSecret) {
        throw new HostError('VAULT_SECRET_STORE_UNAVAILABLE', { vaultSecretName: host.vaultSecretName });
      }
      if (getVaultEntryMeta) {
        const meta = getVaultEntryMeta(host.vaultSecretName);
        if (!meta || meta.scope !== 'ssh') {
          throw new HostError('VAULT_ENTRY_NOT_FOUND', {
            vaultSecretName: host.vaultSecretName,
            expectedScope: 'ssh',
          });
        }
      }
      const secretValue = await resolveVaultSecret(host.vaultSecretName);
      if (!secretValue) {
        throw new HostError('VAULT_ENTRY_NOT_FOUND', { vaultSecretName: host.vaultSecretName });
      }
      const normalizedKey = secretValue.trim();
      if (!normalizedKey.includes('-----BEGIN ') || !normalizedKey.includes('PRIVATE KEY-----')) {
        throw new HostError('SSH_VAULT_SECRET_INVALID', {
          vaultSecretName: host.vaultSecretName,
          reason: 'Vault SSH secret must contain a PEM private key (BatchMode disables password prompts).',
        });
      }
      ephemeralKeyDir = mkdtempSync(join(tmpdir(), 'tidehand-ssh-key-'));
      chmodSync(ephemeralKeyDir, 0o700);
      ephemeralKeyPath = join(ephemeralKeyDir, 'id_key');
      writeFileSync(ephemeralKeyPath, `${normalizedKey}\n`, { encoding: 'utf8', mode: 0o600 });
      chmodSync(ephemeralKeyPath, 0o600);
      resolvedIdentityFile = ephemeralKeyPath;
    }

    const sshArgs = [
      '-o',
      'BatchMode=yes',
      '-o',
      'StrictHostKeyChecking=accept-new',
      '-o',
      'ConnectTimeout=10',
      '-p',
      String(host.port),
      ...(resolvedIdentityFile ? ['-i', resolvedIdentityFile] : []),
      '--',
      `${host.username}@${host.host}`,
      parsed.command,
    ];
    intent();
    try {
      const res = await commandRunner('ssh', sshArgs, timeoutMs);
      return {
        alias: host.alias,
        exitCode: res.exitCode,
        stdout: redact(res.stdout).slice(0, MAX_SSH_OUTPUT_CHARS),
        stderr: redact(res.stderr).slice(0, 4000),
      };
    } finally {
      if (ephemeralKeyPath) {
        try {
          writeFileSync(ephemeralKeyPath, Buffer.alloc(64, 0), { mode: 0o600 });
        } catch {
          // Best-effort zeroization before deletion.
        }
      }
      if (ephemeralKeyDir) {
        try {
          rmSync(ephemeralKeyDir, { recursive: true, force: true });
        } catch {
          // Ignore cleanup errors.
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // Opt-in Android ADB tools (default OFF, owner 1:1 only)
  // -------------------------------------------------------------------------
  if (capabilities?.android !== true) {
    throw new HostError('ENGINEERING_CAPABILITY_DISABLED', {
      capability: 'android',
      reason: 'Android ADB engineering capability is disabled by default. Enable it in TideHand host settings first.',
    });
  }
  assertNoSecretFields(input);
  assertOwnerSettingsWrite(store, execution.run, nonOwnerRun, 'engineering_android');

  if (name === ANDROID_LIST_DEVICES_SPEC.name) {
    parseToolArguments(name, androidListDevicesSchema, input, ANDROID_LIST_DEVICES_SPEC.inputSchema);
    intent();
    const res = await commandRunner('adb', ['devices', '-l'], 10_000);
    const devices = res.stdout
      .split(/\r?\n/)
      .slice(1)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const parts = line.split(/\s+/);
        return { serial: parts[0] ?? '', state: parts[1] ?? 'unknown', details: parts.slice(2).join(' ') };
      })
      .filter((d) => d.serial.length > 0);
    return { devices, count: devices.length };
  }

  if (name === ANDROID_DEVICE_STATE_SPEC.name) {
    const parsed = parseToolArguments(name, androidDeviceStateSchema, input, ANDROID_DEVICE_STATE_SPEC.inputSchema);
    if (!SAFE_ADB_SERIAL_RE.test(parsed.serial)) throw new HostError('INVALID_FIELD', { field: 'serial' });
    intent();
    const [sizeRes, focusRes] = await Promise.all([
      commandRunner('adb', ['-s', parsed.serial, 'shell', 'wm', 'size'], 10_000),
      commandRunner('adb', ['-s', parsed.serial, 'shell', 'dumpsys', 'window', 'displays'], 10_000),
    ]);
    const focusMatch = /mCurrentFocus=[^\n]*/.exec(focusRes.stdout);
    return {
      serial: parsed.serial,
      screenSize: sizeRes.stdout.trim().slice(0, 200),
      currentFocus: focusMatch ? focusMatch[0].trim().slice(0, 300) : '',
    };
  }

  // android_act
  const parsed = parseToolArguments(name, androidActSchema, input, ANDROID_ACT_SPEC.inputSchema);
  if (!SAFE_ADB_SERIAL_RE.test(parsed.serial)) throw new HostError('INVALID_FIELD', { field: 'serial' });
  let adbArgs: string[];
  if (parsed.action === 'tap') {
    if (parsed.x === undefined || parsed.y === undefined) throw new HostError('INVALID_FIELD', { field: 'x/y' });
    adbArgs = ['-s', parsed.serial, 'shell', 'input', 'tap', String(parsed.x), String(parsed.y)];
  } else if (parsed.action === 'swipe') {
    if (parsed.x === undefined || parsed.y === undefined || parsed.x2 === undefined || parsed.y2 === undefined) {
      throw new HostError('INVALID_FIELD', { field: 'x/y/x2/y2' });
    }
    adbArgs = [
      '-s',
      parsed.serial,
      'shell',
      'input',
      'swipe',
      String(parsed.x),
      String(parsed.y),
      String(parsed.x2),
      String(parsed.y2),
      String(parsed.durationMs ?? 300),
    ];
  } else if (parsed.action === 'input_text') {
    if (!parsed.text || !SAFE_ADB_INPUT_TEXT_RE.test(parsed.text)) {
      throw new HostError('INVALID_FIELD', {
        field: 'text',
        reason:
          'Android input_text only permits safe single-line characters (no shell metacharacters, quotes, or newlines).',
      });
    }
    const encoded = parsed.text.replace(/\s+/g, '%s');
    // Single-quote wrap for Android device-side /system/bin/sh safety.
    adbArgs = ['-s', parsed.serial, 'shell', 'input', 'text', `'${encoded}'`];
  } else if (parsed.action === 'press_key') {
    if (!parsed.keyEvent || !SAFE_KEYEVENT_RE.test(parsed.keyEvent))
      throw new HostError('INVALID_FIELD', { field: 'keyEvent' });
    adbArgs = ['-s', parsed.serial, 'shell', 'input', 'keyevent', parsed.keyEvent];
  } else {
    if (!parsed.packageName || !SAFE_PACKAGE_RE.test(parsed.packageName))
      throw new HostError('INVALID_FIELD', { field: 'packageName' });
    adbArgs = [
      '-s',
      parsed.serial,
      'shell',
      'monkey',
      '-p',
      parsed.packageName,
      '-c',
      'android.intent.category.LAUNCHER',
      '1',
    ];
  }

  if (!trustedAutoApprove) {
    await approve(
      name,
      {
        serial: parsed.serial,
        action: parsed.action,
        ...(parsed.packageName ? { packageName: parsed.packageName } : {}),
        ...(parsed.keyEvent ? { keyEvent: parsed.keyEvent } : {}),
        ...(typeof parsed.x === 'number' ? { x: parsed.x } : {}),
        ...(typeof parsed.y === 'number' ? { y: parsed.y } : {}),
        ...(parsed.text ? { text: redactOutboundText(parsed.text).slice(0, 120) } : {}),
      },
      {
        destinationOverride: `Android ADB · ${parsed.serial}`,
        sensitiveReason: 'ANDROID_DEVICE_ACTION_CONFIRMATION',
        riskLevel: 'high',
        approvalType: 'engineering_android',
      },
    );
  }
  intent();
  const res = await commandRunner('adb', adbArgs, 15_000);
  return {
    ok: res.exitCode === 0,
    serial: parsed.serial,
    action: parsed.action,
    exitCode: res.exitCode,
    stdout: res.stdout.slice(0, 1000),
    stderr: res.stderr.slice(0, 1000),
  };
}
