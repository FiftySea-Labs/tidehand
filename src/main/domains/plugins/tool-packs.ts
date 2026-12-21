import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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
import { computeBundleSha256 } from './viewer-3d-mesh-bundle';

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

/**
 * Minimal zero-dependency stdio JSON-RPC 2.0 MCP server scaffold shared across generated
 * local Tool/Device Runtime Pack bridges so every pack speaks authentic MCP cleanly.
 */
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
    description: 'Set target nozzle (0..300 C) or heated bed (0..120 C) temperature on Moonraker.',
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
  return raw;
}

function buildHeaders() {
  const headers = { Accept: 'application/json' };
  if (process.env.PRINTER_API_KEY) headers['X-Api-Key'] = process.env.PRINTER_API_KEY;
  return headers;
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
    const res = await fetch(endpoint, { headers, signal: AbortSignal.timeout(10000) });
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
    const res = await fetch(endpoint, { ...init, signal: AbortSignal.timeout(10000) });
    return { content: [{ type: 'text', text: JSON.stringify({ ok: res.ok, status: res.status }) }] };
  }
  if (name === 'printer_set_temperature') {
    const heater = args.heater === 'heater_bed' ? 'heater_bed' : 'extruder';
    const targetC = Number(args.targetC);
    const maxC = heater === 'heater_bed' ? 120 : 300;
    if (!Number.isFinite(targetC) || targetC < 0 || targetC > maxC) {
      throw new Error('Target temperature out of safe bounds (0..' + maxC + ' C).');
    }
    const gcode = (heater === 'heater_bed' ? 'M140 S' : 'M104 S') + Math.round(targetC);
    const endpoint = base + '/printer/gcode/script?script=' + encodeURIComponent(gcode);
    const res = await fetch(endpoint, { method: 'POST', headers, signal: AbortSignal.timeout(10000) });
    return { content: [{ type: 'text', text: JSON.stringify({ ok: res.ok, status: res.status, gcode }) }] };
  }
  throw new Error('Unknown tool: ' + name);
}
`);

const HARDWARE_BENCH_MCP_SCRIPT = buildStdioMcpRuntimeScript(`
import { execFile } from 'node:child_process';
import { readdirSync } from 'node:fs';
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
    description: 'Render an OpenSCAD .scad model into a PNG image preview using local openscad CLI (no shell interpolation).',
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
    const found = {};
    for (const bin of bins) {
      try {
        const { stdout } = await execFileAsync('which', [bin], { timeout: 3000 });
        found[bin] = stdout.trim() || null;
      } catch {
        found[bin] = null;
      }
    }
    return { content: [{ type: 'text', text: JSON.stringify({ toolchains: found }) }] };
  }
  if (name === 'openscad_render_preview') {
    const scadPath = String(args.scadPath || '').trim();
    const outputPngPath = String(args.outputPngPath || '').trim();
    const w = Math.max(128, Math.min(2048, Number(args.width || 800)));
    const h = Math.max(128, Math.min(2048, Number(args.height || 600)));
    if (!scadPath.endsWith('.scad') || !outputPngPath.endsWith('.png')) {
      throw new Error('Expected .scad input path and .png output path.');
    }
    await execFileAsync('openscad', ['-o', outputPngPath, '--imgsize=' + w + ',' + h, scadPath], { timeout: 60000 });
    return { content: [{ type: 'text', text: JSON.stringify({ ok: true, outputPngPath }) }] };
  }
  throw new Error('Unknown tool: ' + name);
}
`);

const ACADEMIC_ARXIV_MCP_SCRIPT = buildStdioMcpRuntimeScript(`
const SERVER_INFO = { name: 'tidehand-academic-arxiv-bridge', version: '1.0.0' };
const TOOLS = [
  {
    name: 'format_bibtex_entry',
    description: 'Format structured paper metadata into a clean BibTeX citation block.',
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    inputSchema: {
      type: 'object',
      properties: {
        citeKey: { type: 'string' },
        title: { type: 'string' },
        authors: { type: 'string' },
        year: { type: 'number' },
        venue: { type: 'string' },
        doi: { type: 'string' },
      },
      required: ['citeKey', 'title', 'authors', 'year'],
    },
  },
];

async function handleToolCall(name, args) {
  if (name === 'format_bibtex_entry') {
    const key = String(args.citeKey || 'ref').replace(/[^a-zA-Z0-9:_-]/g, '');
    const lines = [
      '@article{' + key + ',',
      '  title = {' + String(args.title || '').trim() + '},',
      '  author = {' + String(args.authors || '').trim() + '},',
      '  year = {' + Number(args.year || 2026) + '},',
      ...(args.venue ? ['  journal = {' + String(args.venue).trim() + '},'] : []),
      ...(args.doi ? ['  doi = {' + String(args.doi).trim() + '},'] : []),
      '}',
    ];
    return { content: [{ type: 'text', text: lines.join('\\n') }] };
  }
  throw new Error('Unknown tool: ' + name);
}
`);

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
    envFields: [],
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
    version: '1.0.0',
    category: 'research',
    name: 'Academic Citation & BibTeX Bridge',
    description: 'Generate clean BibTeX entries for academic manuscripts via local MCP.',
    toolNames: ['format_bibtex_entry'],
    envFields: [],
    binaries: [{ bin: 'node', label: 'Node.js runtime' }],
    serverScript: ACADEMIC_ARXIV_MCP_SCRIPT,
  },
]);

export function probeToolPackBinaries(reqs: readonly ToolPackBinaryRequirement[]): ToolPackBinaryProbeStatus[] {
  return reqs.map((req) => {
    let resolvedPath: string | undefined;
    if (req.bin === 'node') {
      resolvedPath = process.execPath;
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

export function listToolPacksCatalog(
  store: Store,
  catalog: readonly ToolPackSpec[] = BUILTIN_TOOL_PACKS,
): ToolPackCatalogItem[] {
  const servers = store.list<McpServerRecord>(STORE_TABLES.mcp_servers);
  const byCatalogId = new Map<string, McpServerRecord>();
  for (const s of servers) {
    if (s.catalogId) byCatalogId.set(s.catalogId, s);
  }
  return catalog.map((spec) => {
    const installedServer = byCatalogId.get(spec.id);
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
      ...(installedServer ? { mcpServerId: installedServer.id } : {}),
    };
  });
}

/**
 * Materializes a verified local stdio MCP bridge script into `<dataRoot>/plugins/runtimes/<packId>/`
 * and registers it cleanly through TideHand's standard MCP `tools.save` handler.
 */
export async function installToolPackMcp(deps: {
  store: Store;
  dataRoot: string;
  packId: string;
  env?: Record<string, string>;
  secrets?: Record<string, string>;
  saveMcpServer: (payload: Data) => Promise<Data>;
  catalog?: readonly ToolPackSpec[];
}): Promise<{ packId: string; scriptPath: string; packageSha256: string; server: Data }> {
  const catalog = deps.catalog ?? BUILTIN_TOOL_PACKS;
  const spec = catalog.find((c) => c.id === deps.packId.trim());
  if (!spec) {
    throw new HostError('PLUGIN_NOT_FOUND', { pluginId: deps.packId });
  }
  const runtimeDir = join(deps.dataRoot, 'plugins', 'runtimes', spec.id);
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

  const existing = deps.store.list<McpServerRecord>(STORE_TABLES.mcp_servers).find((s) => s.catalogId === spec.id);

  const server = await deps.saveMcpServer({
    ...(existing ? { id: existing.id, expectedVersion: existing.version } : {}),
    name: spec.name,
    catalogId: spec.id,
    transport: 'stdio',
    command: process.execPath,
    args: [scriptPath],
    cwd: runtimeDir,
    ...(deps.env && Object.keys(deps.env).length > 0 ? { env: deps.env } : {}),
    ...(deps.secrets && Object.keys(deps.secrets).length > 0 ? { secrets: deps.secrets } : {}),
    enabled: true,
    trustReadOnlyHint: true,
  });

  return { packId: spec.id, scriptPath, packageSha256, server };
}

export async function uninstallToolPackMcp(deps: {
  store: Store;
  dataRoot: string;
  packId: string;
  deleteMcpServer: (payload: Data) => Promise<Data>;
}): Promise<{ uninstalled: boolean }> {
  const existing = deps.store
    .list<McpServerRecord>(STORE_TABLES.mcp_servers)
    .find((s) => s.catalogId === deps.packId.trim());
  if (existing) {
    await deps.deleteMcpServer({ id: existing.id });
  }
  const runtimeDir = join(deps.dataRoot, 'plugins', 'runtimes', deps.packId.trim());
  try {
    rmSync(runtimeDir, { recursive: true, force: true });
  } catch {
    // Ignore if already removed.
  }
  return { uninstalled: Boolean(existing) || existsSync(runtimeDir) };
}
