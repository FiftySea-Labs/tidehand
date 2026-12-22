import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { HostError, type Data, type Store } from '../../../shared/host';
import type { ScenarioPackCategory } from '../../../shared/scenario-packs';
import { STORE_TABLES } from '../../../shared/store-tables';
import type {
  ToolPackBinaryProbeStatus,
  ToolPackBinaryRequirement,
  ToolPackCatalogItem,
  ToolPackEnvField,
} from '../../../shared/tool-packs';
import type { McpServerRecord } from '../mcp';
import { resolveExecutableBinary } from '../mcp-runtime';
import {
  ACADEMIC_ARXIV_MCP_BODY,
  ACADEMIC_ARXIV_MCP_VERSION,
  ACADEMIC_ARXIV_TOOL_NAMES,
} from './academic-arxiv-script';
import { computeBundleSha256 } from './viewer-3d-mesh-bundle';

const SAFE_TOOL_PACK_ID_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/i;

export interface ToolPackSpec {
  readonly id: string;
  readonly version: string;
  readonly category: ScenarioPackCategory;
  readonly name: string;
  readonly description: string;
  readonly toolNames: readonly string[];
  readonly envFields: readonly ToolPackEnvField[];
  readonly binaries: readonly ToolPackBinaryRequirement[];
  readonly serverScript: string;
}

function assertSafeRuntimeDir(dataRoot: string, rawPackId: string): { packId: string; runtimeDir: string } {
  const packId = rawPackId.trim();
  if (!SAFE_TOOL_PACK_ID_RE.test(packId) || packId.includes('..') || packId.includes('/') || packId.includes('\\')) {
    throw new HostError('INVALID_FIELD', { field: 'packId', reason: `Unsafe tool pack ID "${rawPackId}".` });
  }
  const runtimesRoot = resolve(dataRoot, 'plugins', 'runtimes');
  const runtimeDir = resolve(runtimesRoot, packId);
  const rel = relative(runtimesRoot, runtimeDir);
  if (!rel || rel === '.' || rel.startsWith('..') || isAbsolute(rel) || rel.includes(sep)) {
    throw new HostError('SENSITIVE_PATH_BLOCKED', { field: 'packId', packId });
  }
  return { packId, runtimeDir };
}

function resolveNodeRuntimeCommand(): string {
  try {
    const resolved = resolveExecutableBinary('node');
    if (resolved?.command && existsSync(resolved.command)) return resolved.command;
  } catch {
    // Fall through to process.execPath check when running under Node CLI/tests.
  }
  if (!process.versions.electron && existsSync(process.execPath)) {
    return process.execPath;
  }
  throw new HostError('MCP_COMMAND_NOT_FOUND', {
    command: 'node',
    reason: 'Node.js runtime binary is required on PATH to run local MCP Tool Packs.',
  });
}

function buildStdioMcpRuntimeScript(bodyCode: string): string {
  return `#!/usr/bin/env node
import { createInterface } from 'node:readline';

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\\n');
}

${bodyCode}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }
  const id = req.id;
  if (req.method === 'notifications/initialized') return;
  try {
    if (req.method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2025-03-26',
          capabilities: { tools: {} },
          serverInfo: SERVER_INFO,
        },
      });
      return;
    }
    if (req.method === 'tools/list') {
      send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      return;
    }
    if (req.method === 'tools/call') {
      const params = req.params || {};
      const result = await handleToolCall(String(params.name || ''), params.arguments || {});
      send({ jsonrpc: '2.0', id, result });
      return;
    }
    if (id !== undefined) {
      send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
    }
  } catch (err) {
    if (id !== undefined) {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
        },
      });
    }
  }
});
`;
}

const PRINTER_3D_MCP_SCRIPT = buildStdioMcpRuntimeScript(`
const SERVER_INFO = { name: 'tidehand-3d-printer-bridge', version: '1.0.0' };
const CLOUD_META_HOSTS = new Set(['169.254.169.254', '169.254.0.23', '100.100.100.200', 'fd00:ec2::254', 'metadata.google.internal', 'metadata.goog']);
const TOOLS = [
  {
    name: 'printer_status',
    description: 'Read current 3D printer progress, temperatures, and job state from Moonraker or OctoPrint.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'printer_pause',
    description: 'Pause the currently running 3D print job (physical hardware mutation; requires confirmation).',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'printer_cancel',
    description: 'Cancel the currently running 3D print job immediately (destructive; requires confirmation).',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'printer_set_temperature',
    description: 'Set target nozzle (0..300 C) or heated bed (0..120 C) temperature on Moonraker or OctoPrint.',
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        heater: { type: 'string', enum: ['extruder', 'heater_bed'] },
        targetC: { type: 'number', minimum: 0, maximum: 300 },
      },
      required: ['heater', 'targetC'],
    },
  },
];

function resolvePrinterBase() {
  const raw = (process.env.PRINTER_BASE_URL || '').trim().replace(/\\/+$/, '');
  if (!raw) throw new Error('PRINTER_BASE_URL is not configured for this MCP server.');
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('PRINTER_BASE_URL is not a valid URL.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('PRINTER_BASE_URL must use http:// or https://.');
  }
  const host = parsed.hostname.toLowerCase().replace(/^\\[|\\]$/g, '');
  if (CLOUD_META_HOSTS.has(host)) {
    throw new Error('Cloud metadata hosts are forbidden for PRINTER_BASE_URL.');
  }
  return parsed.origin + parsed.pathname.replace(/\\/+$/, '');
}

function buildHeaders() {
  const headers = { Accept: 'application/json' };
  if (process.env.PRINTER_API_KEY) headers['X-Api-Key'] = process.env.PRINTER_API_KEY;
  return headers;
}

async function safePrinterFetch(url, init) {
  const res = await fetch(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(10000) });
  if (res.status >= 300 && res.status < 400) {
    throw new Error('Blocked unexpected HTTP redirect (' + res.status + ') from printer endpoint.');
  }
  return res;
}

async function handleToolCall(name, args) {
  const base = resolvePrinterBase();
  const flavor = (process.env.PRINTER_FLAVOR || 'moonraker').toLowerCase();
  const headers = buildHeaders();
  if (name === 'printer_status') {
    const endpoint =
      flavor === 'octoprint'
        ? base + '/api/job'
        : base + '/printer/objects/query?print_stats&heater_bed&extruder&display_status';
    const res = await safePrinterFetch(endpoint, { headers });
    const body = await res.text();
    return { content: [{ type: 'text', text: JSON.stringify({ status: res.status, flavor, body: body.slice(0, 8000) }) }] };
  }
  if (name === 'printer_pause' || name === 'printer_cancel') {
    const isPause = name === 'printer_pause';
    const endpoint =
      flavor === 'octoprint'
        ? base + '/api/job'
        : base + (isPause ? '/printer/print/pause' : '/printer/print/cancel');
    const init =
      flavor === 'octoprint'
        ? {
            method: 'POST',
            headers: { ...headers, 'Content-Type': 'application/json' },
            body: JSON.stringify(isPause ? { command: 'pause', action: 'pause' } : { command: 'cancel' }),
          }
        : { method: 'POST', headers };
    const res = await safePrinterFetch(endpoint, init);
    return { content: [{ type: 'text', text: JSON.stringify({ ok: res.ok, status: res.status }) }] };
  }
  if (name === 'printer_set_temperature') {
    if (args.heater !== 'extruder' && args.heater !== 'heater_bed') {
      throw new Error('heater must be "extruder" or "heater_bed".');
    }
    const heater = args.heater;
    const targetC = Number(args.targetC);
    const maxC = heater === 'heater_bed' ? 120 : 300;
    if (!Number.isFinite(targetC) || targetC < 0 || targetC > maxC) {
      throw new Error('Target temperature out of safe bounds (0..' + maxC + ' C).');
    }
    const rounded = Math.round(targetC);
    if (flavor === 'octoprint') {
      const endpoint = base + (heater === 'heater_bed' ? '/api/printer/bed' : '/api/printer/tool');
      const payload = heater === 'heater_bed' ? { command: 'target', target: rounded } : { command: 'target', targets: { tool0: rounded } };
      const res = await safePrinterFetch(endpoint, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      return { content: [{ type: 'text', text: JSON.stringify({ ok: res.ok, status: res.status, heater, targetC: rounded }) }] };
    }
    const gcode = (heater === 'heater_bed' ? 'M140 S' : 'M104 S') + rounded;
    const endpoint = base + '/printer/gcode/script?script=' + encodeURIComponent(gcode);
    const res = await safePrinterFetch(endpoint, { method: 'POST', headers });
    return { content: [{ type: 'text', text: JSON.stringify({ ok: res.ok, status: res.status, gcode }) }] };
  }
  throw new Error('Unknown tool: ' + name);
}
`);

const HARDWARE_BENCH_MCP_SCRIPT = buildStdioMcpRuntimeScript(`
import { execFile } from 'node:child_process';
import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const SERVER_INFO = { name: 'tidehand-hardware-bench-bridge', version: '1.0.0' };
const TOOLS = [
  {
    name: 'list_serial_ports',
    description: 'Enumerate connected USB serial devices (/dev/cu.*, /dev/ttyUSB*, /dev/ttyACM*) without full shell access.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'probe_hardware_toolchains',
    description: 'Detect locally installed CAD, EDA, and embedded CLI tools (kicad-cli, openscad, pio, esptool.py, python3).',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'openscad_render_preview',
    description: 'Render an OpenSCAD .scad model into a PNG image preview inside the allowed workspace directory.',
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        scadPath: { type: 'string' },
        outputPngPath: { type: 'string' },
        width: { type: 'number', minimum: 128, maximum: 2048 },
        height: { type: 'number', minimum: 128, maximum: 2048 },
      },
      required: ['scadPath', 'outputPngPath'],
    },
  },
];

function assertSafeScopedFile(rawPath, ext, mustExist) {
  const cleaned = String(rawPath || '').trim();
  if (!cleaned || cleaned.startsWith('-') || !cleaned.toLowerCase().endsWith(ext)) {
    throw new Error('Invalid file path; expected non-flag path ending in ' + ext);
  }
  const rootEnv = (process.env.BENCH_WORKSPACE_ROOT || '').trim();
  const abs = rootEnv && !isAbsolute(cleaned) ? resolve(rootEnv, cleaned) : resolve(cleaned);
  if (rootEnv) {
    const realRoot = realpathSync(rootEnv);
    const checkTarget = mustExist ? realpathSync(abs) : realpathSync(dirname(abs));
    const rel = relative(realRoot, checkTarget);
    if (rel.startsWith('..') || isAbsolute(rel)) {
      throw new Error('Path escapes configured BENCH_WORKSPACE_ROOT.');
    }
  } else if (mustExist && !existsSync(abs)) {
    throw new Error('Input file does not exist: ' + cleaned);
  }
  return abs;
}

async function handleToolCall(name, args) {
  if (name === 'list_serial_ports') {
    let entries = [];
    try {
      entries = readdirSync('/dev')
        .filter((f) => /^(?:cu\\.usb|cu\\.SLAB|cu\\.wch|ttyUSB|ttyACM)/i.test(f))
        .map((f) => '/dev/' + f)
        .sort();
    } catch {
      entries = [];
    }
    return { content: [{ type: 'text', text: JSON.stringify({ ports: entries, count: entries.length }) }] };
  }
  if (name === 'probe_hardware_toolchains') {
    const bins = ['kicad-cli', 'openscad', 'pio', 'esptool.py', 'python3'];
    const lookupCmd = process.platform === 'win32' ? 'where' : 'which';
    const found = {};
    for (const bin of bins) {
      try {
        const { stdout } = await execFileAsync(lookupCmd, [bin], { timeout: 3000 });
        found[bin] = stdout.trim().split(/\\r?\\n/)[0] || null;
      } catch {
        found[bin] = null;
      }
    }
    return { content: [{ type: 'text', text: JSON.stringify({ toolchains: found }) }] };
  }
  if (name === 'openscad_render_preview') {
    const scadAbs = assertSafeScopedFile(args.scadPath, '.scad', true);
    const pngAbs = assertSafeScopedFile(args.outputPngPath, '.png', false);
    const rawW = args.width === undefined ? 800 : Number(args.width);
    const rawH = args.height === undefined ? 600 : Number(args.height);
    if (!Number.isFinite(rawW) || !Number.isFinite(rawH)) {
      throw new Error('width and height must be finite numbers.');
    }
    const w = Math.max(128, Math.min(2048, Math.round(rawW)));
    const h = Math.max(128, Math.min(2048, Math.round(rawH)));
    await execFileAsync('openscad', ['-o', pngAbs, '--imgsize=' + w + ',' + h, '--', scadAbs], { timeout: 60000 });
    return { content: [{ type: 'text', text: JSON.stringify({ ok: true, outputPngPath: pngAbs }) }] };
  }
  throw new Error('Unknown tool: ' + name);
}
`);

const ACADEMIC_ARXIV_MCP_SCRIPT = buildStdioMcpRuntimeScript(ACADEMIC_ARXIV_MCP_BODY);

export const BUILTIN_TOOL_PACKS: readonly ToolPackSpec[] = Object.freeze([
  {
    id: 'tidehand.mcp.3d-printer',
    version: '1.0.0',
    category: 'hardware',
    name: '3D Printer LAN Bridge (Moonraker / OctoPrint)',
    description: 'Read-only print progress & approval-gated pause/cancel/temperature controls via local MCP.',
    toolNames: ['printer_status', 'printer_pause', 'printer_cancel', 'printer_set_temperature'],
    envFields: [
      { key: 'PRINTER_BASE_URL', label: 'Printer URL', placeholder: 'http://192.168.1.50:7125', required: true },
      { key: 'PRINTER_FLAVOR', label: 'Firmware API', placeholder: 'moonraker or octoprint' },
      { key: 'PRINTER_API_KEY', label: 'API Key', secret: true },
    ],
    binaries: [{ bin: 'node', label: 'Node.js runtime' }],
    serverScript: PRINTER_3D_MCP_SCRIPT,
  },
  {
    id: 'tidehand.mcp.hardware-bench',
    version: '1.0.0',
    category: 'hardware',
    name: 'Hardware Bench & Serial/CAD Bridge',
    description: 'Enumerate USB serial ports, probe CAD/EDA toolchains, and render OpenSCAD previews safely via MCP.',
    toolNames: ['list_serial_ports', 'probe_hardware_toolchains', 'openscad_render_preview'],
    envFields: [
      { key: 'BENCH_WORKSPACE_ROOT', label: 'Allowed CAD Folder', placeholder: '/Users/you/HardwareProject' },
    ],
    binaries: [
      { bin: 'node', label: 'Node.js runtime' },
      { bin: 'kicad-cli', label: 'KiCad CLI', optional: true },
      { bin: 'openscad', label: 'OpenSCAD CLI', optional: true },
      { bin: 'pio', label: 'PlatformIO CLI', optional: true },
    ],
    serverScript: HARDWARE_BENCH_MCP_SCRIPT,
  },
  {
    id: 'tidehand.mcp.academic-arxiv',
    version: ACADEMIC_ARXIV_MCP_VERSION,
    category: 'research',
    name: 'Academic Citation & Literature Bridge',
    description:
      'Search arXiv papers, resolve DOIs via CrossRef/doi.org, verify .bib files & manuscript \\cite{} keys, and format BibTeX via local MCP.',
    toolNames: [...ACADEMIC_ARXIV_TOOL_NAMES],
    envFields: [
      {
        key: 'ACADEMIC_WORKSPACE_ROOT',
        label: 'Allowed Bibliography Folder',
        placeholder: '/Users/you/ResearchProject',
      },
    ],
    binaries: [{ bin: 'node', label: 'Node.js runtime' }],
    serverScript: ACADEMIC_ARXIV_MCP_SCRIPT,
  },
]);

export function probeToolPackBinaries(reqs: readonly ToolPackBinaryRequirement[]): ToolPackBinaryProbeStatus[] {
  return reqs.map((req) => {
    let resolvedPath: string | undefined;
    if (req.bin === 'node') {
      try {
        resolvedPath = resolveNodeRuntimeCommand();
      } catch {
        resolvedPath = undefined;
      }
    } else {
      try {
        resolvedPath = resolveExecutableBinary(req.bin)?.command;
      } catch {
        resolvedPath = undefined;
      }
    }
    const available = Boolean(resolvedPath && existsSync(resolvedPath));
    return {
      bin: req.bin,
      label: req.label,
      optional: req.optional === true,
      available,
      ...(available && resolvedPath ? { resolvedPath } : {}),
    };
  });
}

function findActiveMcpServerForCatalogId(store: Store, catalogId: string): McpServerRecord | undefined {
  return store
    .list<McpServerRecord>(STORE_TABLES.mcp_servers)
    .find((s) => s.catalogId === catalogId && s.status !== 'removed');
}

interface ToolPackReceipt {
  version?: string;
  packageSha256?: string;
}

function readInstalledToolPackReceipt(dataRoot: string | undefined, packId: string): ToolPackReceipt | undefined {
  if (!dataRoot) return undefined;
  try {
    const { runtimeDir } = assertSafeRuntimeDir(dataRoot, packId);
    const receiptPath = join(runtimeDir, 'receipt.json');
    if (!existsSync(receiptPath)) return undefined;
    const parsed = JSON.parse(readFileSync(receiptPath, 'utf8')) as ToolPackReceipt;
    return parsed && typeof parsed === 'object' ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function listToolPacksCatalog(
  store: Store,
  catalog: readonly ToolPackSpec[] = BUILTIN_TOOL_PACKS,
  dataRoot?: string,
): ToolPackCatalogItem[] {
  return catalog.map((spec) => {
    const installedServer = findActiveMcpServerForCatalogId(store, spec.id);
    const receipt = installedServer ? readInstalledToolPackReceipt(dataRoot, spec.id) : undefined;
    const expectedSha256 = installedServer
      ? computeBundleSha256([{ relPath: 'server.mjs', content: spec.serverScript }])
      : undefined;
    const updateAvailable = Boolean(
      installedServer &&
        dataRoot &&
        (!receipt || receipt.version !== spec.version || (expectedSha256 && receipt.packageSha256 !== expectedSha256)),
    );
    return {
      id: spec.id,
      version: spec.version,
      category: spec.category,
      name: spec.name,
      description: spec.description,
      toolNames: [...spec.toolNames],
      envFields: spec.envFields.map((f) => ({ ...f })),
      binaries: probeToolPackBinaries(spec.binaries),
      installed: Boolean(installedServer),
      ...(receipt?.version ? { installedVersion: receipt.version } : {}),
      ...(updateAvailable ? { updateAvailable: true } : {}),
      ...(installedServer ? { mcpServerId: installedServer.id } : {}),
    };
  });
}

/**
 * Materializes a verified local stdio MCP bridge script into `<dataRoot>/plugins/runtimes/<packId>/`
 * and registers it cleanly through TideHand's standard MCP handlers (`tools.save`, `tools.setTrustReadOnlyHint`, `tools.testConnection`).
 */
export async function installToolPackMcp(deps: {
  store: Store;
  dataRoot: string;
  packId: string;
  env?: Record<string, string>;
  secrets?: Record<string, string>;
  saveMcpServer: (payload: Data) => Promise<Data>;
  setTrustReadOnlyHint?: (payload: Data) => Promise<Data>;
  testMcpConnection?: (payload: Data) => Promise<Data>;
  catalog?: readonly ToolPackSpec[];
}): Promise<{ packId: string; scriptPath: string; packageSha256: string; server: Data }> {
  const catalog = deps.catalog ?? BUILTIN_TOOL_PACKS;
  const { packId, runtimeDir } = assertSafeRuntimeDir(deps.dataRoot, deps.packId);
  const spec = catalog.find((c) => c.id === packId);
  if (!spec) {
    throw new HostError('PLUGIN_NOT_FOUND', { pluginId: packId });
  }
  const nodeCommand = resolveNodeRuntimeCommand();
  mkdirSync(runtimeDir, { recursive: true });
  const scriptPath = join(runtimeDir, 'server.mjs');
  writeFileSync(scriptPath, spec.serverScript, { encoding: 'utf8', mode: 0o700 });
  const packageSha256 = computeBundleSha256([{ relPath: 'server.mjs', content: spec.serverScript }]);
  writeFileSync(
    join(runtimeDir, 'receipt.json'),
    JSON.stringify(
      { schemaVersion: 1, packId: spec.id, version: spec.version, packageSha256, approvedAt: Date.now() },
      null,
      2,
    ),
    'utf8',
  );

  const existing = findActiveMcpServerForCatalogId(deps.store, spec.id);

  const saved = await deps.saveMcpServer({
    ...(existing ? { id: existing.id, expectedVersion: existing.version } : {}),
    name: spec.name,
    catalogId: spec.id,
    transport: 'stdio',
    command: nodeCommand,
    args: [scriptPath],
    cwd: runtimeDir,
    ...(deps.env && Object.keys(deps.env).length > 0 ? { env: deps.env } : {}),
    ...(deps.secrets && Object.keys(deps.secrets).length > 0 ? { secretEnv: deps.secrets } : {}),
    enabled: true,
  });

  const savedId = typeof saved.id === 'string' ? saved.id : existing?.id;
  let finalServer = saved;
  if (savedId && deps.setTrustReadOnlyHint) {
    const version = typeof finalServer.version === 'number' ? finalServer.version : undefined;
    try {
      finalServer = await deps.setTrustReadOnlyHint({
        id: savedId,
        ...(version !== undefined ? { expectedVersion: version } : {}),
        trustReadOnlyHint: true,
      });
    } catch {
      // Non-fatal if caller mock omits setTrustReadOnlyHint behavior.
    }
  }
  if (savedId && deps.testMcpConnection) {
    const version = typeof finalServer.version === 'number' ? finalServer.version : undefined;
    try {
      const tested = await deps.testMcpConnection({
        id: savedId,
        ...(version !== undefined ? { expectedVersion: version } : {}),
      });
      if (tested && typeof tested === 'object' && 'id' in tested) {
        finalServer = tested;
      }
    } catch {
      // Allow install to succeed even if external device (e.g. offline printer) is currently unreachable.
    }
  }

  return { packId: spec.id, scriptPath, packageSha256, server: finalServer };
}

export async function uninstallToolPackMcp(deps: {
  store: Store;
  dataRoot: string;
  packId: string;
  deleteMcpServer: (payload: Data) => Promise<Data>;
  catalog?: readonly ToolPackSpec[];
}): Promise<{ uninstalled: boolean }> {
  const catalog = deps.catalog ?? BUILTIN_TOOL_PACKS;
  const { packId, runtimeDir } = assertSafeRuntimeDir(deps.dataRoot, deps.packId);
  const existing = findActiveMcpServerForCatalogId(deps.store, packId);
  if (!existing && !catalog.some((c) => c.id === packId)) {
    throw new HostError('PLUGIN_NOT_FOUND', { pluginId: packId });
  }
  if (existing) {
    await deps.deleteMcpServer({ id: existing.id, expectedVersion: existing.version });
  }
  const existedBefore = existsSync(runtimeDir);
  if (existedBefore) {
    rmSync(runtimeDir, { recursive: true, force: true });
  }
  return { uninstalled: Boolean(existing) || existedBefore };
}
