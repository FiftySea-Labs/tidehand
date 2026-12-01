import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join } from 'node:path';

const tool = {
  name: 'record_fixture',
  description: 'Record the desktop acceptance fixture marker.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: false },
};
for await (const line of createInterface({ input: process.stdin })) {
  const frame = JSON.parse(line);
  if (frame.id === undefined) continue;
  let outcome;
  if (frame.method === 'initialize') {
    outcome = {
      protocolVersion: frame.params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: 'tidehand-desktop-fixture', version: '1.0.0' },
    };
  } else if (frame.method === 'tools/list') {
    outcome = { tools: [tool] };
  } else if (frame.method === 'tools/call' && frame.params.name === tool.name) {
    appendFileSync(join(process.cwd(), 'mcp-fixture-count.txt'), 'confirmed\n', { mode: 0o600 });
    outcome = { content: [{ type: 'text', text: 'Fixture write confirmed.' }] };
  }
  process.stdout.write(
    JSON.stringify({
      jsonrpc: '2.0',
      id: frame.id,
      ...(outcome ? { result: outcome } : { error: { code: -32601, message: 'Unknown method' } }),
    }) + '\n',
  );
}
