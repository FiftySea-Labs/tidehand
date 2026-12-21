import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import type { Data } from '../../../shared/host';
import { STORE_TABLES } from '../../../shared/store-tables';
import { openWorkspace } from '../../storage/sqlite';
import { StdioConnection } from '../stdio';
import { installToolPackMcp, listToolPacksCatalog, probeToolPackBinaries, uninstallToolPackMcp } from './tool-packs';

describe('Tool / Device MCP Runtime Packs (Stage 4)', () => {
  it('probes runtime binaries, installs & runs real stdio MCP bridges (hardware-bench, 3d-printer, academic-arxiv), and uninstalls cleanly', async () => {
    const dataRoot = mkdtempSync(join(tmpdir(), 'th-tool-packs-'));
    const store = openWorkspace(dataRoot);
    const savedServers: Array<Record<string, unknown>> = [];

    const mockMoonraker = createServer((req, res) => {
      if (req.url?.startsWith('/printer/objects/query')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ result: { status: { print_stats: { state: 'printing', filename: 'case.gcode' } } } }));
        return;
      }
      res.writeHead(404);
      res.end('not found');
    });

    try {
      await new Promise<void>((resolve) => mockMoonraker.listen(0, '127.0.0.1', () => resolve()));
      const addr = mockMoonraker.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;

      const probed = probeToolPackBinaries([{ bin: 'node', label: 'Node' }]);
      assert.equal(probed[0]?.available, true);

      const initialCatalog = listToolPacksCatalog(store);
      assert.equal(initialCatalog.length, 3);
      assert.equal(
        initialCatalog.every((item) => !item.installed),
        true,
      );

      const saveMcpServer = async (payload: Data) => {
        const rec = {
          id: (payload.id as string) || `mcp_${savedServers.length + 1}`,
          version: 1,
          ...payload,
        };
        store.put(STORE_TABLES.mcp_servers, rec as never);
        savedServers.push(rec);
        return rec;
      };
      const deleteMcpServer = async (payload: Data) => {
        store.remove(STORE_TABLES.mcp_servers, String(payload.id));
        return { deleted: true };
      };

      // 1. Install hardware-bench MCP bridge and verify real stdio JSON-RPC tool discovery + execution.
      const benchInstall = await installToolPackMcp({
        store,
        dataRoot,
        packId: 'tidehand.mcp.hardware-bench',
        saveMcpServer,
      });
      assert.equal(existsSync(benchInstall.scriptPath), true);

      const benchConn = new StdioConnection(
        process.execPath,
        [benchInstall.scriptPath],
        join(dataRoot, 'plugins', 'runtimes', 'tidehand.mcp.hardware-bench'),
        process.env,
      );
      try {
        await benchConn.request('initialize', {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'test', version: '1.0' },
        });
        const benchTools = (await benchConn.request('tools/list', {})) as {
          tools: Array<{ name: string; annotations?: { readOnlyHint?: boolean } }>;
        };
        assert.ok(benchTools.tools.some((t) => t.name === 'list_serial_ports' && t.annotations?.readOnlyHint === true));
        const portsCall = (await benchConn.request('tools/call', { name: 'list_serial_ports', arguments: {} })) as {
          content: Array<{ text: string }>;
        };
        const parsedPorts = JSON.parse(portsCall.content[0]!.text) as { ports: string[]; count: number };
        assert.equal(Array.isArray(parsedPorts.ports), true);
      } finally {
        benchConn.stop();
      }

      // 2. Install 3d-printer MCP bridge pointing at local mock Moonraker and verify annotations + status query.
      const printerInstall = await installToolPackMcp({
        store,
        dataRoot,
        packId: 'tidehand.mcp.3d-printer',
        env: { PRINTER_BASE_URL: `http://127.0.0.1:${port}`, PRINTER_FLAVOR: 'moonraker' },
        saveMcpServer,
      });
      const printerConn = new StdioConnection(
        process.execPath,
        [printerInstall.scriptPath],
        join(dataRoot, 'plugins', 'runtimes', 'tidehand.mcp.3d-printer'),
        { ...process.env, PRINTER_BASE_URL: `http://127.0.0.1:${port}`, PRINTER_FLAVOR: 'moonraker' },
      );
      try {
        await printerConn.request('initialize', {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'test', version: '1.0' },
        });
        const printerTools = (await printerConn.request('tools/list', {})) as {
          tools: Array<{ name: string; annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean } }>;
        };
        assert.ok(printerTools.tools.some((t) => t.name === 'printer_status' && t.annotations?.readOnlyHint === true));
        assert.ok(
          printerTools.tools.some((t) => t.name === 'printer_cancel' && t.annotations?.destructiveHint === true),
        );

        const statusCall = (await printerConn.request('tools/call', { name: 'printer_status', arguments: {} })) as {
          content: Array<{ text: string }>;
        };
        assert.match(statusCall.content[0]!.text, /case\.gcode/);
      } finally {
        printerConn.stop();
      }

      // 3. Install academic-arxiv bridge (proves multi-scenario horizontal extensibility).
      const arxivInstall = await installToolPackMcp({
        store,
        dataRoot,
        packId: 'tidehand.mcp.academic-arxiv',
        saveMcpServer,
      });
      const arxivConn = new StdioConnection(
        process.execPath,
        [arxivInstall.scriptPath],
        join(dataRoot, 'plugins', 'runtimes', 'tidehand.mcp.academic-arxiv'),
        process.env,
      );
      try {
        await arxivConn.request('initialize', {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'test', version: '1.0' },
        });
        const bibCall = (await arxivConn.request('tools/call', {
          name: 'format_bibtex_entry',
          arguments: {
            citeKey: 'vaswani2017',
            title: 'Attention Is All You Need',
            authors: 'Vaswani et al.',
            year: 2017,
          },
        })) as { content: Array<{ text: string }> };
        assert.match(bibCall.content[0]!.text, /@article\{vaswani2017,/);
      } finally {
        arxivConn.stop();
      }

      assert.equal(
        listToolPacksCatalog(store).every((item) => item.installed),
        true,
      );

      // 4. Uninstall cleanly removes both MCP server record and runtime files.
      await uninstallToolPackMcp({
        store,
        dataRoot,
        packId: 'tidehand.mcp.hardware-bench',
        deleteMcpServer,
      });
      assert.equal(existsSync(benchInstall.scriptPath), false);
      assert.equal(listToolPacksCatalog(store).find((i) => i.id === 'tidehand.mcp.hardware-bench')?.installed, false);
    } finally {
      mockMoonraker.close();
      store.close();
      rmSync(dataRoot, { recursive: true, force: true });
    }
  });
});
