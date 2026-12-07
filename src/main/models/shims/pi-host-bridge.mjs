import { request as httpRequest } from 'node:http';

function extractBridgeErrorMessage(status, text) {
  const trimmed = typeof text === 'string' ? text.trim() : '';
  if (trimmed) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object') {
        const nested = parsed.error && typeof parsed.error === 'object' ? parsed.error : undefined;
        const code =
          typeof parsed.code === 'string'
            ? parsed.code
            : typeof nested?.code === 'string'
              ? nested.code
              : typeof parsed.error === 'string'
                ? parsed.error
                : undefined;
        const message =
          typeof parsed.message === 'string'
            ? parsed.message
            : typeof nested?.message === 'string'
              ? nested.message
              : undefined;
        const hint =
          typeof parsed.hint === 'string'
            ? parsed.hint
            : typeof parsed.reason === 'string'
              ? parsed.reason
              : typeof nested?.hint === 'string'
                ? nested.hint
                : typeof nested?.reason === 'string'
                  ? nested.reason
                  : undefined;
        if (code || message || hint) {
          return JSON.stringify({
            ...(code ? { code } : {}),
            ...(message ? { message } : {}),
            ...(hint ? { hint } : {}),
            ...(parsed.next !== undefined ? { next: parsed.next } : {}),
            ...(parsed.details !== undefined ? { details: parsed.details } : {}),
            status,
          });
        }
      }
    } catch {
      // Fall through to bounded plain text error below.
    }
    return `Tool call failed (HTTP ${status}): ${trimmed.slice(0, 600)}`;
  }
  return `Tool declined by TideHand (HTTP ${status})`;
}

function postToolLoopback(target, payload, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('Tool call aborted'));
      return;
    }
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    let settled = false;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(value);
    };
    const req = httpRequest(
      {
        hostname: target.hostname,
        port: Number(target.port),
        path: target.pathname + target.search,
        method: 'POST',
        agent: false,
        timeout: 0,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': String(body.length),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
        res.on('end', () => {
          const status = res.statusCode ?? 500;
          const text = Buffer.concat(chunks).toString('utf8');
          if (status < 200 || status >= 300) {
            finish(new Error(extractBridgeErrorMessage(status, text)));
            return;
          }
          try {
            finish(null, JSON.parse(text));
          } catch {
            finish(new Error('Invalid tool response from TideHand'));
          }
        });
        res.on('error', (err) => finish(err));
      },
    );
    req.setTimeout(0);
    const onAbort = () => {
      req.destroy(new Error('Tool call aborted'));
      finish(new Error('Tool call aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    req.on('error', (err) => finish(err));
    req.end(body);
  });
}

function extractToolResultContent(result) {
  const blocks = [];
  if (result && typeof result === 'object' && Array.isArray(result.content)) {
    const imageBlocks = [];
    for (const item of result.content) {
      if (
        item &&
        typeof item === 'object' &&
        item.type === 'image' &&
        typeof item.data === 'string' &&
        typeof item.mimeType === 'string' &&
        item.data.length > 0
      ) {
        imageBlocks.push({ type: 'image', data: item.data, mimeType: item.mimeType });
      }
    }
    if (imageBlocks.length > 0) {
      const stripped = {
        ...result,
        content: result.content.map((item) =>
          item && typeof item === 'object' && item.type === 'image'
            ? { type: 'image', mimeType: item.mimeType, omittedBase64: true }
            : item,
        ),
      };
      blocks.push({ type: 'text', text: JSON.stringify(stripped) }, ...imageBlocks);
      return blocks;
    }
  }
  blocks.push({ type: 'text', text: JSON.stringify(result ?? null) });
  return blocks;
}

export function registerPiHostTools(pi, targetUrl, tools) {
  const target = new URL(targetUrl);
  for (const tool of tools) {
    pi.registerTool({
      name: tool.name,
      label: tool.name,
      description: tool.description || tool.name,
      parameters: tool.inputSchema,
      async execute(id, input, signal) {
        const { result } = await postToolLoopback(target, { id, input, name: tool.name }, signal);
        return { content: extractToolResultContent(result), details: {} };
      },
    });
  }
}
