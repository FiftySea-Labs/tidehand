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

function limitPiAvailableSkillDescriptions(systemPrompt, limit = 160) {
  if (typeof systemPrompt !== 'string' || !systemPrompt.includes('<available_skills')) return undefined;
  const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
  const decode = (value) =>
    value.replace(/&(#(?:x[0-9a-f]+|[0-9]+)|amp|lt|gt|quot|apos);/giu, (match, entity) => {
      if (entity[0] === '#') {
        const hex = entity[1]?.toLowerCase() === 'x';
        const codePoint = Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
        if (
          Number.isSafeInteger(codePoint) &&
          codePoint >= 0 &&
          codePoint <= 0x10ffff &&
          !(codePoint >= 0xd800 && codePoint <= 0xdfff)
        ) {
          return String.fromCodePoint(codePoint);
        }
        return match;
      }
      return entities[entity.toLowerCase()] ?? match;
    });
  const encode = (value) =>
    value
      .replace(/&/gu, '&amp;')
      .replace(/</gu, '&lt;')
      .replace(/>/gu, '&gt;')
      .replace(/"/gu, '&quot;')
      .replace(/'/gu, '&apos;');
  const truncate = (value) => {
    const normalized = decode(value).replace(/\s+/gu, ' ').trim();
    const codePoints = Array.from(normalized);
    if (codePoints.length <= limit) return value;
    const contentLimit = Math.max(0, limit - 1);
    const minBoundary = Math.ceil(limit * 0.6);
    const boundaryRe = /[。；！？.!?;,\s]/u;
    let end = contentLimit;
    for (let index = contentLimit; index >= minBoundary; index -= 1) {
      if (boundaryRe.test(codePoints[index - 1] ?? '')) {
        end = index;
        break;
      }
    }
    let prefix = codePoints.slice(0, end).join('').replace(/\s+$/u, '');
    if (!prefix) prefix = codePoints.slice(0, contentLimit).join('');
    return encode(`${prefix}…`);
  };
  let changed = false;
  const limited = systemPrompt.replace(
    /<available_skills\b[^>]*>(?:(?!<available_skills\b)[\s\S])*?<\/available_skills>/gu,
    (block) =>
      block.replace(/<skill\b[^>]*>[\s\S]*?<\/skill>/gu, (skill) =>
        skill.replace(/(<description\b[^>]*>)([\s\S]*?)(<\/description>)/gu, (match, open, value, close) => {
          const replacement = truncate(value);
          if (replacement === value) return match;
          changed = true;
          return `${open}${replacement}${close}`;
        }),
      ),
  );
  return changed ? limited : undefined;
}

export function registerPiHostTools(pi, targetUrl, tools) {
  const target = new URL(targetUrl);
  if (typeof pi.on === 'function') {
    pi.on('before_agent_start', (event) => {
      const systemPrompt = typeof event?.systemPrompt === 'string' ? event.systemPrompt : '';
      const limited = limitPiAvailableSkillDescriptions(systemPrompt);
      return limited === undefined ? undefined : { systemPrompt: limited };
    });
  }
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
