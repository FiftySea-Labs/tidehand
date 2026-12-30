import {
  accessSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  unlinkSync,
} from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { HostError } from '../../../shared/host';
import { sha256Utf8 } from './manifest';

type Created = { path: string; ino: number; dev: number; sha?: string; ctimeMs: number };

/** Scoped to one synchronous creation transaction. Never recursively remove a directory. */
export class ProjectInitialization {
  private readonly created = new Map<string, Created>();
  constructor(private readonly root: string) {
    accessSync(root, constants.W_OK);
    for (const rel of ['.tidehand', '.tidehand/memory', '.tidehand/project.json', '.tidehand/automations.json']) {
      this.check(join(root, rel));
    }
  }
  check(path: string) {
    let cursor = resolve(path);
    if (relative(this.root, cursor).startsWith('..')) throw new HostError('SENSITIVE_PATH_BLOCKED');
    while (cursor !== this.root) {
      const stat = lstatSync(cursor, { throwIfNoEntry: false });
      if (stat?.isSymbolicLink()) throw new HostError('SENSITIVE_PATH_BLOCKED');
      if (!stat && dirname(cursor) === cursor) throw new HostError('SENSITIVE_PATH_BLOCKED');
      cursor = dirname(cursor);
    }
  }
  mkdir(path: string) {
    this.check(path);
    if (existsSync(path)) return;
    this.mkdir(dirname(path));
    mkdirSync(path);
    this.track(path);
  }
  track(path: string, sha?: string) {
    this.check(path);
    const { ino, dev, ctimeMs } = lstatSync(path);
    this.created.set(path, { path, sha, ino, dev, ctimeMs });
  }
  rollback() {
    const retained: string[] = [];
    for (const { path, ino, dev, sha, ctimeMs } of [...this.created.values()].reverse()) {
      try {
        this.check(path);
        const st = lstatSync(path, { throwIfNoEntry: false });
        if (!st) continue;
        if (realpathSync(path) !== path || st.ino !== ino || st.dev !== dev) throw new Error('Replaced');
        if (sha) {
          if (!st.isFile() || st.ctimeMs !== ctimeMs || sha256Utf8(readFileSync(path, 'utf8')) !== sha)
            throw new Error('Changed');
          unlinkSync(path);
        } else rmdirSync(path);
      } catch {
        retained.push(relative(this.root, path));
      }
    }
    return retained;
  }
}
