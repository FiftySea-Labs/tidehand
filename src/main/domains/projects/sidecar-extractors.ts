import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, extname, join } from 'node:path';

export interface ExtractedFileSidecar {
  schemaVersion: 1;
  extractorId: string;
  fileSha256: string;
  summaryMarkdown: string;
  metadata: Record<string, unknown>;
  extractedAt: number;
}

export interface FileSidecarExtractor {
  readonly id: string;
  readonly extensions: readonly string[];
  readonly maxInputBytes: number;
  extract(input: {
    filePath: string;
    fileName: string;
    ext: string;
    bytes: Buffer;
    fileSha256: string;
  }): { summaryMarkdown: string; metadata: Record<string, unknown> } | undefined;
}

export interface SidecarExtractorRegistry {
  register(extractor: FileSidecarExtractor): () => void;
  findForExt(extOrPath: string): FileSidecarExtractor | undefined;
  list(): readonly FileSidecarExtractor[];
}

const MAX_SIDECAR_SUMMARY_CHARS = 16_000;
const DEFAULT_MAX_EXTRACTOR_INPUT_BYTES = 50 * 1024 * 1024;

function normExt(extOrPath: string): string {
  const lower = extOrPath.trim().toLowerCase();
  if (!lower) return '';
  if (lower.startsWith('.') && !lower.includes('/') && !lower.includes('\\')) return lower;
  return extname(lower);
}

export function createSidecarExtractorRegistry(seed: readonly FileSidecarExtractor[] = []): SidecarExtractorRegistry {
  const byId = new Map<string, FileSidecarExtractor>();
  const byExt = new Map<string, FileSidecarExtractor>();

  const rebuildExtMap = () => {
    byExt.clear();
    for (const extractor of byId.values()) {
      for (const rawExt of extractor.extensions) {
        const ext = normExt(rawExt);
        if (ext) byExt.set(ext, extractor);
      }
    }
  };

  for (const ext of seed) {
    byId.set(ext.id, ext);
  }
  rebuildExtMap();

  return {
    register(extractor: FileSidecarExtractor): () => void {
      byId.set(extractor.id, extractor);
      rebuildExtMap();
      return () => {
        if (byId.get(extractor.id) !== extractor) return;
        byId.delete(extractor.id);
        rebuildExtMap();
      };
    },
    findForExt(extOrPath: string): FileSidecarExtractor | undefined {
      const ext = normExt(extOrPath);
      return ext ? byExt.get(ext) : undefined;
    },
    list(): readonly FileSidecarExtractor[] {
      return [...byId.values()];
    },
  };
}

function parseStlMetrics(bytes: Buffer):
  | {
      format: 'binary' | 'ascii';
      triangles: number;
      dimensionsMm: [number, number, number];
      volumeCm3: number;
    }
  | undefined {
  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  let minZ = Number.POSITIVE_INFINITY;
  let maxZ = Number.NEGATIVE_INFINITY;
  let signedVolMm3 = 0;

  const accumulateTri = (
    ax: number,
    ay: number,
    az: number,
    bx: number,
    by: number,
    bz: number,
    cx: number,
    cy: number,
    cz: number,
  ) => {
    if (
      !Number.isFinite(ax) ||
      !Number.isFinite(ay) ||
      !Number.isFinite(az) ||
      !Number.isFinite(bx) ||
      !Number.isFinite(by) ||
      !Number.isFinite(bz) ||
      !Number.isFinite(cx) ||
      !Number.isFinite(cy) ||
      !Number.isFinite(cz)
    ) {
      return;
    }
    minX = Math.min(minX, ax, bx, cx);
    maxX = Math.max(maxX, ax, bx, cx);
    minY = Math.min(minY, ay, by, cy);
    maxY = Math.max(maxY, ay, by, cy);
    minZ = Math.min(minZ, az, bz, cz);
    maxZ = Math.max(maxZ, az, bz, cz);
    // Signed volume of tetrahedron (origin, a, b, c)
    signedVolMm3 += (ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx)) / 6;
  };

  if (bytes.byteLength >= 84) {
    const triCount = bytes.readUInt32LE(80);
    if (triCount > 0 && 84 + triCount * 50 === bytes.byteLength) {
      for (let i = 0; i < triCount; i++) {
        const off = 84 + i * 50;
        accumulateTri(
          bytes.readFloatLE(off + 12),
          bytes.readFloatLE(off + 16),
          bytes.readFloatLE(off + 20),
          bytes.readFloatLE(off + 24),
          bytes.readFloatLE(off + 28),
          bytes.readFloatLE(off + 32),
          bytes.readFloatLE(off + 36),
          bytes.readFloatLE(off + 40),
          bytes.readFloatLE(off + 44),
        );
      }
      return {
        format: 'binary',
        triangles: triCount,
        dimensionsMm: [+(maxX - minX).toFixed(2), +(maxY - minY).toFixed(2), +(maxZ - minZ).toFixed(2)],
        volumeCm3: +(Math.abs(signedVolMm3) / 1000).toFixed(2),
      };
    }
  }

  const text = bytes.toString('utf8');
  const re = /vertex\s+([-+0-9.eE]+)\s+([-+0-9.eE]+)\s+([-+0-9.eE]+)/g;
  const verts: Array<[number, number, number]> = [];
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    verts.push([Number(match[1]), Number(match[2]), Number(match[3])]);
  }
  const triCount = Math.floor(verts.length / 3);
  if (triCount <= 0) return undefined;
  for (let i = 0; i < triCount * 3; i += 3) {
    const a = verts[i]!;
    const b = verts[i + 1]!;
    const c = verts[i + 2]!;
    accumulateTri(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2]);
  }
  return {
    format: 'ascii',
    triangles: triCount,
    dimensionsMm: [+(maxX - minX).toFixed(2), +(maxY - minY).toFixed(2), +(maxZ - minZ).toFixed(2)],
    volumeCm3: +(Math.abs(signedVolMm3) / 1000).toFixed(2),
  };
}

function parseGcodeMetrics(bytes: Buffer): Record<string, unknown> {
  // Read bounded header + tail slices (slicers place summaries at top or bottom of .gcode).
  const head = bytes.subarray(0, Math.min(bytes.byteLength, 32 * 1024)).toString('utf8');
  const tailStart = Math.max(0, bytes.byteLength - 32 * 1024);
  const tail = tailStart > 0 ? bytes.subarray(tailStart).toString('utf8') : '';
  const combined = `${head}\n${tail}`;

  const slicer = combined.match(/;\s*generated by\s+([^\r\n]+)/i)?.[1]?.trim();
  const printTime =
    combined.match(/;\s*estimated printing time[^=]*=\s*([^\r\n]+)/i)?.[1]?.trim() ??
    combined.match(/;\s*TIME:\s*(\d+)/i)?.[1]?.trim();
  const filamentGrams =
    combined.match(/;\s*(?:total\s+)?filament used \[g\]\s*=\s*([0-9.]+)/i)?.[1] ??
    combined.match(/;\s*filament_weight_g\s*=\s*([0-9.]+)/i)?.[1];
  const layerHeight =
    combined.match(/;\s*layer_height\s*=\s*([0-9.]+)/i)?.[1] ?? combined.match(/;\s*Layer height:\s*([0-9.]+)/i)?.[1];
  const nozzleTemp =
    combined.match(/^M10[49]\s+[^\r\n]*S(\d+)/m)?.[1] ?? combined.match(/;\s*nozzle_temperature\s*=\s*(\d+)/i)?.[1];
  const bedTemp =
    combined.match(/^M1[49]0\s+[^\r\n]*S(\d+)/m)?.[1] ?? combined.match(/;\s*bed_temperature\s*=\s*(\d+)/i)?.[1];

  return {
    ...(slicer ? { slicer } : {}),
    ...(printTime ? { estimatedPrintTime: printTime } : {}),
    ...(filamentGrams ? { filamentGrams: Number(filamentGrams) } : {}),
    ...(layerHeight ? { layerHeightMm: Number(layerHeight) } : {}),
    ...(nozzleTemp ? { nozzleTempC: Number(nozzleTemp) } : {}),
    ...(bedTemp ? { bedTempC: Number(bedTemp) } : {}),
  };
}

function parseKicadMetrics(bytes: Buffer, ext: string): Record<string, unknown> {
  const text = bytes.subarray(0, Math.min(bytes.byteLength, 512 * 1024)).toString('utf8');
  const version = text.match(/\(version\s+([0-9]+)\)/)?.[1];
  const generator = text.match(/\(generator\s+"?([^"\s)]+)"?\)/)?.[1];
  if (ext === '.kicad_pcb') {
    const footprints = (text.match(/\(footprint\s+/g) ?? []).length;
    const nets = (text.match(/\(net\s+\d+\s+"/g) ?? []).length;
    const copperLayers = (text.match(/\(\d+\s+"[^"]*Cu"\s+signal\)/g) ?? []).length;
    return {
      kind: 'kicad_pcb',
      ...(version ? { version } : {}),
      ...(generator ? { generator } : {}),
      footprints,
      nets,
      ...(copperLayers > 0 ? { copperLayers } : {}),
    };
  }
  const symbols = (text.match(/\(symbol\s+\(lib_id\s+/g) ?? []).length;
  const labels = (text.match(/\((?:global_label|label|hierarchical_label)\s+"/g) ?? []).length;
  return {
    kind: 'kicad_sch',
    ...(version ? { version } : {}),
    ...(generator ? { generator } : {}),
    symbols,
    labels,
  };
}

/**
 * Built-in installable CAD / EDA Sidecar Extractor (`tidehand.extractor.cad-eda`).
 * Extracts structured geometry, slicer, and PCB/schematic metadata for FTS5 indexing and AI recall.
 */
export function createCadEdaExtractor(): FileSidecarExtractor {
  return {
    id: 'tidehand.extractor.cad-eda',
    extensions: ['.stl', '.gcode', '.kicad_pcb', '.kicad_sch'],
    maxInputBytes: DEFAULT_MAX_EXTRACTOR_INPUT_BYTES,
    extract({ fileName, ext, bytes }) {
      if (ext === '.stl') {
        const metrics = parseStlMetrics(bytes);
        if (!metrics) return undefined;
        const [dx, dy, dz] = metrics.dimensionsMm;
        return {
          summaryMarkdown: [
            `# 3D Mesh Summary: ${fileName}`,
            `- Format: STL (${metrics.format})`,
            `- Bounding box: ${dx} × ${dy} × ${dz} mm`,
            `- Triangles: ${metrics.triangles}`,
            `- Estimated volume: ${metrics.volumeCm3} cm³`,
          ].join('\n'),
          metadata: metrics,
        };
      }
      if (ext === '.gcode') {
        const meta = parseGcodeMetrics(bytes);
        const lines = [`# G-code Summary: ${fileName}`];
        if (meta.slicer) lines.push(`- Slicer: ${String(meta.slicer)}`);
        if (meta.estimatedPrintTime) lines.push(`- Estimated print time: ${String(meta.estimatedPrintTime)}`);
        if (meta.filamentGrams !== undefined) lines.push(`- Filament: ${String(meta.filamentGrams)} g`);
        if (meta.layerHeightMm !== undefined) lines.push(`- Layer height: ${String(meta.layerHeightMm)} mm`);
        if (meta.nozzleTempC !== undefined) lines.push(`- Nozzle temp: ${String(meta.nozzleTempC)} °C`);
        if (meta.bedTempC !== undefined) lines.push(`- Bed temp: ${String(meta.bedTempC)} °C`);
        return { summaryMarkdown: lines.join('\n'), metadata: meta };
      }
      if (ext === '.kicad_pcb' || ext === '.kicad_sch') {
        const meta = parseKicadMetrics(bytes, ext);
        const lines = [`# KiCad Summary: ${fileName}`];
        for (const [key, val] of Object.entries(meta)) {
          lines.push(`- ${key}: ${String(val)}`);
        }
        return { summaryMarkdown: lines.join('\n'), metadata: meta };
      }
      return undefined;
    },
  };
}

export const DEFAULT_SIDECAR_EXTRACTOR_REGISTRY: SidecarExtractorRegistry = createSidecarExtractorRegistry();

/**
 * Runs a matching Sidecar Extractor with deterministic host-only caching under
 * `<dataRoot>/projects/<projectId>/sidecars/<sha256>.json` (never writes into user project folders).
 */
export function getOrExtractFileSidecar(params: {
  dataRoot: string;
  projectId: string;
  filePath: string;
  registry?: SidecarExtractorRegistry;
  nowMs?: number;
}): ExtractedFileSidecar | undefined {
  const registry = params.registry ?? DEFAULT_SIDECAR_EXTRACTOR_REGISTRY;
  const fileName = basename(params.filePath);
  const ext = extname(fileName).toLowerCase();
  const extractor = registry.findForExt(ext);
  if (!extractor) return undefined;

  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(params.filePath);
  } catch {
    return undefined;
  }
  if (!st.isFile() || st.size <= 0 || st.size > extractor.maxInputBytes) return undefined;

  const bytes = readFileSync(params.filePath);
  const fileSha256 = createHash('sha256').update(bytes).digest('hex');
  const cacheDir = join(params.dataRoot, 'projects', params.projectId, 'sidecars');
  const cachePath = join(cacheDir, `${fileSha256}.${extractor.id.replace(/[^a-z0-9._-]/gi, '_')}.json`);

  if (existsSync(cachePath)) {
    try {
      const cached = JSON.parse(readFileSync(cachePath, 'utf8')) as ExtractedFileSidecar;
      if (cached.schemaVersion === 1 && cached.fileSha256 === fileSha256 && cached.extractorId === extractor.id) {
        return cached;
      }
    } catch {
      // Fall through to re-extract on corrupt cache entry.
    }
  }

  const extracted = extractor.extract({
    filePath: params.filePath,
    fileName,
    ext,
    bytes,
    fileSha256,
  });
  if (!extracted) return undefined;

  const record: ExtractedFileSidecar = {
    schemaVersion: 1,
    extractorId: extractor.id,
    fileSha256,
    summaryMarkdown: extracted.summaryMarkdown.slice(0, MAX_SIDECAR_SUMMARY_CHARS),
    metadata: extracted.metadata,
    extractedAt: params.nowMs ?? Date.now(),
  };

  try {
    mkdirSync(cacheDir, { recursive: true });
    writeFileSync(cachePath, JSON.stringify(record, null, 2), 'utf8');
  } catch {
    // Non-fatal: still return extracted sidecar even if disk cache cannot be written.
  }

  return record;
}
