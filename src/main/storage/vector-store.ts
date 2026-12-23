import type { DatabaseSync } from 'node:sqlite';
import type { EmbeddingIndexStats } from '../../shared/embeddings';
import type { Store } from '../../shared/host';

export const MIN_COSINE_SIMILARITY = 0.28;
export const MAX_SNIPPET_PREVIEW_CHARS = 320;

export type VectorEntityKind = 'project_chunk' | 'memory' | 'message';

export interface QuantizedInt8Vector {
  quantized: Int8Array;
  normScale: number;
  dims: number;
}

export interface VectorUpsertInput {
  entityKind: VectorEntityKind;
  ownerId: string;
  entityId: string;
  chunkIndex: number;
  sessionId?: string;
  startLine?: number;
  endLine?: number;
  snippetPreview?: string;
  modelFingerprint: string;
  vector: ArrayLike<number>;
  contentSha256: string;
  updatedAt: number;
}

export interface VectorCandidateMeta {
  entityKind: VectorEntityKind;
  ownerId: string;
  entityId: string;
  chunkIndex: number;
  sessionId?: string;
  startLine?: number;
  endLine?: number;
  snippetPreview?: string;
  updatedAt: number;
}

export interface VectorSearchHit extends VectorCandidateMeta {
  similarity: number;
}

export interface VectorQueryParams {
  entityKind: VectorEntityKind;
  ownerId: string;
  modelFingerprint: string;
  queryVector: ArrayLike<number>;
  limit: number;
  minSimilarity?: number;
  sessionId?: string;
  /**
   * When true, retains only the highest-similarity chunk per `entityId` before
   * Top-K cutoff so a single large multi-chunk file cannot starve other files.
   */
  dedupeByEntityId?: boolean;
  /**
   * Optional hard pre-filter evaluated BEFORE Top-K min-heap insertion so excluded
   * paths, ACL-restricted records, or date-filtered rows never displace valid hits.
   */
  predicate?: (meta: VectorCandidateMeta) => boolean;
}

export interface VectorSearchBackend {
  upsertBatch(entries: readonly VectorUpsertInput[]): number;
  getExistingHashes(
    entityKind: VectorEntityKind,
    ownerId: string,
    entityId: string,
    modelFingerprint: string,
  ): Map<number, string>;
  deleteByEntity(entityKind: VectorEntityKind, ownerId: string, entityId: string): number;
  deleteByEntityPrefix(entityKind: VectorEntityKind, ownerId: string, entityIdPrefix: string): number;
  deleteByOwner(entityKind: VectorEntityKind, ownerId: string): number;
  deleteBySession(sessionId: string): number;
  deleteStaleChunks(
    entityKind: VectorEntityKind,
    ownerId: string,
    entityId: string,
    modelFingerprint: string,
    keepChunkCount: number,
  ): number;
  deleteByOtherFingerprints(activeModelFingerprint: string): number;
  clearAll(): number;
  query(params: VectorQueryParams): VectorSearchHit[];
  getStats(activeModelFingerprint?: string): EmbeddingIndexStats;
}

/**
 * L2-normalizes an arbitrary float vector and symmetrically quantizes each unit
 * component into `Int8` (`[-127, 127]`) using `normScale = maxAbs / 127`.
 */
export function quantizeUnitInt8(raw: ArrayLike<number>): QuantizedInt8Vector {
  const dims = raw.length;
  if (dims === 0) {
    return { quantized: new Int8Array(0), normScale: 1, dims: 0 };
  }
  let normSq = 0;
  for (let i = 0; i < dims; i += 1) {
    const v = Number(raw[i]);
    if (Number.isFinite(v)) {
      normSq += v * v;
    }
  }
  const quantized = new Int8Array(dims);
  if (normSq <= 0 || !Number.isFinite(normSq)) {
    return { quantized, normScale: 1, dims };
  }
  const invNorm = 1 / Math.sqrt(normSq);
  const unit = new Float64Array(dims);
  let maxAbs = 0;
  for (let i = 0; i < dims; i += 1) {
    const v = Number(raw[i]);
    const u = Number.isFinite(v) ? v * invNorm : 0;
    unit[i] = u;
    const abs = Math.abs(u);
    if (abs > maxAbs) maxAbs = abs;
  }
  if (maxAbs <= 0) {
    return { quantized, normScale: 1, dims };
  }
  const normScale = maxAbs / 127;
  const invScale = 127 / maxAbs;
  for (let i = 0; i < dims; i += 1) {
    const q = Math.round(unit[i]! * invScale);
    quantized[i] = Math.min(127, Math.max(-127, q));
  }
  return { quantized, normScale, dims };
}

/**
 * Computes approximate cosine similarity between two unit-normalized Int8 vectors.
 */
export function cosineDotInt8(a: Int8Array, scaleA: number, b: Int8Array, scaleB: number): number {
  const len = a.length;
  if (len === 0 || len !== b.length) return 0;
  let dot = 0;
  for (let i = 0; i < len; i += 1) {
    dot += a[i]! * b[i]!;
  }
  return dot * scaleA * scaleB;
}

/**
 * Fixed-capacity min-heap retaining the highest-similarity `VectorSearchHit` entries in O(N log K).
 */
class TopKMinHeap {
  private readonly items: VectorSearchHit[] = [];

  constructor(private readonly maxSize: number) {}

  get size(): number {
    return this.items.length;
  }

  minSimilarity(): number {
    return this.items.length > 0 ? this.items[0]!.similarity : -Infinity;
  }

  push(item: VectorSearchHit): void {
    if (this.maxSize <= 0) return;
    if (this.items.length < this.maxSize) {
      this.items.push(item);
      this.siftUp(this.items.length - 1);
      return;
    }
    if (item.similarity <= this.items[0]!.similarity) return;
    this.items[0] = item;
    this.siftDown(0);
  }

  toSortedDesc(): VectorSearchHit[] {
    return [...this.items].sort(
      (a, b) =>
        b.similarity - a.similarity ||
        b.updatedAt - a.updatedAt ||
        a.entityId.localeCompare(b.entityId) ||
        a.chunkIndex - b.chunkIndex,
    );
  }

  private siftUp(index: number): void {
    let i = index;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (this.items[parent]!.similarity <= this.items[i]!.similarity) break;
      const tmp = this.items[parent]!;
      this.items[parent] = this.items[i]!;
      this.items[i] = tmp;
      i = parent;
    }
  }

  private siftDown(index: number): void {
    let i = index;
    const n = this.items.length;
    while (true) {
      const left = i * 2 + 1;
      const right = left + 1;
      let smallest = i;
      if (left < n && this.items[left]!.similarity < this.items[smallest]!.similarity) {
        smallest = left;
      }
      if (right < n && this.items[right]!.similarity < this.items[smallest]!.similarity) {
        smallest = right;
      }
      if (smallest === i) break;
      const tmp = this.items[smallest]!;
      this.items[smallest] = this.items[i]!;
      this.items[i] = tmp;
      i = smallest;
    }
  }
}

function toInt8View(blob: unknown, expectedDims: number): Int8Array | null {
  if (!(blob instanceof Uint8Array)) return null;
  if (blob.byteLength !== expectedDims) return null;
  return new Int8Array(blob.buffer, blob.byteOffset, blob.byteLength);
}

interface RawVectorRow {
  entity_id: string;
  chunk_index: number;
  session_id: string | null;
  start_line: number | null;
  end_line: number | null;
  snippet_preview: string | null;
  dims: number;
  norm_scale: number;
  vector_blob: Uint8Array;
  updated_at: number;
}

/**
 * Default zero-native-extension SQLite `Int8` BLOB vector search backend.
 * Stores all vectors inside the standard `vector_embeddings` table (100% safe for
 * `VACUUM INTO` backups and concurrent `fts-indexer` connections).
 */
export class SqliteInt8VectorBackend implements VectorSearchBackend {
  private readonly upsertStmt;
  private readonly hashesStmt;
  private readonly deleteEntityStmt;
  private readonly deleteEntityPrefixStmt;
  private readonly deleteOwnerStmt;
  private readonly deleteSessionStmt;
  private readonly deleteStaleChunksStmt;
  private readonly deleteOtherFingerprintsStmt;
  private readonly clearAllStmt;
  private readonly queryScopedStmt;
  private readonly querySessionStmt;
  private readonly statsCountsStmt;
  private readonly statsFingerprintStmt;

  constructor(private readonly db: DatabaseSync) {
    this.upsertStmt = db.prepare(`
      INSERT INTO vector_embeddings (
        entity_kind, owner_id, entity_id, chunk_index, session_id,
        start_line, end_line, snippet_preview, model_fingerprint,
        dims, quantization, norm_scale, vector_blob, content_sha256, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'int8', ?, ?, ?, ?)
      ON CONFLICT (entity_kind, owner_id, entity_id, chunk_index, model_fingerprint)
      DO UPDATE SET
        session_id = excluded.session_id,
        start_line = excluded.start_line,
        end_line = excluded.end_line,
        snippet_preview = excluded.snippet_preview,
        dims = excluded.dims,
        quantization = excluded.quantization,
        norm_scale = excluded.norm_scale,
        vector_blob = excluded.vector_blob,
        content_sha256 = excluded.content_sha256,
        updated_at = excluded.updated_at
    `);
    this.hashesStmt = db.prepare(`
      SELECT chunk_index, content_sha256
      FROM vector_embeddings
      WHERE entity_kind = ? AND owner_id = ? AND entity_id = ? AND model_fingerprint = ?
    `);
    this.deleteEntityStmt = db.prepare(`
      DELETE FROM vector_embeddings
      WHERE entity_kind = ? AND owner_id = ? AND entity_id = ?
    `);
    this.deleteEntityPrefixStmt = db.prepare(`
      DELETE FROM vector_embeddings
      WHERE entity_kind = ? AND owner_id = ? AND (entity_id = ? OR substr(entity_id, 1, length(?)) = ?)
    `);
    this.deleteOwnerStmt = db.prepare(`
      DELETE FROM vector_embeddings
      WHERE entity_kind = ? AND owner_id = ?
    `);
    this.deleteSessionStmt = db.prepare(`
      DELETE FROM vector_embeddings
      WHERE entity_kind = 'message' AND session_id = ?
    `);
    this.deleteStaleChunksStmt = db.prepare(`
      DELETE FROM vector_embeddings
      WHERE entity_kind = ? AND owner_id = ? AND entity_id = ? AND model_fingerprint = ? AND chunk_index >= ?
    `);
    this.deleteOtherFingerprintsStmt = db.prepare(`
      DELETE FROM vector_embeddings
      WHERE model_fingerprint <> ?
    `);
    this.clearAllStmt = db.prepare('DELETE FROM vector_embeddings');
    this.queryScopedStmt = db.prepare(`
      SELECT entity_id, chunk_index, session_id, start_line, end_line, snippet_preview,
             dims, norm_scale, vector_blob, updated_at
      FROM vector_embeddings
      WHERE entity_kind = ? AND owner_id = ? AND model_fingerprint = ?
    `);
    this.querySessionStmt = db.prepare(`
      SELECT entity_id, chunk_index, session_id, start_line, end_line, snippet_preview,
             dims, norm_scale, vector_blob, updated_at
      FROM vector_embeddings
      WHERE entity_kind = ? AND owner_id = ? AND model_fingerprint = ? AND session_id = ?
    `);
    this.statsCountsStmt = db.prepare(`
      SELECT entity_kind, COUNT(*) AS cnt, COALESCE(SUM(length(vector_blob)), 0) AS blob_bytes
      FROM vector_embeddings
      GROUP BY entity_kind
    `);
    this.statsFingerprintStmt = db.prepare(`
      SELECT COUNT(*) AS cnt
      FROM vector_embeddings
      WHERE model_fingerprint = ?
    `);
  }

  upsertBatch(entries: readonly VectorUpsertInput[]): number {
    if (entries.length === 0) return 0;
    let written = 0;
    const inTx = this.db.isTransaction;
    if (!inTx) this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const entry of entries) {
        const q = quantizeUnitInt8(entry.vector);
        if (q.dims <= 0) continue;
        const blob = new Uint8Array(q.quantized.buffer, q.quantized.byteOffset, q.quantized.byteLength);
        const preview =
          typeof entry.snippetPreview === 'string' && entry.snippetPreview.length > 0
            ? entry.snippetPreview.slice(0, MAX_SNIPPET_PREVIEW_CHARS)
            : null;
        this.upsertStmt.run(
          entry.entityKind,
          entry.ownerId,
          entry.entityId,
          entry.chunkIndex,
          entry.sessionId ?? null,
          entry.startLine ?? null,
          entry.endLine ?? null,
          preview,
          entry.modelFingerprint,
          q.dims,
          q.normScale,
          blob,
          entry.contentSha256,
          entry.updatedAt,
        );
        written += 1;
      }
      if (!inTx) this.db.exec('COMMIT');
    } catch (err) {
      if (!inTx) this.db.exec('ROLLBACK');
      throw err;
    }
    return written;
  }

  getExistingHashes(
    entityKind: VectorEntityKind,
    ownerId: string,
    entityId: string,
    modelFingerprint: string,
  ): Map<number, string> {
    const rows = this.hashesStmt.all(entityKind, ownerId, entityId, modelFingerprint) as Array<{
      chunk_index: number;
      content_sha256: string;
    }>;
    const map = new Map<number, string>();
    for (const row of rows) {
      map.set(Number(row.chunk_index), String(row.content_sha256));
    }
    return map;
  }

  deleteByEntity(entityKind: VectorEntityKind, ownerId: string, entityId: string): number {
    return Number(this.deleteEntityStmt.run(entityKind, ownerId, entityId).changes ?? 0);
  }

  deleteByEntityPrefix(entityKind: VectorEntityKind, ownerId: string, entityIdPrefix: string): number {
    const clean = entityIdPrefix.replace(/\/+$/, '');
    if (!clean) return 0;
    const dirPrefix = `${clean}/`;
    return Number(this.deleteEntityPrefixStmt.run(entityKind, ownerId, clean, dirPrefix, dirPrefix).changes ?? 0);
  }

  deleteByOwner(entityKind: VectorEntityKind, ownerId: string): number {
    return Number(this.deleteOwnerStmt.run(entityKind, ownerId).changes ?? 0);
  }

  deleteBySession(sessionId: string): number {
    return Number(this.deleteSessionStmt.run(sessionId).changes ?? 0);
  }

  deleteStaleChunks(
    entityKind: VectorEntityKind,
    ownerId: string,
    entityId: string,
    modelFingerprint: string,
    keepChunkCount: number,
  ): number {
    return Number(
      this.deleteStaleChunksStmt.run(entityKind, ownerId, entityId, modelFingerprint, keepChunkCount).changes ?? 0,
    );
  }

  deleteByOtherFingerprints(activeModelFingerprint: string): number {
    return Number(this.deleteOtherFingerprintsStmt.run(activeModelFingerprint).changes ?? 0);
  }

  clearAll(): number {
    return Number(this.clearAllStmt.run().changes ?? 0);
  }

  query(params: VectorQueryParams): VectorSearchHit[] {
    const limit = Math.max(1, Math.min(200, Math.floor(params.limit)));
    const minSimilarity = params.minSimilarity ?? MIN_COSINE_SIMILARITY;
    const q = quantizeUnitInt8(params.queryVector);
    if (q.dims <= 0) return [];

    const rows = (params.sessionId
      ? this.querySessionStmt.all(params.entityKind, params.ownerId, params.modelFingerprint, params.sessionId)
      : this.queryScopedStmt.all(
          params.entityKind,
          params.ownerId,
          params.modelFingerprint,
        )) as unknown as RawVectorRow[];

    const heap = new TopKMinHeap(limit);
    const dedupeByEntityId = params.dedupeByEntityId === true;
    const bestByEntity = dedupeByEntityId ? new Map<string, VectorSearchHit>() : undefined;
    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i]!;
      if (Number(row.dims) !== q.dims) continue;
      const meta: VectorCandidateMeta = {
        entityKind: params.entityKind,
        ownerId: params.ownerId,
        entityId: String(row.entity_id),
        chunkIndex: Number(row.chunk_index),
        ...(typeof row.session_id === 'string' ? { sessionId: row.session_id } : {}),
        ...(typeof row.start_line === 'number' ? { startLine: row.start_line } : {}),
        ...(typeof row.end_line === 'number' ? { endLine: row.end_line } : {}),
        ...(typeof row.snippet_preview === 'string' ? { snippetPreview: row.snippet_preview } : {}),
        updatedAt: Number(row.updated_at ?? 0),
      };
      // Enforce ACL / privacy / structured filters strictly BEFORE Top-K insertion.
      if (params.predicate && !params.predicate(meta)) continue;

      const vecView = toInt8View(row.vector_blob, q.dims);
      if (!vecView) continue;
      const similarity = cosineDotInt8(q.quantized, q.normScale, vecView, Number(row.norm_scale));
      if (!Number.isFinite(similarity) || similarity < minSimilarity) continue;

      if (bestByEntity) {
        const prev = bestByEntity.get(meta.entityId);
        if (
          !prev ||
          similarity > prev.similarity ||
          (similarity === prev.similarity &&
            (meta.updatedAt > prev.updatedAt ||
              (meta.updatedAt === prev.updatedAt && meta.chunkIndex < prev.chunkIndex)))
        ) {
          bestByEntity.set(meta.entityId, { ...meta, similarity });
        }
        continue;
      }

      if (heap.size >= limit && similarity <= heap.minSimilarity()) continue;
      heap.push({ ...meta, similarity });
    }

    if (bestByEntity) {
      for (const hit of bestByEntity.values()) {
        if (heap.size >= limit && hit.similarity <= heap.minSimilarity()) continue;
        heap.push(hit);
      }
    }

    return heap.toSortedDesc();
  }

  getStats(activeModelFingerprint?: string): EmbeddingIndexStats {
    const rows = this.statsCountsStmt.all() as Array<{
      entity_kind?: string;
      cnt?: number;
      blob_bytes?: number;
    }>;
    let projectChunkCount = 0;
    let memoryCount = 0;
    let messageCount = 0;
    let estimatedBytes = 0;
    for (const row of rows) {
      const cnt = Number(row.cnt ?? 0);
      const blobBytes = Number(row.blob_bytes ?? 0);
      estimatedBytes += blobBytes + cnt * 160;
      if (row.entity_kind === 'project_chunk') projectChunkCount = cnt;
      else if (row.entity_kind === 'memory') memoryCount = cnt;
      else if (row.entity_kind === 'message') messageCount = cnt;
    }
    const totalVectors = projectChunkCount + memoryCount + messageCount;
    let activeModelVectors = 0;
    if (activeModelFingerprint) {
      const activeRow = this.statsFingerprintStmt.get(activeModelFingerprint) as { cnt?: number } | undefined;
      activeModelVectors = Number(activeRow?.cnt ?? 0);
    }
    return {
      totalVectors,
      projectChunkCount,
      memoryCount,
      messageCount,
      activeModelVectors,
      staleModelVectors: activeModelFingerprint ? Math.max(0, totalVectors - activeModelVectors) : 0,
      estimatedBytes,
      ...(activeModelFingerprint ? { modelFingerprint: activeModelFingerprint } : {}),
    };
  }
}

const backendByDb = new WeakMap<DatabaseSync, SqliteInt8VectorBackend>();

export function getVectorBackendForStore(store: Store): SqliteInt8VectorBackend | undefined {
  const db = (store as Store & { db?: DatabaseSync }).db;
  if (!db) return undefined;
  let backend = backendByDb.get(db);
  if (!backend) {
    backend = new SqliteInt8VectorBackend(db);
    backendByDb.set(db, backend);
  }
  return backend;
}

export function deleteVectorEmbeddingsForEntity(
  store: Store,
  entityKind: VectorEntityKind,
  ownerId: string,
  entityId: string,
): number {
  try {
    return getVectorBackendForStore(store)?.deleteByEntity(entityKind, ownerId, entityId) ?? 0;
  } catch {
    return 0;
  }
}

export function deleteVectorEmbeddingsForEntityPrefix(
  store: Store,
  entityKind: VectorEntityKind,
  ownerId: string,
  entityIdPrefix: string,
): number {
  try {
    return getVectorBackendForStore(store)?.deleteByEntityPrefix(entityKind, ownerId, entityIdPrefix) ?? 0;
  } catch {
    return 0;
  }
}

export function deleteVectorEmbeddingsForOwner(store: Store, entityKind: VectorEntityKind, ownerId: string): number {
  try {
    return getVectorBackendForStore(store)?.deleteByOwner(entityKind, ownerId) ?? 0;
  } catch {
    return 0;
  }
}

export function deleteVectorEmbeddingsForSession(store: Store, sessionId: string): number {
  try {
    return getVectorBackendForStore(store)?.deleteBySession(sessionId) ?? 0;
  } catch {
    return 0;
  }
}
