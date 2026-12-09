/**
 * Zero-dependency pure-TS Mermaid parser & geometry layout engine for Mobile
 * native `react-native-svg` rendering (zero 5.5 MB bundle bloat, zero WebView lag,
 * 100% offline). Supports:
 * - `flowchart` / `graph` (`TD`, `TB`, `LR`, `RL`, `BT`)
 * - `stateDiagram` / `stateDiagram-v2`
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
  participants: Array<{ id: string; label: string; x: number }>;
  messages: Array<{ fromX: number; toX: number; y: number; label: string; dashed: boolean; self: boolean }>;
}

export interface MermaidPieLayout {
  kind: 'pie';
  title?: string;
  slices: Array<{ label: string; value: number; fraction: number }>;
}

export type MermaidParsedDiagram = MermaidFlowLayout | MermaidSequenceLayout | MermaidPieLayout;

function cleanNodeLabel(raw: string): string {
  return raw
    .trim()
    .replace(/^["'`]|["'`]$/g, '')
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/\s+/g, ' ')
    .slice(0, 48);
}

function parseNodeToken(raw: string): { id: string; label?: string; shape?: MermaidFlowNodeShape } | null {
  const token = raw.trim();
  if (!token) return null;
  if (token === '[*]') return { id: '__start__', label: '●', shape: 'circle' };
  const patterns: Array<[RegExp, MermaidFlowNodeShape]> = [
    [/^([A-Za-z0-9_.-]+)\(\[([^\]]+)\]\)$/, 'stadium'],
    [/^([A-Za-z0-9_.-]+)\[\(([^)]+)\)\]$/, 'cylinder'],
    [/^([A-Za-z0-9_.-]+)\(\(([^)]+)\)\)$/, 'circle'],
    [/^([A-Za-z0-9_.-]+)\{([^}]+)\}$/, 'diamond'],
    [/^([A-Za-z0-9_.-]+)\(([^)]+)\)$/, 'round'],
    [/^([A-Za-z0-9_.-]+)\[([^\]]+)\]$/, 'rect'],
  ];
  for (const [re, shape] of patterns) {
    const m = re.exec(token);
    if (m) return { id: m[1]!, label: cleanNodeLabel(m[2]!), shape };
  }
  const bare = /^([A-Za-z0-9_.-]+)$/.exec(token);
  if (bare) return { id: bare[1]! };
  return null;
}

function parseFlowchartOrState(lines: string[], isState: boolean): MermaidFlowLayout | null {
  const header = lines[0]!.trim();
  const dirMatch = /^(?:flowchart|graph)\s+(TD|TB|BT|LR|RL)\b/i.exec(header);
  const rawDir = (dirMatch?.[1] ?? 'TD').toUpperCase();
  const direction: 'TD' | 'LR' = rawDir === 'LR' || rawDir === 'RL' ? 'LR' : 'TD';

  const nodeMap = new Map<string, { id: string; label: string; shape: MermaidFlowNodeShape }>();
  const edges: MermaidFlowEdge[] = [];

  const ensureNode = (rawToken: string): string | null => {
    const parsed = parseNodeToken(rawToken);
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

  const edgeRe = /^(.+?)\s*(?:-->|==>|-\.->|---)\s*(?:\|([^|]+)\|\s*)?(.+)$/;
  const labeledDashRe = /^(.+?)\s*--\s*([^-][^>]*?)\s*-->\s*(.+)$/;
  const stateColonRe = /^(.+?)\s*-->\s*([^:]+?)\s*:\s*(.+)$/;

  for (let idx = 1; idx < lines.length; idx++) {
    const raw = lines[idx]!.trim();
    if (
      !raw ||
      raw.startsWith('%%') ||
      raw.startsWith('classDef ') ||
      raw.startsWith('class ') ||
      raw.startsWith('style ') ||
      raw.startsWith('linkStyle ') ||
      raw.startsWith('subgraph ') ||
      raw === 'end' ||
      raw.startsWith('direction ')
    ) {
      continue;
    }

    if (isState) {
      const sc = stateColonRe.exec(raw);
      if (sc) {
        const fromId = ensureNode(sc[1]!);
        const toId = ensureNode(sc[2]!);
        if (fromId && toId) {
          edges.push({ from: fromId, to: toId, label: cleanNodeLabel(sc[3]!), dashed: false, thick: false });
        }
        continue;
      }
    }

    const ld = labeledDashRe.exec(raw);
    if (ld) {
      const fromId = ensureNode(ld[1]!);
      const toId = ensureNode(ld[3]!);
      if (fromId && toId) {
        edges.push({ from: fromId, to: toId, label: cleanNodeLabel(ld[2]!), dashed: false, thick: false });
      }
      continue;
    }

    const em = edgeRe.exec(raw);
    if (em) {
      const fromId = ensureNode(em[1]!);
      const toId = ensureNode(em[3]!);
      if (fromId && toId) {
        edges.push({
          from: fromId,
          to: toId,
          ...(em[2] ? { label: cleanNodeLabel(em[2]) } : {}),
          dashed: raw.includes('-.->'),
          thick: raw.includes('==>'),
        });
      }
      continue;
    }

    ensureNode(raw);
  }

  if (nodeMap.size === 0 || nodeMap.size > 36) return null;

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
  const nodeW = 132;
  const nodeH = 42;
  const gapX = direction === 'LR' ? 68 : 28;
  const gapY = direction === 'TD' ? 56 : 24;
  const pad = 24;

  const laidOut: MermaidFlowNode[] = [];
  let maxX = 0;
  let maxY = 0;

  if (direction === 'TD') {
    const maxCols = Math.max(...sortedLayers.map(([, ids]) => ids.length), 1);
    const totalW = pad * 2 + maxCols * nodeW + (maxCols - 1) * gapX;
    sortedLayers.forEach(([, ids], layerIdx) => {
      const rowW = ids.length * nodeW + (ids.length - 1) * gapX;
      const startX = (totalW - rowW) / 2;
      const y = pad + layerIdx * (nodeH + gapY);
      ids.forEach((id, colIdx) => {
        const meta = nodeMap.get(id)!;
        const x = startX + colIdx * (nodeW + gapX);
        laidOut.push({ ...meta, x, y, w: nodeW, h: nodeH });
        if (x + nodeW > maxX) maxX = x + nodeW;
        if (y + nodeH > maxY) maxY = y + nodeH;
      });
    });
  } else {
    const maxRows = Math.max(...sortedLayers.map(([, ids]) => ids.length), 1);
    const totalH = pad * 2 + maxRows * nodeH + (maxRows - 1) * gapY;
    sortedLayers.forEach(([, ids], layerIdx) => {
      const colH = ids.length * nodeH + (ids.length - 1) * gapY;
      const startY = (totalH - colH) / 2;
      const x = pad + layerIdx * (nodeW + gapX);
      ids.forEach((id, rowIdx) => {
        const meta = nodeMap.get(id)!;
        const y = startY + rowIdx * (nodeH + gapY);
        laidOut.push({ ...meta, x, y, w: nodeW, h: nodeH });
        if (x + nodeW > maxX) maxX = x + nodeW;
        if (y + nodeH > maxY) maxY = y + nodeH;
      });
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
    const line = lines[idx]!.trim();
    if (!line || line.startsWith('%%') || line.startsWith('Note ')) continue;
    const pMatch = /^(?:participant|actor)\s+([A-Za-z0-9_.-]+)(?:\s+as\s+(.+))?$/i.exec(line);
    if (pMatch) {
      ensureP(pMatch[1]!, pMatch[2]?.trim());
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
      rawMsgs.push({ from, to, label: mMatch[4]!.trim().slice(0, 44), dashed: arrow.startsWith('--') });
    }
  }

  if (order.length < 2 || rawMsgs.length === 0 || order.length > 8) return null;

  const colW = 132;
  const padX = 24;
  const topY = 58;
  const rowH = 44;
  const participants = order.map((id, i) => ({
    id,
    label: (labels.get(id) ?? id).slice(0, 20),
    x: padX + i * colW + colW / 2,
  }));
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
    width: Math.max(280, padX * 2 + order.length * colW),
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

/** Parses common Mermaid diagram dialects into native renderable geometry. */
export function parseMermaidLite(code: string): MermaidParsedDiagram | null {
  const lines = code
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.trimEnd())
    .filter((l) => l.trim().length > 0 && !l.trim().startsWith('%%'));
  if (lines.length === 0) return null;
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
