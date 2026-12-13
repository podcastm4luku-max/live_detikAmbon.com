#!/usr/bin/env node
/**
 * Data Seeder & Migrasi MySQL - Live Detik Ambon
 *
 * Penggunaan:
 *   npm run db:migrate      -> Hanya membuat tabel (schema.sql)
 *   npm run db:seed         -> Buat tabel + isi data awal (admin & channel default)
 *   npm run db:seed:local   -> Buat tabel + impor data dari folder lokal data/*.json
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const db = require('./db');

const DATA_DIR = path.join(__dirname, '..', 'data');
const schemaOnly = process.argv.includes('--schema-only');
const fromLocal = process.argv.includes('--from-local');

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return { salt, hash };
}

function readJsonSafe(filePath, fallback) {
  try {
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    }
  } catch (err) {
    console.warn(`[WARN] Gagal membaca ${path.basename(filePath)}:`, err.message);
  }
  return fallback;
}

async function main() {
  const cfg = db.getDbConfig();
  if (!cfg) {
    console.error('[ERROR] Konfigurasi MySQL belum diisi.');
    console.error('Salin .env.example menjadi .env lalu isi DB_HOST, DB_USER, DB_PASSWORD, DB_NAME.');
    process.exit(1);
  }

  console.log(`[SEED] Menghubungkan ke MySQL ${cfg.host}:${cfg.port}/${cfg.database} ...`);

  // Coba buat database otomatis jika belum ada (berjalan di XAMPP/lokal; di cPanel diabaikan jika DB sudah dibuat)
  try {
    const mysql = require('mysql2/promise');
    const adminConn = await mysql.createConnection({
      host: cfg.host,
      port: cfg.port,
      user: cfg.user,
      password: cfg.password
    });
    const safeDbName = String(cfg.database).replace(/[^a-zA-Z0-9_$]/g, '');
    if (safeDbName) {
      await adminConn.query(
        `CREATE DATABASE IF NOT EXISTS \`${safeDbName}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`
      );
    }
    await adminConn.end();
  } catch {
    // Abaikan jika user MySQL cPanel tidak punya izin CREATE DATABASE (DB sudah dibuat lewat panel cPanel)
  }

  const connected = await db.init();
  if (!connected) {
    console.error('[ERROR] Tidak dapat terhubung ke MySQL:', db.getLastError());
    process.exit(1);
  }
  console.log('[SEED] Skema tabel berhasil disiapkan (users, sessions, streams, recordings, restreams).');

  if (schemaOnly) {
    await db.close();
    console.log('[SEED] Selesai (mode --schema-only).');
    return;
  }

  // 1. Seed User Admin
  const existingAuth = await db.loadAuth();
  if (!existingAuth || fromLocal) {
    let authToSave = null;
    if (fromLocal) {
      const localAuth = readJsonSafe(path.join(DATA_DIR, 'auth.json'), null);
      if (localAuth && localAuth.username && localAuth.salt && localAuth.hash) {
        authToSave = localAuth;
      }
    }
    if (!authToSave) {
      const username = process.env.ADMIN_USER || 'admin';
      const password = process.env.ADMIN_PASS || 'DetikAmbon2026!';
      const { salt, hash } = hashPassword(password);
      authToSave = {
        username,
        salt,
        hash,
        isDefaultPassword: !process.env.ADMIN_PASS
      };
    }
    await db.saveAuth(authToSave);
    console.log(`[SEED] Akun admin disiapkan: username="${authToSave.username}"`);
  } else {
    console.log(`[SEED] Akun admin sudah ada ("${existingAuth.username}"), dilewati.`);
  }

  // 2. Seed Streams
  const streamsMap = (await db.loadStreams()) || new Map();
  if (fromLocal) {
    const localStreams = readJsonSafe(path.join(DATA_DIR, 'streams.json'), {});
    for (const [key, info] of Object.entries(localStreams)) {
      streamsMap.set(key, {
        title: info.title || `Channel ${key}`,
        createdAt: info.createdAt || new Date().toISOString()
      });
    }
  }
  if (streamsMap.size === 0) {
    streamsMap.set('ch1-live-2026', {
      title: 'Siaran Langsung Channel 1',
      createdAt: new Date().toISOString()
    });
    streamsMap.set('berita-utama', {
      title: 'Live Berita & Dialog',
      createdAt: new Date().toISOString()
    });
  }
  await db.saveStreams(streamsMap);
  console.log(`[SEED] Total stream tersimpan di MySQL: ${streamsMap.size}`);

  // 3. Jika --from-local, impor juga recordings & restreams lokal
  if (fromLocal) {
    const localRecordings = readJsonSafe(path.join(DATA_DIR, 'recordings.json'), {});
    const existingRecordings = (await db.loadRecordings()) || {};
    const mergedRecordings = { ...existingRecordings, ...localRecordings };
    await db.saveRecordings(mergedRecordings);
    console.log(`[SEED] Total metadata rekaman tersimpan di MySQL: ${Object.keys(mergedRecordings).length}`);

    const localRestreams = readJsonSafe(path.join(DATA_DIR, 'restreams.json'), []);
    if (Array.isArray(localRestreams) && localRestreams.length > 0) {
      await db.saveRestreams(localRestreams);
      console.log(`[SEED] Total tujuan restream tersimpan di MySQL: ${localRestreams.length}`);
    }
  }

  await db.close();
  console.log('[SEED] Proses database & data seeder selesai!');
}

main().catch(async (err) => {
  console.error('[ERROR] Gagal menjalankan seeder:', err);
  await db.close();
  process.exit(1);
});
