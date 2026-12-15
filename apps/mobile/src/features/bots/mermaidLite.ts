/**
 * Zero-dependency pure-TS Mermaid parser & geometry layout engine for Mobile
 * native `react-native-svg` rendering (zero 5.5 MB bundle bloat, zero WebView lag,
 * 100% offline). Supports:
 * - `flowchart` / `graph` (`TD`, `TB`, `LR`, `RL`, `BT`) including chained edges
 * - `stateDiagram` / `stateDiagram-v2` with separate start/end `[*]` nodes
 * - `sequenceDiagram`
 * - `pie`
 *
 * Unsupported/exotic syntaxes return `null` so callers cleanly display source code.
 */

export type MermaidFlowNodeShape = 'rect' | 'round' | 'stadium' | 'diamond' | 'circle' | 'cylinder';

export interface MermaidFlowNode {
  id: string;
  label: string;
  shape: MermaidFlowNodeShape;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface MermaidFlowEdge {
  from: string;
  to: string;
  label?: string;
  dashed: boolean;
  thick: boolean;
}

export interface MermaidFlowLayout {
  kind: 'flowchart';
  direction: 'TD' | 'LR';
  width: number;
  height: number;
  nodes: MermaidFlowNode[];
  edges: MermaidFlowEdge[];
}

export interface MermaidSequenceLayout {
  kind: 'sequence';
  width: number;
  height: number;
  participants: Array<{ id: string; label: string; x: number; w: number }>;
  messages: Array<{ fromX: number; toX: number; y: number; label: string; dashed: boolean; self: boolean }>;
}

export interface MermaidPieLayout {
  kind: 'pie';
  title?: string;
  slices: Array<{ label: string; value: number; fraction: number }>;
}

export type MermaidParsedDiagram = MermaidFlowLayout | MermaidSequenceLayout | MermaidPieLayout;

/** Counts visual half-width units (CJK & fullwidth characters count as 2 units). */
export function measureVisualUnits(text: string): number {
  let units = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    units += code >= 0x2e80 && code <= 0x9fff ? 2 : code >= 0xff00 && code <= 0xffef ? 2 : 1;
  }
  return units;
}

export function truncateByVisualUnits(text: string, maxUnits: number): string {
  if (measureVisualUnits(text) <= maxUnits) return text;
  let out = '';
  let used = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    const w = code >= 0x2e80 && code <= 0x9fff ? 2 : code >= 0xff00 && code <= 0xffef ? 2 : 1;
    if (used + w > maxUnits - 1) break;
    out += ch;
    used += w;
  }
  return `${out}…`;
}

function cleanNodeLabel(raw: string): string {
  return raw
    .trim()
    .replace(/^["'`]|["'`]$/g, '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/\s+/g, ' ')
    .slice(0, 64);
}

function parseNodeToken(
  raw: string,
  role: 'from' | 'to' | 'standalone',
): { id: string; label?: string; shape?: MermaidFlowNodeShape } | null {
  const token = raw.trim().replace(/;+$/, '').trim();
  if (!token) return null;
  if (token === '[*]') {
    return role === 'to'
      ? { id: '__end__', label: '◉', shape: 'circle' }
      : { id: '__start__', label: '●', shape: 'circle' };
  }
  const patterns: Array<[RegExp, MermaidFlowNodeShape]> = [
    [/^([A-Za-z0-9_.-]+)\(\[([^\]]+)\]\)$/, 'stadium'],
    [/^([A-Za-z0-9_.-]+)\[\((.+)\)\]$/, 'cylinder'],
    [/^([A-Za-z0-9_.-]+)\(\((.+)\)\)$/, 'circle'],
    [/^([A-Za-z0-9_.-]+)\{([^}]+)\}$/, 'diamond'],
    [/^([A-Za-z0-9_.-]+)\("([^"]+)"\)$/, 'round'],
    [/^([A-Za-z0-9_.-]+)\[("[^"]+"|[^\]]+)\]$/, 'rect'],
    [/^([A-Za-z0-9_.-]+)\(([^)]+)\)$/, 'round'],
  ];
  for (const [re, shape] of patterns) {
    const m = re.exec(token);
    if (m) return { id: m[1]!, label: cleanNodeLabel(m[2]!), shape };
  }
  const bare = /^([A-Za-z0-9_.-]+)$/.exec(token);
  if (bare) return { id: bare[1]! };
  return null;
}

interface ParsedConnector {
  index: number;
  length: number;
  label?: string;
  dashed: boolean;
  thick: boolean;
}

/** Finds all top-level edge connectors outside brackets/quotes so chained edges `A --> B --> C` split cleanly. */
function findTopLevelConnectors(line: string): ParsedConnector[] {
  const connectors: ParsedConnector[] = [];
  let inQuote: string | null = null;
  let bracketDepth = 0;
  let parenDepth = 0;
  let braceDepth = 0;

  let i = 0;
  while (i < line.length) {
    const ch = line[i]!;
    if (inQuote) {
      if (ch === inQuote && line[i - 1] !== '\\') inQuote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      inQuote = ch;
      i += 1;
      continue;
    }
    if (ch === '[') {
      bracketDepth += 1;
      i += 1;
      continue;
    }
    if (ch === ']') {
      bracketDepth = Math.max(0, bracketDepth - 1);
      i += 1;
      continue;
    }
    if (ch === '(') {
      parenDepth += 1;
      i += 1;
      continue;
    }
    if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
      i += 1;
      continue;
    }
    if (ch === '{') {
      braceDepth += 1;
      i += 1;
      continue;
    }
    if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
      i += 1;
      continue;
    }

    if (bracketDepth === 0 && parenDepth === 0 && braceDepth === 0) {
      const rest = line.slice(i);
      // 1) `-- label -->` (label cannot contain `-->` or `==>`)
      const labeled = /^--\s+([^->=][^>]*?)\s+-->/.exec(rest);
      if (labeled && !labeled[1]!.includes('--')) {
        connectors.push({
          index: i,
          length: labeled[0].length,
          label: cleanNodeLabel(labeled[1]!),
          dashed: false,
          thick: false,
        });
        i += labeled[0].length;
        continue;
      }
      // 2) Standard arrows with optional `|label|`: `-->`, `==>`, `-.->`, `---`
      const arrow = /^(?:-->|==>|-\.->|---)(?:\s*\|([^|]+)\|)?/.exec(rest);
      if (arrow) {
        connectors.push({
          index: i,
          length: arrow[0].length,
          ...(arrow[1] ? { label: cleanNodeLabel(arrow[1]) } : {}),
          dashed: arrow[0].startsWith('-.->'),
          thick: arrow[0].startsWith('==>'),
        });
        i += arrow[0].length;
        continue;
      }
    }

    i += 1;
  }

  return connectors;
}

export const MERMAID_LITE_MAX_NODES = 25;

const FLOW_BAILOUT_LINE_RE = /^(?:subgraph|classDef|class|style|linkStyle|click|accTitle|accDescr)\b/i;
const SEQUENCE_BAILOUT_LINE_RE =
  /^(?:alt|else|opt|loop|par|and|critical|option|break|rect|note|box|autonumber|activate|deactivate|create|destroy|accTitle|accDescr)\b/i;
const GLOBAL_BAILOUT_LINE_RE = /^(?:accTitle|accDescr)\b/i;

function parseFlowchartOrState(lines: string[], isState: boolean): MermaidFlowLayout | null {
  const header = lines[0]!.trim();
  const dirMatch = /^(?:flowchart|graph)\s+(TD|TB|BT|LR|RL)\b/i.exec(header);
  const rawDir = (dirMatch?.[1] ?? 'TD').toUpperCase();
  const direction: 'TD' | 'LR' = rawDir === 'LR' || rawDir === 'RL' ? 'LR' : 'TD';

  const nodeMap = new Map<string, { id: string; label: string; shape: MermaidFlowNodeShape }>();
  const edges: MermaidFlowEdge[] = [];

  const ensureNode = (rawToken: string, role: 'from' | 'to' | 'standalone'): string | null => {
    const parsed = parseNodeToken(rawToken, role);
    if (!parsed) return null;
    const prev = nodeMap.get(parsed.id);
    if (!prev) {
      nodeMap.set(parsed.id, {
        id: parsed.id,
        label: parsed.label ?? parsed.id,
        shape: parsed.shape ?? (isState ? 'round' : 'rect'),
      });
    } else if (parsed.label) {
      prev.label = parsed.label;
      if (parsed.shape) prev.shape = parsed.shape;
    }
    return parsed.id;
  };

  const stateColonRe = /^(.+?)\s*-->\s*([^:]+?)\s*:\s*(.+)$/;

  for (let idx = 1; idx < lines.length; idx++) {
    const raw = lines[idx]!.trim().replace(/;+$/, '').trim();
    if (!raw || raw.startsWith('%%')) {
      continue;
    }
    if (FLOW_BAILOUT_LINE_RE.test(raw) || raw === 'end') {
      return null;
    }
    if (raw.startsWith('direction ')) {
      continue;
    }

    if (isState) {
      const sc = stateColonRe.exec(raw);
      if (sc) {
        const fromId = ensureNode(sc[1]!, 'from');
        const toId = ensureNode(sc[2]!, 'to');
        if (fromId && toId) {
          edges.push({ from: fromId, to: toId, label: cleanNodeLabel(sc[3]!), dashed: false, thick: false });
        }
        continue;
      }
    }

    const connectors = findTopLevelConnectors(raw);
    if (connectors.length > 0) {
      const nodeTokens: string[] = [];
      let cursor = 0;
      for (const conn of connectors) {
        nodeTokens.push(raw.slice(cursor, conn.index).trim());
        cursor = conn.index + conn.length;
      }
      nodeTokens.push(raw.slice(cursor).trim());

      for (let c = 0; c < connectors.length; c++) {
        const leftRaw = nodeTokens[c] ?? '';
        const rightRaw = nodeTokens[c + 1] ?? '';
        const conn = connectors[c]!;
        const leftParts = leftRaw.split(/\s+&\s+/);
        const rightParts = rightRaw.split(/\s+&\s+/);
        for (const lp of leftParts) {
          const fromId = ensureNode(lp, 'from');
          if (!fromId) continue;
          for (const rp of rightParts) {
            const toId = ensureNode(rp, 'to');
            if (!toId) continue;
            edges.push({
              from: fromId,
              to: toId,
              ...(conn.label ? { label: conn.label } : {}),
              dashed: conn.dashed,
              thick: conn.thick,
            });
          }
        }
      }
      continue;
    }

    ensureNode(raw, 'standalone');
  }

  if (nodeMap.size === 0 || nodeMap.size > MERMAID_LITE_MAX_NODES) return null;

  // Assign topological layers via BFS from sources (handles cycles safely).
  const inDegree = new Map<string, number>();
  const adj = new Map<string, string[]>();
  for (const id of nodeMap.keys()) {
    inDegree.set(id, 0);
    adj.set(id, []);
  }
  for (const e of edges) {
    adj.get(e.from)?.push(e.to);
    inDegree.set(e.to, (inDegree.get(e.to) ?? 0) + 1);
  }

  const layerById = new Map<string, number>();
  const queue: string[] = [];
  for (const [id, deg] of inDegree) {
    if (deg === 0) {
      layerById.set(id, 0);
      queue.push(id);
    }
  }
  if (queue.length === 0) {
    const first = nodeMap.keys().next().value;
    if (first) {
      layerById.set(first, 0);
      queue.push(first);
    }
  }
  let head = 0;
  while (head < queue.length && head < 512) {
    const cur = queue[head++]!;
    const curLayer = layerById.get(cur) ?? 0;
    for (const nxt of adj.get(cur) ?? []) {
      if (nxt === cur) continue;
      const nextLayer = curLayer + 1;
      if (!layerById.has(nxt) || (nextLayer > layerById.get(nxt)! && nextLayer <= nodeMap.size)) {
        layerById.set(nxt, nextLayer);
        queue.push(nxt);
      }
    }
  }
  for (const id of nodeMap.keys()) {
    if (!layerById.has(id)) layerById.set(id, 0);
  }

  const layers = new Map<number, string[]>();
  for (const [id, layer] of layerById) {
    const list = layers.get(layer) ?? [];
    list.push(id);
    layers.set(layer, list);
  }

  const sortedLayers = [...layers.entries()].sort((a, b) => a[0] - b[0]);
  const widthOf = (id: string): number => {
    const meta = nodeMap.get(id)!;
    if (meta.shape === 'circle' && measureVisualUnits(meta.label) <= 2) return 38;
    const units = Math.min(26, measureVisualUnits(meta.label));
    return Math.max(116, Math.min(220, units * 7.2 + 32));
  };

  const nodeH = 42;
  const gapX = direction === 'LR' ? 68 : 28;
  const gapY = direction === 'TD' ? 56 : 24;
  const pad = 24;

  const laidOut: MermaidFlowNode[] = [];
  let maxX = 0;
  let maxY = 0;

  if (direction === 'TD') {
    const rowWidths = sortedLayers.map(
      ([, ids]) => ids.reduce((acc, id) => acc + widthOf(id), 0) + Math.max(0, ids.length - 1) * gapX,
    );
    const totalW = Math.max(...rowWidths, 240) + pad * 2;
    sortedLayers.forEach(([, ids], layerIdx) => {
      const rowW = rowWidths[layerIdx]!;
      let curX = (totalW - rowW) / 2;
      const y = pad + layerIdx * (nodeH + gapY);
      for (const id of ids) {
        const meta = nodeMap.get(id)!;
        const w = widthOf(id);
        laidOut.push({ ...meta, x: curX, y, w, h: nodeH });
        if (curX + w > maxX) maxX = curX + w;
        if (y + nodeH > maxY) maxY = y + nodeH;
        curX += w + gapX;
      }
    });
  } else {
    const colWidths = sortedLayers.map(([, ids]) => Math.max(...ids.map(widthOf), 116));
    const maxRows = Math.max(...sortedLayers.map(([, ids]) => ids.length), 1);
    const totalH = pad * 2 + maxRows * nodeH + (maxRows - 1) * gapY;
    let curX = pad;
    sortedLayers.forEach(([, ids], layerIdx) => {
      const colW = colWidths[layerIdx]!;
      const colH = ids.length * nodeH + (ids.length - 1) * gapY;
      const startY = (totalH - colH) / 2;
      ids.forEach((id, rowIdx) => {
        const meta = nodeMap.get(id)!;
        const w = widthOf(id);
        const x = curX + (colW - w) / 2;
        const y = startY + rowIdx * (nodeH + gapY);
        laidOut.push({ ...meta, x, y, w, h: nodeH });
        if (x + w > maxX) maxX = x + w;
        if (y + nodeH > maxY) maxY = y + nodeH;
      });
      curX += colW + gapX;
    });
  }

  return {
    kind: 'flowchart',
    direction,
    width: Math.max(260, Math.ceil(maxX + pad)),
    height: Math.max(120, Math.ceil(maxY + pad)),
    nodes: laidOut,
    edges,
  };
}

function parseSequenceDiagram(lines: string[]): MermaidSequenceLayout | null {
  const order: string[] = [];
  const labels = new Map<string, string>();
  const rawMsgs: Array<{ from: string; to: string; label: string; dashed: boolean }> = [];

  const ensureP = (id: string, label?: string) => {
    if (!labels.has(id)) {
      order.push(id);
      labels.set(id, label ?? id);
    } else if (label) {
      labels.set(id, label);
    }
  };

  for (let idx = 1; idx < lines.length; idx++) {
    const line = lines[idx]!.trim().replace(/;+$/, '').trim();
    if (!line || line.startsWith('%%')) continue;
    if (SEQUENCE_BAILOUT_LINE_RE.test(line) || line === 'end') return null;
    const pMatch = /^(?:participant|actor)\s+([A-Za-z0-9_.-]+)(?:\s+as\s+(.+))?$/i.exec(line);
    if (pMatch) {
      if (pMatch[2]?.trim()) {
        // Escalate aliased participants (`participant A as ...`) to full Mermaid for rich label layout.
        return null;
      }
      ensureP(pMatch[1]!);
      continue;
    }
    const mMatch =
      /^([A-Za-z0-9_.]+(?:-[A-Za-z0-9_.]+)*)\s*(--?>>?|--?x|--?\))\s*([A-Za-z0-9_.]+(?:-[A-Za-z0-9_.]+)*)\s*:\s*(.*)$/.exec(
        line,
      );
    if (mMatch) {
      const from = mMatch[1]!;
      const arrow = mMatch[2]!;
      const to = mMatch[3]!;
      ensureP(from);
      ensureP(to);
      rawMsgs.push({ from, to, label: mMatch[4]!.trim().slice(0, 48), dashed: arrow.startsWith('--') });
    }
  }

  if (order.length < 2 || rawMsgs.length === 0 || order.length > 8) return null;

  const padX = 24;
  const colGap = 24;
  const topY = 58;
  const rowH = 44;
  let curX = padX;
  const participants = order.map((id) => {
    const label = truncateByVisualUnits(labels.get(id) ?? id, 18);
    const w = Math.max(104, Math.min(168, measureVisualUnits(label) * 7.2 + 28));
    const x = curX + w / 2;
    curX += w + colGap;
    return { id, label, x, w };
  });
  const xById = new Map(participants.map((p) => [p.id, p.x]));
  const messages = rawMsgs.map((m, idx) => ({
    fromX: xById.get(m.from) ?? padX,
    toX: xById.get(m.to) ?? padX,
    y: topY + (idx + 1) * rowH,
    label: m.label,
    dashed: m.dashed,
    self: m.from === m.to,
  }));

  return {
    kind: 'sequence',
    width: Math.max(280, Math.ceil(curX - colGap + padX)),
    height: topY + (messages.length + 1) * rowH + 24,
    participants,
    messages,
  };
}

function parsePieDiagram(lines: string[]): MermaidPieLayout | null {
  let title: string | undefined;
  const items: Array<{ label: string; value: number }> = [];
  const headerTitle = /^pie(?:\s+showData)?\s+title\s+(.+)$/i.exec(lines[0]!.trim());
  if (headerTitle) title = headerTitle[1]!.trim();

  for (let idx = 1; idx < lines.length; idx++) {
    const line = lines[idx]!.trim();
    if (!line || line.startsWith('%%')) continue;
    const tMatch = /^title\s+(.+)$/i.exec(line);
    if (tMatch) {
      title = tMatch[1]!.trim();
      continue;
    }
    const sMatch = /^"([^"]+)"\s*:\s*([0-9]+(?:\.[0-9]+)?)$/.exec(line);
    if (sMatch) {
      const value = Number.parseFloat(sMatch[2]!);
      if (Number.isFinite(value) && value > 0) {
        items.push({ label: sMatch[1]!.trim().slice(0, 36), value });
      }
    }
  }
  const total = items.reduce((acc, s) => acc + s.value, 0);
  if (items.length === 0 || total <= 0) return null;
  return {
    kind: 'pie',
    ...(title ? { title } : {}),
    slices: items.map((s) => ({ ...s, fraction: s.value / total })),
  };
}

/** Parses simple Mermaid diagram dialects into native renderable geometry; returns `null` to escalate complex diagrams to Tier 2. */
export function parseMermaidLite(code: string): MermaidParsedDiagram | null {
  if (/%%\{[\s\S]*?\}%%/.test(code)) {
    return null;
  }
  const lines = code
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.trimEnd())
    .filter((l) => l.trim().length > 0 && !l.trim().startsWith('%%'));
  if (lines.length === 0) return null;
  if (lines.some((line) => GLOBAL_BAILOUT_LINE_RE.test(line.trim()))) {
    return null;
  }
  const first = lines[0]!.trim();
  if (/^(?:flowchart|graph)\b/i.test(first)) {
    return parseFlowchartOrState(lines, false);
  }
  if (/^stateDiagram(?:-v2)?\b/i.test(first)) {
    return parseFlowchartOrState(lines, true);
  }
  if (/^sequenceDiagram\b/i.test(first)) {
    return parseSequenceDiagram(lines);
  }
  if (/^pie\b/i.test(first)) {
    return parsePieDiagram(lines);
  }
  return null;
}
