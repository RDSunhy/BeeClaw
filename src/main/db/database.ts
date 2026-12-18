import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

export type SqliteDatabase = Database.Database;

export function openDatabase(dbPath: string): SqliteDatabase {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  db.pragma('synchronous = NORMAL');
  return db;
}

const activeTransactionDepth = new WeakMap<SqliteDatabase, number>();

/** Runs `fn` inside a synchronous SQLite transaction, supporting nested calls via savepoints. */
export function withTransaction<T>(db: SqliteDatabase, fn: () => T): T {
  const depth = activeTransactionDepth.get(db) ?? 0;
  if (depth > 0) {
    return fn();
  }
  activeTransactionDepth.set(db, depth + 1);
  try {
    return db.transaction(fn)();
  } finally {
    activeTransactionDepth.set(db, depth);
  }
}
