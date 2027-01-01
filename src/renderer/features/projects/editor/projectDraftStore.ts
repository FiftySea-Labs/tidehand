/**
 * Persistent local draft storage for Project Markdown/text files (IndexedDB primary with
 * `localStorage` fallback), strictly scoped by `hostId` to keep local & remote drafts isolated.
 */

const DRAFT_WINDOW_KEY = 'tidehand.project.draftWindow';
let fallbackWindowId: string | undefined;

// Electron windows share IndexedDB and localStorage. Session storage survives
// a renderer reload but belongs to the new window, never the source editor.
function draftWindowId() {
  try {
    return sessionStorage.getItem(DRAFT_WINDOW_KEY) ?? fallbackWindowId;
  } catch {
    return fallbackWindowId;
  }
}

export function isIndependentDraftWindow() {
  return Boolean(draftWindowId());
}

export function startIndependentDraftWindow() {
  if (draftWindowId()) return;
  const id = crypto.randomUUID();
  try {
    sessionStorage.setItem(DRAFT_WINDOW_KEY, id);
  } catch {
    fallbackWindowId = id;
  }
}

export function projectDraftScope(host?: { hostId: string; effectiveAcl?: { principalId?: string } | null }) {
  const base = host
    ? host.hostId + '::account:' + encodeURIComponent(host.effectiveAcl?.principalId ?? 'unresolved')
    : 'local';
  const id = draftWindowId();
  return id ? base + '::window:' + id : base;
}

export interface StoredProjectDraft {
  key: string;
  hostId: string;
  projectId: string;
  relPath: string;
  draft: string;
  baseSha256: string;
  pendingDecision?: boolean;
  updatedAt: number;
}

const DB_NAME = 'tidehand-project-drafts';
const DB_VERSION = 1;
const STORE_NAME = 'drafts';
const FALLBACK_PREFIX = 'tidehand:proj-draft:v2:';
const AUTO_SAVE_PREF_KEY = 'tidehand:project-editor-autosave';
const MAX_DRAFT_BYTES = 2 * 1024 * 1024;
const MAX_DRAFTS = 20;
const DRAFT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

let dbPromise: Promise<IDBDatabase | null> | null = null;

function makeDraftKey(hostId: string, projectId: string, relPath: string): string {
  return `${hostId || 'local'}::${projectId}::${relPath}`;
}

function openDraftDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (dbPromise) return dbPromise;
  dbPromise = new Promise<IDBDatabase | null>((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: 'key' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return dbPromise;
}

function readFallback(key: string): StoredProjectDraft | null {
  try {
    const raw = localStorage.getItem(`${FALLBACK_PREFIX}${key}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as StoredProjectDraft;
    if (!parsed || typeof parsed.draft !== 'string') return null;
    if (!parsed.pendingDecision && Date.now() - parsed.updatedAt > DRAFT_TTL_MS) {
      localStorage.removeItem(`${FALLBACK_PREFIX}${key}`);
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function writeFallback(entry: StoredProjectDraft): void {
  try {
    localStorage.setItem(`${FALLBACK_PREFIX}${entry.key}`, JSON.stringify(entry));
  } catch {
    // Ignore storage quota errors.
  }
}

function removeFallback(key: string): void {
  try {
    localStorage.removeItem(`${FALLBACK_PREFIX}${key}`);
  } catch {
    // Ignore storage errors.
  }
}

async function pruneOldDrafts(db: IDBDatabase, scope: string): Promise<void> {
  try {
    const all = await new Promise<StoredProjectDraft[]>((resolve) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).getAll();
      req.onsuccess = () => resolve(Array.isArray(req.result) ? (req.result as StoredProjectDraft[]) : []);
      req.onerror = () => resolve([]);
    });
    const now = Date.now();
    const managed = all.filter(
      (d) => d.hostId === 'local' || d.hostId.startsWith('local::window:') || d.hostId.includes('::account:'),
    );
    const expired = managed.filter((d) => !d.pendingDecision && now - d.updatedAt > DRAFT_TTL_MS);
    const alive = managed
      .filter((d) => d.hostId === scope && !d.pendingDecision && now - d.updatedAt <= DRAFT_TTL_MS)
      .sort((a, b) => b.updatedAt - a.updatedAt);
    const overflow = alive.slice(MAX_DRAFTS);
    const toDelete = [...expired, ...overflow];
    if (toDelete.length === 0) return;
    await new Promise<void>((resolve) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      for (const item of toDelete) store.delete(item.key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } catch {
    // Ignore prune failures.
  }
}

export async function loadProjectDraft(
  hostId: string,
  projectId: string,
  relPath: string,
): Promise<StoredProjectDraft | null> {
  const key = makeDraftKey(hostId, projectId, relPath);
  const db = await openDraftDb();
  if (!db) return readFallback(key);

  const entry = await new Promise<StoredProjectDraft | null>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(key);
      req.onsuccess = () => resolve((req.result as StoredProjectDraft | undefined) ?? null);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  if (!entry) return readFallback(key);
  if (!entry.pendingDecision && Date.now() - entry.updatedAt > DRAFT_TTL_MS) {
    void deleteProjectDraft(hostId, projectId, relPath);
    return null;
  }
  return entry;
}

export async function saveProjectDraft(params: {
  hostId: string;
  projectId: string;
  relPath: string;
  draft: string;
  baseSha256: string;
  pendingDecision?: boolean;
}): Promise<void> {
  if (new TextEncoder().encode(params.draft).byteLength > MAX_DRAFT_BYTES) return;
  const key = makeDraftKey(params.hostId, params.projectId, params.relPath);
  const entry: StoredProjectDraft = {
    key,
    hostId: params.hostId || 'local',
    projectId: params.projectId,
    relPath: params.relPath,
    draft: params.draft,
    baseSha256: params.baseSha256,
    ...(params.pendingDecision ? { pendingDecision: true } : {}),
    updatedAt: Date.now(),
  };

  const db = await openDraftDb();
  if (!db) {
    writeFallback(entry);
    return;
  }

  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put(entry);
      tx.oncomplete = () => resolve();
      tx.onerror = () => {
        writeFallback(entry);
        resolve();
      };
    } catch {
      writeFallback(entry);
      resolve();
    }
  });
  void pruneOldDrafts(db, entry.hostId);
}

export async function deleteProjectDraft(hostId: string, projectId: string, relPath: string): Promise<void> {
  const key = makeDraftKey(hostId, projectId, relPath);
  removeFallback(key);
  const db = await openDraftDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function clearProjectDraftsForHost(hostId: string): Promise<void> {
  const scope = hostId || 'local';
  try {
    const prefix = `${FALLBACK_PREFIX}${scope}::`;
    for (let i = localStorage.length - 1; i >= 0; i--) {
      const k = localStorage.key(i);
      if (k?.startsWith(prefix)) localStorage.removeItem(k);
    }
  } catch {
    // Ignore storage errors.
  }
  const db = await openDraftDb();
  if (!db) return;
  const all = await new Promise<StoredProjectDraft[]>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).getAll();
      req.onsuccess = () => resolve(Array.isArray(req.result) ? (req.result as StoredProjectDraft[]) : []);
      req.onerror = () => resolve([]);
    } catch {
      resolve([]);
    }
  });
  const matching = all.filter(
    (d) => d.hostId === scope || d.hostId.startsWith(scope + '::account:') || d.hostId.startsWith(scope + '::window:'),
  );
  if (matching.length === 0) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      for (const item of matching) store.delete(item.key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export function readProjectAutoSavePref(): boolean {
  try {
    const raw = localStorage.getItem(AUTO_SAVE_PREF_KEY);
    return raw === null ? true : raw === '1';
  } catch {
    return true;
  }
}

export function writeProjectAutoSavePref(enabled: boolean): void {
  try {
    localStorage.setItem(AUTO_SAVE_PREF_KEY, enabled ? '1' : '0');
  } catch {
    // Ignore storage errors.
  }
}

// Recovery copies live outside the autosave record. Reuse its scoped fallback
// prefix so host revocation also removes these local copies.
export interface ConflictCopy {
  draft: string;
  baseSha256: string;
  savedAt: number;
}

function recoveryKey(hostId: string, projectId: string, relPath: string) {
  return `${FALLBACK_PREFIX}${hostId || 'local'}::recovery:${JSON.stringify([projectId, relPath])}`;
}

export function readConflictCopies(hostId: string, projectId: string, relPath: string): ConflictCopy[] {
  const raw = localStorage.getItem(recoveryKey(hostId, projectId, relPath));
  if (!raw) return [];
  const records = JSON.parse(raw) as ConflictCopy[];
  if (
    !Array.isArray(records) ||
    !records.every(
      (item) => typeof item.draft === 'string' && typeof item.baseSha256 === 'string' && Number.isFinite(item.savedAt),
    )
  ) {
    throw new Error('INVALID_RECOVERY_COPY');
  }
  return records;
}

/** Storage errors propagate to the caller. A failed write must block reload. */
export function updateConflictCopies(
  hostId: string,
  projectId: string,
  relPath: string,
  change: { add: ConflictCopy } | { remove: ConflictCopy },
) {
  const records = readConflictCopies(hostId, projectId, relPath);
  const next =
    'add' in change
      ? [
          change.add,
          ...records.filter((item) => item.draft !== change.add.draft || item.baseSha256 !== change.add.baseSha256),
        ]
      : records.filter(
          (item) =>
            item.savedAt !== change.remove.savedAt ||
            item.baseSha256 !== change.remove.baseSha256 ||
            item.draft !== change.remove.draft,
        );
  const key = recoveryKey(hostId, projectId, relPath);
  if (next.length) localStorage.setItem(key, JSON.stringify(next));
  else localStorage.removeItem(key);
  return next;
}

/** Move recovery copies only after the host confirms the new path. Each target is durable before its source is removed. */
export function moveConflictCopies(host: string, project: string, from: string, to: string, kind: 'dir' | 'file') {
  if (!from || !to || from === to) return;
  const prefix = FALLBACK_PREFIX + (host || 'local') + '::recovery:';
  const sources: string[] = [];
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (!key?.startsWith(prefix)) continue;
    const scope: unknown = JSON.parse(key.slice(prefix.length));
    if (!Array.isArray(scope) || scope[0] !== project || typeof scope[1] !== 'string') continue;
    const path: string = scope[1];
    if (path === from || (kind === 'dir' && path.startsWith(from + '/'))) sources.push(path);
  }
  for (const path of sources) {
    const dest = to + path.slice(from.length);
    const merged = readConflictCopies(host, project, dest);
    for (const copy of readConflictCopies(host, project, path)) {
      if (!merged.some((row) => row.draft === copy.draft && row.baseSha256 === copy.baseSha256)) merged.push(copy);
    }
    merged.sort((a, b) => b.savedAt - a.savedAt);
    localStorage.setItem(recoveryKey(host, project, dest), JSON.stringify(merged));
    localStorage.removeItem(recoveryKey(host, project, path));
  }
}
