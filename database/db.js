const fs = require('fs');
const path = require('path');

const ROOT_DIR = path.join(__dirname, '..');

function loadDotEnv(envPath = path.join(ROOT_DIR, '.env')) {
  if (!fs.existsSync(envPath)) return;
  try {
    const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq === -1) continue;
      const key = trimmed.slice(0, eq).trim();
      let val = trimmed.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (process.env[key] === undefined) {
        process.env[key] = val;
      }
    }
  } catch (err) {
    console.error('[WARN] Gagal membaca .env:', err.message);
  }
}

loadDotEnv();

function getDbConfig() {
  const host = process.env.DB_HOST || process.env.MYSQL_HOST || '';
  const database = process.env.DB_NAME || process.env.MYSQL_DATABASE || '';
  if (!host || !database) return null;
  return {
    host,
    port: Number(process.env.DB_PORT || process.env.MYSQL_PORT) || 3306,
    user: process.env.DB_USER || process.env.MYSQL_USER || 'root',
    password: process.env.DB_PASSWORD || process.env.MYSQL_PASSWORD || '',
    database,
    charset: 'utf8mb4',
    waitForConnections: true,
    connectionLimit: Number(process.env.DB_POOL_LIMIT) || 5,
    queueLimit: 0
  };
}

let pool = null;
let dbEnabled = false;
let lastError = null;

function isConfigured() {
  return Boolean(getDbConfig());
}

function isEnabled() {
  return dbEnabled && Boolean(pool);
}

function getLastError() {
  return lastError;
}

async function runSchema(conn) {
  const schemaPath = path.join(__dirname, 'schema.sql');
  const rawSql = fs.readFileSync(schemaPath, 'utf8');
  const statements = rawSql
    .split(/;\s*(?:\r?\n|$)/)
    .map((s) => s.replace(/^\s*--.*$/gm, '').trim())
    .filter(Boolean);

  for (const stmt of statements) {
    await conn.query(stmt);
  }
}

async function init() {
  const cfg = getDbConfig();
  if (!cfg) {
    dbEnabled = false;
    return false;
  }

  try {
    const mysql = require('mysql2/promise');
    pool = mysql.createPool(cfg);
    const conn = await pool.getConnection();
    try {
      await conn.ping();
      await runSchema(conn);
    } finally {
      conn.release();
    }
    dbEnabled = true;
    lastError = null;
    console.log(`[DB] Terhubung ke MySQL (${cfg.host}:${cfg.port}/${cfg.database})`);
    return true;
  } catch (err) {
    lastError = err.message;
    dbEnabled = false;
    console.error(`[WARN] Gagal terhubung ke MySQL (${cfg.host}/${cfg.database}), fallback ke JSON lokal:`, err.message);
    return false;
  }
}

async function loadAuth() {
  if (!isEnabled()) return null;
  const [rows] = await pool.query(
    'SELECT username, password_salt, password_hash, is_default_password, updated_at FROM users ORDER BY id ASC LIMIT 1'
  );
  if (!rows.length) return null;
  const row = rows[0];
  return {
    username: row.username,
    salt: row.password_salt,
    hash: row.password_hash,
    isDefaultPassword: Boolean(row.is_default_password),
    updatedAt: row.updated_at ? new Date(row.updated_at).toISOString() : new Date().toISOString()
  };
}

async function saveAuth(authConfig) {
  if (!isEnabled() || !authConfig) return;
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const [rows] = await conn.query('SELECT id FROM users ORDER BY id ASC LIMIT 1');
    if (rows.length > 0) {
      await conn.query(
        'UPDATE users SET username = ?, password_salt = ?, password_hash = ?, is_default_password = ? WHERE id = ?',
        [
          authConfig.username,
          authConfig.salt,
          authConfig.hash,
          authConfig.isDefaultPassword ? 1 : 0,
          rows[0].id
        ]
      );
    } else {
      await conn.query(
        'INSERT INTO users (username, password_salt, password_hash, is_default_password) VALUES (?, ?, ?, ?)',
        [
          authConfig.username,
          authConfig.salt,
          authConfig.hash,
          authConfig.isDefaultPassword ? 1 : 0
        ]
      );
    }
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    console.error('[WARN] Gagal menyimpan users ke MySQL:', err.message);
  } finally {
    conn.release();
  }
}

async function loadSessions() {
  if (!isEnabled()) return null;
  const now = Date.now();
  await pool.query('DELETE FROM sessions WHERE expires_at <= ?', [now]);
  const [rows] = await pool.query('SELECT token, username, expires_at FROM sessions WHERE expires_at > ?', [now]);
  const map = new Map();
  for (const row of rows) {
    map.set(row.token, {
      username: row.username,
      expiresAt: Number(row.expires_at)
    });
  }
  return map;
}

async function saveSessions(activeSessions) {
  if (!isEnabled()) return;
  const conn = await pool.getConnection();
  try {
    const now = Date.now();
    await conn.beginTransaction();
    await conn.query('DELETE FROM sessions');
    for (const [token, sess] of activeSessions.entries()) {
      if (sess && sess.expiresAt > now) {
        await conn.query(
          'INSERT INTO sessions (token, username, expires_at) VALUES (?, ?, ?)',
          [token, sess.username, Number(sess.expiresAt)]
        );
      }
    }
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    console.error('[WARN] Gagal menyimpan sessions ke MySQL:', err.message);
  } finally {
    conn.release();
  }
}

async function loadStreams() {
  if (!isEnabled()) return null;
  const [rows] = await pool.query('SELECT stream_key, title, created_at FROM streams ORDER BY created_at ASC');
  const map = new Map();
  for (const row of rows) {
    map.set(row.stream_key, {
      title: row.title || 'Siaran Tanpa Judul',
      active: false,
      startedAt: null,
      createdAt: row.created_at || new Date().toISOString()
    });
  }
  return map;
}

async function saveStreams(validStreams) {
  if (!isEnabled()) return;
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const keys = [];
    for (const [key, info] of validStreams.entries()) {
      keys.push(key);
      await conn.query(
        'INSERT INTO streams (stream_key, title, created_at) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE title = VALUES(title)',
        [key, info.title || 'Siaran Tanpa Judul', info.createdAt || new Date().toISOString()]
      );
    }
    if (keys.length > 0) {
      await conn.query('DELETE FROM streams WHERE stream_key NOT IN (?)', [keys]);
    } else {
      await conn.query('DELETE FROM streams');
    }
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    console.error('[WARN] Gagal menyimpan streams ke MySQL:', err.message);
  } finally {
    conn.release();
  }
}

async function loadRecordings() {
  if (!isEnabled()) return null;
  const [rows] = await pool.query('SELECT filename, title, stream_key, started_at, finished_at FROM recordings');
  const meta = {};
  for (const row of rows) {
    meta[row.filename] = {
      title: row.title,
      streamKey: row.stream_key,
      startedAt: row.started_at || null,
      finishedAt: row.finished_at || null
    };
  }
  return meta;
}

async function saveRecordings(recordingsMeta) {
  if (!isEnabled()) return;
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const entries = Object.entries(recordingsMeta || {});
    const filenames = [];
    for (const [filename, info] of entries) {
      filenames.push(filename);
      await conn.query(
        `INSERT INTO recordings (filename, title, stream_key, started_at, finished_at)
         VALUES (?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           title = VALUES(title),
           stream_key = VALUES(stream_key),
           started_at = VALUES(started_at),
           finished_at = VALUES(finished_at)`,
        [
          filename,
          info.title || filename,
          info.streamKey || '',
          info.startedAt || null,
          info.finishedAt || null
        ]
      );
    }
    if (filenames.length > 0) {
      await conn.query('DELETE FROM recordings WHERE filename NOT IN (?)', [filenames]);
    } else {
      await conn.query('DELETE FROM recordings');
    }
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    console.error('[WARN] Gagal menyimpan recordings ke MySQL:', err.message);
  } finally {
    conn.release();
  }
}

async function loadRestreams() {
  if (!isEnabled()) return null;
  const [rows] = await pool.query(
    'SELECT id, platform, label, source_key, rtmp_url, stream_key, enabled, created_at FROM restreams ORDER BY created_at ASC'
  );
  return rows.map((row) => ({
    id: row.id,
    platform: row.platform,
    label: row.label,
    sourceKey: row.source_key,
    rtmpUrl: row.rtmp_url,
    streamKey: row.stream_key,
    enabled: Boolean(row.enabled),
    createdAt: row.created_at
  }));
}

async function saveRestreams(restreamTargets) {
  if (!isEnabled()) return;
  const conn = await pool.getConnection();
  try {
    await conn.beginTransaction();
    const ids = [];
    for (const item of restreamTargets || []) {
      ids.push(item.id);
      await conn.query(
        `INSERT INTO restreams (id, platform, label, source_key, rtmp_url, stream_key, enabled, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           platform = VALUES(platform),
           label = VALUES(label),
           source_key = VALUES(source_key),
           rtmp_url = VALUES(rtmp_url),
           stream_key = VALUES(stream_key),
           enabled = VALUES(enabled)`,
        [
          item.id,
          item.platform || 'custom',
          item.label || 'Tujuan Restream',
          item.sourceKey || '*',
          item.rtmpUrl || '',
          item.streamKey || '',
          item.enabled ? 1 : 0,
          item.createdAt || new Date().toISOString()
        ]
      );
    }
    if (ids.length > 0) {
      await conn.query('DELETE FROM restreams WHERE id NOT IN (?)', [ids]);
    } else {
      await conn.query('DELETE FROM restreams');
    }
    await conn.commit();
  } catch (err) {
    await conn.rollback();
    console.error('[WARN] Gagal menyimpan restreams ke MySQL:', err.message);
  } finally {
    conn.release();
  }
}

async function close() {
  if (pool) {
    await pool.end();
    pool = null;
    dbEnabled = false;
  }
}

module.exports = {
  loadDotEnv,
  getDbConfig,
  isConfigured,
  isEnabled,
  getLastError,
  init,
  runSchema,
  loadAuth,
  saveAuth,
  loadSessions,
  saveSessions,
  loadStreams,
  saveStreams,
  loadRecordings,
  saveRecordings,
  loadRestreams,
  saveRestreams,
  close
};
