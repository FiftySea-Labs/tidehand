import type { DatabaseSync } from 'node:sqlite';

export type WorkspaceMigration = string | ((db: DatabaseSync) => void);

export interface MigrationBackupDecision {
  /** True only when every pending migration statement is strictly additive and safe to run without full VACUUM backup. */
  skipBackup: boolean;
  reason: string;
}

/**
 * Strips SQL comments (`-- ...` and `/* ... *\/`) and replaces string/quoted-identifier
 * literals with empty placeholders so keyword and semicolon scanning cannot be fooled
 * by text inside quotes or comments.
 */
function stripCommentsAndLiterals(sql: string): string {
  let out = '';
  let i = 0;
  const n = sql.length;

  while (i < n) {
    const ch = sql[i]!;
    const next = sql[i + 1];

    // Line comment `-- ...`
    if (ch === '-' && next === '-') {
      i += 2;
      while (i < n && sql[i] !== '\n') i += 1;
      out += ' ';
      continue;
    }

    // Block comment `/* ... */`
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < n && !(sql[i] === '*' && sql[i + 1] === '/')) i += 1;
      i = i < n ? i + 2 : n;
      out += ' ';
      continue;
    }

    // Single-quoted string literal `'...'` (escaped via `''`)
    if (ch === "'") {
      i += 1;
      while (i < n) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      out += "''";
      continue;
    }

    // Double-quoted identifier `"..."` (escaped via `""`)
    if (ch === '"') {
      i += 1;
      while (i < n) {
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      out += '""';
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

const ADDITIVE_CREATE_TABLE_RE = /^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?/i;
const ADDITIVE_CREATE_INDEX_RE = /^CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?/i;
const ADDITIVE_ALTER_ADD_COLUMN_RE = /^ALTER\s+TABLE\s+(?:[A-Za-z0-9_."`[\]]+)\s+ADD\s+(?:COLUMN\s+)?/i;

const FORBIDDEN_DESTRUCTIVE_OR_TRIGGER_RE =
  /\b(?:DROP|DELETE|UPDATE|INSERT|REPLACE|RENAME|TRIGGER|VIRTUAL|PRAGMA|VACUUM|ATTACH|DETACH|REINDEX|TEMP|TEMPORARY)\b/i;

function isStrictlyAdditiveStatement(stmt: string): boolean {
  const normalized = stmt.trim().replace(/\s+/g, ' ');
  if (!normalized) return true;
  if (FORBIDDEN_DESTRUCTIVE_OR_TRIGGER_RE.test(normalized)) return false;
  if (ADDITIVE_CREATE_TABLE_RE.test(normalized)) {
    // Reject `CREATE TABLE ... AS SELECT ...` so data-copying CTAS still backs up.
    if (/\bAS\s+SELECT\b/i.test(normalized)) return false;
    return true;
  }
  if (ADDITIVE_CREATE_INDEX_RE.test(normalized)) return true;
  if (ADDITIVE_ALTER_ADD_COLUMN_RE.test(normalized)) return true;
  return false;
}

/**
 * Conservative fail-closed classifier deciding whether a slice of pending SQLite
 * migrations is strictly additive (creating new tables/indexes or adding columns only).
 * Any function migration, trigger/virtual-table DDL, data mutation, or unrecognized
 * SQL falls back to full pre-migration backup (`skipBackup: false`).
 */
export function classifyPendingMigrations(pending: readonly WorkspaceMigration[]): MigrationBackupDecision {
  if (pending.length === 0) {
    return { skipBackup: true, reason: 'no_pending_migrations' };
  }

  let statementCount = 0;
  for (const migration of pending) {
    if (typeof migration !== 'string') {
      return { skipBackup: false, reason: 'function_migration' };
    }
    const stripped = stripCommentsAndLiterals(migration);
    const statements = stripped
      .split(';')
      .map((s) => s.trim())
      .filter(Boolean);
    if (statements.length === 0) {
      return { skipBackup: false, reason: 'empty_sql_migration' };
    }
    for (const stmt of statements) {
      statementCount += 1;
      if (!isStrictlyAdditiveStatement(stmt)) {
        return { skipBackup: false, reason: 'non_additive_statement' };
      }
    }
  }

  return statementCount > 0
    ? { skipBackup: true, reason: 'additive_only_ddl' }
    : { skipBackup: false, reason: 'empty_sql_migration' };
}
