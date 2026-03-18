import Database from 'better-sqlite3-multiple-ciphers';
import path from 'path';
import fs from 'fs';
import type { PermitRequest, PermitRequestView } from './types.js';

const DB_PATH = process.env.DB_PATH || './data/permit.db';
let db: Database.Database | null = null;

export function getDb(): Database.Database {
  if (!db) throw new Error('Database not initialized. Call initDb() first.');
  return db;
}

export function initDb(): void {
  if (db) { db.close(); db = null; }
  const dir = path.dirname(DB_PATH);
  fs.mkdirSync(dir, { recursive: true });

  db = new Database(DB_PATH);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');

  db.exec(`
    CREATE TABLE IF NOT EXISTS requests (
      id            TEXT PRIMARY KEY,
      session_id    TEXT,
      session_name  TEXT,
      container_ip  TEXT NOT NULL,
      service_name  TEXT NOT NULL,
      upstream_url  TEXT NOT NULL,
      description   TEXT,
      required_headers TEXT NOT NULL DEFAULT '[]',
      status        TEXT NOT NULL DEFAULT 'pending'
                    CHECK(status IN ('pending', 'approved', 'denied')),
      assigned_port INTEGER,
      denied_reason TEXT,
      created_at    TEXT NOT NULL DEFAULT (datetime('now')),
      resolved_at   TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_requests_status ON requests(status);
    CREATE INDEX IF NOT EXISTS idx_requests_session_id ON requests(session_id);
  `);

  console.log(`Permit DB initialized: ${DB_PATH}`);
}

function parse(row: PermitRequest): PermitRequestView {
  return {
    ...row,
    required_headers: JSON.parse(row.required_headers || '[]'),
  };
}

export function createRequest(data: {
  id: string;
  container_ip: string;
  session_id: string | null;
  session_name: string | null;
  service_name: string;
  upstream_url: string;
  description?: string;
  required_headers: import('./types.js').HeaderSpec[];
}): PermitRequestView {
  getDb().prepare(`
    INSERT INTO requests (id, container_ip, session_id, session_name, service_name, upstream_url, description, required_headers)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    data.id,
    data.container_ip,
    data.session_id,
    data.session_name,
    data.service_name,
    data.upstream_url,
    data.description ?? null,
    JSON.stringify(data.required_headers),
  );
  return getRequest(data.id)!;
}

export function getRequest(id: string): PermitRequestView | undefined {
  const row = getDb().prepare('SELECT * FROM requests WHERE id = ?').get(id) as PermitRequest | undefined;
  return row ? parse(row) : undefined;
}

export function listRequests(status?: string): PermitRequestView[] {
  const db = getDb();
  const rows = status
    ? db.prepare('SELECT * FROM requests WHERE status = ? ORDER BY created_at DESC').all(status) as PermitRequest[]
    : db.prepare('SELECT * FROM requests ORDER BY created_at DESC').all() as PermitRequest[];
  return rows.map(parse);
}

export function approveRequest(id: string, assignedPort: number): void {
  getDb().prepare(`
    UPDATE requests
    SET status = 'approved', assigned_port = ?, resolved_at = datetime('now')
    WHERE id = ?
  `).run(assignedPort, id);
}

export function denyRequest(id: string, reason?: string): void {
  getDb().prepare(`
    UPDATE requests
    SET status = 'denied', denied_reason = ?, resolved_at = datetime('now')
    WHERE id = ?
  `).run(reason ?? null, id);
}
