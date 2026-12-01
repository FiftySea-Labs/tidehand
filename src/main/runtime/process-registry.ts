import { execFileSync, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { Item, Store } from '../../shared/host';

export type TrackProcess = (kind: 'model' | 'mcp' | 'browser', child: ChildProcess) => void;
type Registered = Item & { pid: number; generation: string; kind: 'model' | 'mcp' | 'browser'; birth?: string };
const table = 'managed_processes';

function birth(pid: number) {
  try {
    return (
      execFileSync('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], {
        encoding: 'utf8',
        timeout: 500,
        stdio: ['ignore', 'pipe', 'ignore'],
        env: { PATH: '/bin:/usr/bin', LC_ALL: 'C' },
      }).trim() || undefined
    );
  } catch {
    return undefined;
  }
}

function groupExists(pid: number) {
  if (!Number.isSafeInteger(pid) || pid < 2 || pid === process.pid) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

export function createProcessRegistry(store: Store) {
  const generation = randomUUID();
  let closed = false;

  const track: TrackProcess = (kind, child) => {
    if (!child.pid || closed) return;
    const pid = child.pid;
    const id = generation + ':' + pid;
    const record: Registered = { id, pid, generation, kind, birth: birth(pid) };
    store.put(table, record);
    child.once('close', () => {
      if (!closed && !groupExists(pid)) store.remove(table, id);
    });
  };

  function blocksRecovery() {
    let pending = false;
    for (const record of store.list<Registered>(table)) {
      if (record.generation === generation) continue;
      if (!groupExists(record.pid)) {
        store.remove(table, record.id);
        continue;
      }
      const currentBirth = record.birth && birth(record.pid);
      if (currentBirth && currentBirth !== record.birth) {
        store.remove(table, record.id);
        continue;
      }
      // The old process group must exit before new automation is dispatched.
      pending = true;
    }
    return pending;
  }

  return {
    track,
    blocksRecovery,
    close() {
      closed = true;
    },
  };
}
