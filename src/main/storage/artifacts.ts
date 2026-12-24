import { createHash, randomUUID } from 'node:crypto';
import {
  constants,
  fstatSync,
  readFileSync,
  closeSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
  mkdirSync,
  fsyncSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { HostError, type Item, type ObjectRef, type Run, type Store } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';

export type ArtifactRecord = Item & {
  runId: string;
  name: string;
  bytes: number;
  sha256: string;
  createdAt?: number;
  mimeType?: string;
  owner?: ObjectRef;
};
const digest = (content: Buffer) => createHash('sha256').update(content).digest('hex');

export function createArtifacts(root: string, store: Store) {
  const directory = join(root, 'artifacts');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  for (const name of readdirSync(directory)) {
    if (
      /^\.[0-9a-f-]{36}\.tmp$/.test(name) ||
      (/^[0-9a-f-]{36}$/.test(name) && !store.get(STORE_TABLES.artifacts, name))
    ) {
      rmSync(join(directory, name), { force: true });
    }
  }
  return {
    publish(runId: string, name: string, content: Buffer, meta?: { mimeType?: string; owner?: ObjectRef }) {
      const id = randomUUID();
      const destination = join(directory, id);
      const temporary = join(directory, `.${id}.tmp`);
      const file = openSync(temporary, 'wx', 0o600);
      try {
        writeFileSync(file, content);
        fsyncSync(file);
      } finally {
        closeSync(file);
      }
      renameSync(temporary, destination);
      const folder = openSync(dirname(destination), constants.O_RDONLY);
      try {
        fsyncSync(folder);
      } finally {
        closeSync(folder);
      }
      const run = store.get<Run>(STORE_TABLES.runs, runId);
      const owner = meta?.owner ?? run?.request.executor;
      return store.put<ArtifactRecord>(STORE_TABLES.artifacts, {
        id,
        runId,
        name,
        bytes: content.length,
        sha256: digest(content),
        createdAt: Date.now(),
        ...(meta?.mimeType ? { mimeType: meta.mimeType } : {}),
        ...(owner ? { owner } : {}),
      });
    },
    filePath(id: string): string | undefined {
      if (!/^[0-9a-f-]{36}$/.test(id)) return undefined;
      return join(directory, id);
    },
    read(id: string, runId: string) {
      const artifact = store.get<ArtifactRecord>(STORE_TABLES.artifacts, id);
      if (!artifact || artifact.runId !== runId || !/^[0-9a-f-]{36}$/.test(id)) throw new HostError('NOT_FOUND');
      let file: number | undefined;
      try {
        file = openSync(join(directory, id), constants.O_RDONLY | constants.O_NOFOLLOW);
        const stat = fstatSync(file);
        if (!stat.isFile() || stat.size !== artifact.bytes) throw new HostError('ARTIFACT_CHANGED');
        const bytes = readFileSync(file);
        if (digest(bytes) !== artifact.sha256) throw new HostError('ARTIFACT_CHANGED');
        return { artifact, bytes };
      } catch (error) {
        if (error instanceof HostError) throw error;
        throw new HostError('ARTIFACT_UNAVAILABLE');
      } finally {
        if (file !== undefined) closeSync(file);
      }
    },
  };
}
