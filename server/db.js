import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const DATA_DIR = path.resolve(process.env.DATA_DIR || './data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const DB_PATH = path.join(DATA_DIR, 'cliphunt.db');
export const sqlite = new DatabaseSync(DB_PATH);

sqlite.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA synchronous = NORMAL;

  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT,
    role TEXT NOT NULL DEFAULT 'user',
    data TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    user_id TEXT,
    created_at INTEGER,
    data TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS clips (
    id TEXT PRIMARY KEY,
    project_id TEXT,
    data TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS uploads (
    id TEXT PRIMARY KEY,
    data TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS brand_prefs (
    key TEXT PRIMARY KEY,
    data TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS wallets (
    user_id TEXT PRIMARY KEY,
    data TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS orders (
    order_id TEXT PRIMARY KEY,
    user_id TEXT,
    status TEXT,
    data TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS processed_payments (
    payment_id TEXT PRIMARY KEY,
    data TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS kv_store (
    key TEXT PRIMARY KEY,
    data TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS feedback (
    id TEXT PRIMARY KEY,
    user_id TEXT,
    status TEXT,
    created_at INTEGER,
    data TEXT NOT NULL
  );
`);

export function getTableMap(table, keyCol = 'id') {
  const rows = sqlite.prepare(`SELECT ${keyCol} AS k, data FROM ${table}`).all();
  const out = {};
  for (const r of rows) {
    try { out[r.k] = JSON.parse(r.data); } catch {}
  }
  return out;
}

export function getTableList(table, orderCol = 'created_at') {
  const rows = sqlite.prepare(`SELECT data FROM ${table} ORDER BY ${orderCol} DESC`).all();
  const out = [];
  for (const r of rows) {
    try { out.push(JSON.parse(r.data)); } catch {}
  }
  return out;
}

export function getKv(key, fallback = null) {
  const row = sqlite.prepare('SELECT data FROM kv_store WHERE key = ?').get(key);
  if (!row) return fallback;
  try { return JSON.parse(row.data); } catch { return fallback; }
}

export function setKv(key, val) {
  sqlite.prepare('INSERT OR REPLACE INTO kv_store (key, data) VALUES (?, ?)').run(key, JSON.stringify(val));
}

export function runInTx(fn) {
  sqlite.exec('BEGIN IMMEDIATE');
  try {
    const res = fn();
    sqlite.exec('COMMIT');
    return res;
  } catch (err) {
    try { sqlite.exec('ROLLBACK'); } catch {}
    throw err;
  }
}

export function syncUsersTable(usersMap) {
  runInTx(() => {
    sqlite.exec('DELETE FROM users');
    const stmt = sqlite.prepare('INSERT INTO users (id, email, role, data) VALUES (?, ?, ?, ?)');
    for (const [id, u] of Object.entries(usersMap || {})) {
      stmt.run(id, u.email || null, u.role || 'user', JSON.stringify(u));
    }
  });
}

export function syncProjectsDb(dbObj) {
  runInTx(() => {
    sqlite.exec('DELETE FROM projects');
    const pStmt = sqlite.prepare('INSERT INTO projects (id, user_id, created_at, data) VALUES (?, ?, ?, ?)');
    for (const [id, p] of Object.entries(dbObj.projects || {})) {
      pStmt.run(id, p.userId || null, Number(p.createdAt) || 0, JSON.stringify(p));
    }

    sqlite.exec('DELETE FROM clips');
    const cStmt = sqlite.prepare('INSERT INTO clips (id, project_id, data) VALUES (?, ?, ?)');
    for (const [id, c] of Object.entries(dbObj.clips || {})) {
      cStmt.run(id, c.projectId || null, JSON.stringify(c));
    }

    sqlite.exec('DELETE FROM uploads');
    const uStmt = sqlite.prepare('INSERT INTO uploads (id, data) VALUES (?, ?)');
    for (const [id, u] of Object.entries(dbObj.uploads || {})) {
      uStmt.run(id, JSON.stringify(u));
    }

    sqlite.exec('DELETE FROM brand_prefs');
    const bStmt = sqlite.prepare('INSERT INTO brand_prefs (key, data) VALUES (?, ?)');
    for (const [k, b] of Object.entries(dbObj.brandPrefs || {})) {
      bStmt.run(k, JSON.stringify(b));
    }
  });
}

export function syncBillingStore(store) {
  runInTx(() => {
    sqlite.exec('DELETE FROM wallets');
    const wStmt = sqlite.prepare('INSERT INTO wallets (user_id, data) VALUES (?, ?)');
    for (const [uid, w] of Object.entries(store.wallets || {})) {
      wStmt.run(uid, JSON.stringify(w));
    }

    sqlite.exec('DELETE FROM orders');
    const oStmt = sqlite.prepare('INSERT INTO orders (order_id, user_id, status, data) VALUES (?, ?, ?, ?)');
    for (const [oid, o] of Object.entries(store.orders || {})) {
      oStmt.run(oid, o.userId || null, o.status || 'created', JSON.stringify(o));
    }

    sqlite.exec('DELETE FROM processed_payments');
    const pStmt = sqlite.prepare('INSERT INTO processed_payments (payment_id, data) VALUES (?, ?)');
    for (const [pid, p] of Object.entries(store.processedPayments || {})) {
      pStmt.run(pid, JSON.stringify(p));
    }

    if (store.catalog) setKv('catalog', store.catalog);
  });
}

export function syncFeedbackTable(items) {
  runInTx(() => {
    sqlite.exec('DELETE FROM feedback');
    const stmt = sqlite.prepare('INSERT INTO feedback (id, user_id, status, created_at, data) VALUES (?, ?, ?, ?, ?)');
    for (const f of items || []) {
      stmt.run(f.id, f.userId || null, f.status || 'new', Number(f.createdAt) || 0, JSON.stringify(f));
    }
  });
}

// One-time automatic migration from existing JSON files into SQLite
function migrateJsonIfNeeded() {
  if (getKv('json_migrated_v1')) return;

  const usersJson = path.join(DATA_DIR, 'users.json');
  if (fs.existsSync(usersJson) && sqlite.prepare('SELECT COUNT(*) AS c FROM users').get().c === 0) {
    try {
      const parsed = JSON.parse(fs.readFileSync(usersJson, 'utf8'));
      if (parsed && typeof parsed === 'object') syncUsersTable(parsed);
    } catch {}
  }

  const dbJson = path.join(DATA_DIR, 'db.json');
  if (fs.existsSync(dbJson) && sqlite.prepare('SELECT COUNT(*) AS c FROM projects').get().c === 0) {
    try {
      const parsed = JSON.parse(fs.readFileSync(dbJson, 'utf8'));
      if (parsed && typeof parsed === 'object') syncProjectsDb(parsed);
    } catch {}
  }

  const creditsJson = path.join(DATA_DIR, 'credits.json');
  if (fs.existsSync(creditsJson) && sqlite.prepare('SELECT COUNT(*) AS c FROM wallets').get().c === 0) {
    try {
      const parsed = JSON.parse(fs.readFileSync(creditsJson, 'utf8'));
      if (parsed && typeof parsed === 'object') syncBillingStore(parsed);
    } catch {}
  }

  const fbJson = path.join(DATA_DIR, 'feedback.json');
  if (fs.existsSync(fbJson) && sqlite.prepare('SELECT COUNT(*) AS c FROM feedback').get().c === 0) {
    try {
      const parsed = JSON.parse(fs.readFileSync(fbJson, 'utf8'));
      if (Array.isArray(parsed?.items)) syncFeedbackTable(parsed.items);
    } catch {}
  }

  setKv('json_migrated_v1', { at: Date.now() });
}

migrateJsonIfNeeded();
process.on('exit', () => {
  try { sqlite.close(); } catch {}
});
