// SQLite storage (spec 8.1). One file at DB_PATH.
import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export type DB = Database.Database;

export function openDb(path: string): DB {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS rooms (
      code TEXT PRIMARY KEY, pair_secret TEXT NOT NULL, game_pubkey TEXT, created_at INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'open'
    );
    CREATE TABLE IF NOT EXISTS helpers (
      id TEXT PRIMARY KEY, room_code TEXT NOT NULL, display_name TEXT NOT NULL,
      helper_pubkey TEXT NOT NULL, token TEXT NOT NULL UNIQUE, kind TEXT NOT NULL, caps_json TEXT,
      paused INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS dispatches (
      id INTEGER PRIMARY KEY AUTOINCREMENT, json TEXT NOT NULL, source TEXT NOT NULL, created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS pause_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT, helper_id TEXT NOT NULL, reason TEXT, created_at INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending'
    );
    CREATE TABLE IF NOT EXISTS job_log (
      job_id TEXT, type TEXT, helper_id TEXT, ok INTEGER, compute_ms REAL, latency_ms REAL, created_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_job_log_created ON job_log(created_at);
  `);
  // Databases created before payments were removed have helpers.wallet NOT NULL, which would reject new inserts.
  const helperCols = db.prepare('PRAGMA table_info(helpers)').all() as { name: string }[];
  if (helperCols.some((c) => c.name === 'wallet')) db.exec('ALTER TABLE helpers DROP COLUMN wallet');
  return db;
}

export interface RoomRow {
  code: string; pair_secret: string; game_pubkey: string | null; created_at: number; status: string;
}
export interface HelperRow {
  id: string; room_code: string; display_name: string; helper_pubkey: string; token: string;
  kind: 'laptop' | 'phone'; caps_json: string | null; paused: number; created_at: number;
}
