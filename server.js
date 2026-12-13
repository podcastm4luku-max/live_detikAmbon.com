const express = require('express');
const NodeMediaServer = require('node-media-server');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { execSync, spawn, spawnSync } = require('child_process');
const db = require('./database/db');

const app = express();
app.set('trust proxy', 1);
app.use(express.json());

const WEB_PORT = Number(process.env.PORT || process.env.WEB_PORT) || 3000;
const RTMP_PORT = Number(process.env.RTMP_PORT) || 1935;
const HTTP_MEDIA_PORT = Number(process.env.HTTP_MEDIA_PORT) || 8000;
const CPANEL_MODE = process.env.CPANEL_MODE === 'true';
const ENABLE_MEDIA_SERVER = !CPANEL_MODE && process.env.ENABLE_MEDIA_SERVER !== 'false';
const MEDIA_PUBLIC_URL = String(process.env.MEDIA_PUBLIC_URL || '').trim().replace(/\/+$/, '');
const BRIDGE_TARGET_URL = String(process.env.BRIDGE_TARGET_URL || '').trim().replace(/\/+$/, '');
const MEDIA_BRIDGE_SECRET = String(process.env.MEDIA_BRIDGE_SECRET || '').trim();
const BRIDGE_TTL_MS = 18000; // 18 detik tanpa heartbeat -> otomatis offline

const remoteBridgeState = {
  lastHeartbeatAt: 0,
  mediaBaseUrl: '',
  activeStreams: new Map(), // lowerKey -> { key, app, publishKey, title, startedAt }
  recordings: [],
  restreamStatuses: {} // destId -> { status, lastError, sourceKey }
};

function isRemoteBridgeFresh() {
  return remoteBridgeState.lastHeartbeatAt > 0 && (Date.now() - remoteBridgeState.lastHeartbeatAt) < BRIDGE_TTL_MS;
}

function verifyBridgeSecret(req) {
  if (!MEDIA_BRIDGE_SECRET) return false;
  const provided = String(req.get('x-bridge-secret') || '');
  const expectedBuf = Buffer.from(MEDIA_BRIDGE_SECRET, 'utf8');
  const providedBuf = Buffer.from(provided, 'utf8');
  return expectedBuf.length === providedBuf.length && crypto.timingSafeEqual(expectedBuf, providedBuf);
}

function signBridgeDownload(filename, exp) {
  return crypto
    .createHmac('sha256', MEDIA_BRIDGE_SECRET)
    .update(`${filename}:${exp}`)
    .digest('hex');
}

function verifyBridgeDownload(filename, exp, sig) {
  if (!MEDIA_BRIDGE_SECRET || !exp || !sig) return false;
  const expNum = Number(exp);
  if (!Number.isFinite(expNum) || Date.now() > expNum) return false;
  const expected = Buffer.from(signBridgeDownload(filename, expNum), 'utf8');
  const provided = Buffer.from(String(sig), 'utf8');
  return expected.length === provided.length && crypto.timingSafeEqual(expected, provided);
}

function getRemoteStreamStatus(key) {
  if (!isRemoteBridgeFresh()) return null;
  return remoteBridgeState.activeStreams.get(String(key || '').toLowerCase()) || null;
}

const DATA_DIR = path.join(__dirname, 'data');
const STREAMS_FILE = path.join(DATA_DIR, 'streams.json');
const RECORDINGS_META_FILE = path.join(DATA_DIR, 'recordings.json');
const RESTREAMS_FILE = path.join(DATA_DIR, 'restreams.json');
const AUTH_FILE = path.join(DATA_DIR, 'auth.json');
const SESSIONS_FILE = path.join(DATA_DIR, 'sessions.json');
const THUMBNAILS_DIR = path.join(DATA_DIR, 'thumbnails');
const MEDIA_ROOT = path.join(__dirname, 'media');
const RECORDINGS_DIR = path.join(__dirname, 'recordings');

// Pastikan working directory berada di folder proyek agar mediaroot relatif ('./media')
// aman untuk FFmpeg tee muxer di Windows (menghindari backslash/spasi/colon path absolut)
process.chdir(__dirname);

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(THUMBNAILS_DIR, { recursive: true });
fs.mkdirSync(MEDIA_ROOT, { recursive: true });
fs.mkdirSync(RECORDINGS_DIR, { recursive: true });

// =========================================================================
// AUTENTIKASI & KEAMANAN AKUN LIVE DETIK AMBON
// =========================================================================
const SESSION_COOKIE_NAME = 'live_detikambon_sid';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 hari
const MAX_LOGIN_ATTEMPTS = 5;
const LOGIN_LOCK_MS = 10 * 60 * 1000; // kunci 10 menit jika 5x salah

const activeSessions = new Map(); // token -> { username, expiresAt }
const loginAttempts = new Map(); // ip -> { count, lockedUntil }

function saveSessions() {
  try {
    const now = Date.now();
    const obj = {};
    for (const [token, sess] of activeSessions.entries()) {
      if (sess && sess.expiresAt > now) {
        obj[token] = { username: sess.username, expiresAt: sess.expiresAt };
      } else {
        activeSessions.delete(token);
      }
    }
    const tmpFile = `${SESSIONS_FILE}.tmp`;
    fs.writeFileSync(tmpFile, JSON.stringify(obj, null, 2), 'utf8');
    fs.renameSync(tmpFile, SESSIONS_FILE);
  } catch (err) {
    console.error('[WARN] Gagal menyimpan data/sessions.json:', err.message);
  }
  if (db.isEnabled()) {
    db.saveSessions(activeSessions).catch(() => {});
  }
}

function loadSessions() {
  try {
    if (!fs.existsSync(SESSIONS_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(SESSIONS_FILE, 'utf8'));
    if (!raw || typeof raw !== 'object') return;
    const now = Date.now();
    let pruned = false;
    for (const [token, sess] of Object.entries(raw)) {
      if (sess && typeof sess.username === 'string' && Number(sess.expiresAt) > now) {
        activeSessions.set(token, {
          username: sess.username,
          expiresAt: Number(sess.expiresAt)
        });
      } else {
        pruned = true;
      }
    }
    if (pruned) saveSessions();
  } catch (err) {
    console.error('[WARN] Gagal membaca data/sessions.json:', err.message);
  }
}

loadSessions();

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return { salt, hash };
}

function verifyPassword(password, salt, expectedHash) {
  try {
    const actual = crypto.scryptSync(String(password), salt, 64);
    const expected = Buffer.from(expectedHash, 'hex');
    if (actual.length !== expected.length) return false;
    return crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

function loadOrCreateAuthConfig() {
  try {
    if (fs.existsSync(AUTH_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(AUTH_FILE, 'utf8'));
      if (parsed && parsed.username && parsed.salt && parsed.hash) {
        return parsed;
      }
    }
  } catch (err) {
    console.error('[WARN] Gagal membaca data/auth.json, membuat ulang default:', err.message);
  }

  const defaultUser = process.env.ADMIN_USER || 'admin';
  const defaultPass = process.env.ADMIN_PASS || 'DetikAmbon2026!';
  const { salt, hash } = hashPassword(defaultPass);
  const cfg = {
    username: defaultUser,
    salt,
    hash,
    isDefaultPassword: !process.env.ADMIN_PASS,
    updatedAt: new Date().toISOString()
  };
  fs.writeFileSync(AUTH_FILE, JSON.stringify(cfg, null, 2), 'utf8');
  return cfg;
}

let authConfig = loadOrCreateAuthConfig();

function parseCookies(req) {
  const header = req.headers.cookie || '';
  const cookies = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    const v = decodeURIComponent(part.slice(idx + 1).trim());
    cookies[k] = v;
  }
  return cookies;
}

function getAuthenticatedSession(req) {
  const cookies = parseCookies(req);
  const token = cookies[SESSION_COOKIE_NAME];
  if (!token) return null;
  const sess = activeSessions.get(token);
  if (!sess) return null;
  if (Date.now() > sess.expiresAt) {
    activeSessions.delete(token);
    saveSessions();
    return null;
  }
  return { token, ...sess };
}

function isRequestSecure(req) {
  const forwardedProto = req.get('x-forwarded-proto');
  const proto = forwardedProto ? forwardedProto.split(',')[0].trim() : req.protocol;
  return proto === 'https';
}

function setSessionCookie(req, res, token) {
  const attrs = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`
  ];
  if (isRequestSecure(req)) attrs.push('Secure');
  res.setHeader('Set-Cookie', attrs.join('; '));
}

function clearSessionCookie(req, res) {
  const attrs = [
    `${SESSION_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0'
  ];
  if (isRequestSecure(req)) attrs.push('Secure');
  res.setHeader('Set-Cookie', attrs.join('; '));
}

function requireAdmin(req, res, next) {
  const sess = getAuthenticatedSession(req);
  if (!sess) {
    return res.status(401).json({ error: 'Silakan login terlebih dahulu ke akun Live Detik Ambon.' });
  }
  req.admin = sess;
  next();
}

// Lindungi halaman Live Studio (/) dan /index.html agar wajib login
app.get(['/', '/index.html'], (req, res) => {
  const sess = getAuthenticatedSession(req);
  if (!sess) {
    return res.redirect('/login');
  }
  res.setHeader('Cache-Control', 'no-store');
  return res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

app.get('/login', (req, res) => {
  const sess = getAuthenticatedSession(req);
  if (sess) {
    return res.redirect('/');
  }
  res.setHeader('Cache-Control', 'no-store');
  return res.sendFile(path.join(__dirname, 'public', 'login.html'));
});

app.get('/login.html', (req, res) => {
  const sess = getAuthenticatedSession(req);
  if (sess) {
    return res.redirect('/');
  }
  return res.redirect('/login');
});

function slugifyTitle(title) {
  return String(title || 'siaran')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'siaran';
}

function buildWatchStreamUrl(streamKey, title) {
  return `/watch.html?stream=${encodeURIComponent(streamKey)}&judul=${encodeURIComponent(slugifyTitle(title))}`;
}

function buildWatchVideoUrl(filename, title) {
  return `/watch.html?video=${encodeURIComponent(filename)}&judul=${encodeURIComponent(slugifyTitle(title))}`;
}

function escapeMetaAttr(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function ensureDefaultThumbnail() {
  const defPath = path.join(THUMBNAILS_DIR, 'default.jpg');
  if (fs.existsSync(defPath) && fs.statSync(defPath).size > 500) return defPath;
  try {
    spawnSync(
      ffmpegPath,
      ['-y', '-f', 'lavfi', '-i', 'color=c=#0f172a:s=1200x630:d=1', '-frames:v', '1', '-q:v', '5', defPath],
      { stdio: 'ignore', timeout: 5000 }
    );
  } catch {}
  return defPath;
}

function generateVideoThumbnail(sourceFile, outJpgPath, seekSec = 2) {
  const tryGrab = (ss) => {
    const args = ['-y'];
    if (ss > 0) args.push('-ss', String(ss));
    args.push(
      '-i', sourceFile,
      '-frames:v', '1',
      '-vf', 'scale=1200:630:force_original_aspect_ratio=increase,crop=1200:630',
      '-q:v', '5',
      outJpgPath
    );
    const r = spawnSync(ffmpegPath, args, { stdio: 'ignore', timeout: 7000 });
    return r.status === 0 && fs.existsSync(outJpgPath) && fs.statSync(outJpgPath).size > 500;
  };
  return tryGrab(seekSec) || (seekSec > 0 && tryGrab(0));
}

function serveVideoThumbnail(req, res, rawName) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  const base = path.basename(rawName || '').replace(/\.mp4$/i, '');
  const filename = `${base}.mp4`;
  if (!isSafeRecordingFilename(filename)) {
    return res.sendFile(ensureDefaultThumbnail());
  }
  const mp4Path = path.join(RECORDINGS_DIR, filename);
  if (!fs.existsSync(mp4Path)) {
    if (CPANEL_MODE && (MEDIA_PUBLIC_URL || (isRemoteBridgeFresh() && remoteBridgeState.mediaBaseUrl))) {
      const mediaOrigin = getMediaOriginFromRequest(req);
      return res.redirect(302, `${mediaOrigin}/thumb/v/${encodeURIComponent(base)}.jpg`);
    }
    return res.sendFile(ensureDefaultThumbnail());
  }
  const jpgPath = path.join(THUMBNAILS_DIR, `${base}_og.jpg`);
  if (!fs.existsSync(jpgPath) || fs.statSync(jpgPath).size <= 500) {
    generateVideoThumbnail(mp4Path, jpgPath, 2);
  }
  res.setHeader('Content-Type', 'image/jpeg');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  if (fs.existsSync(jpgPath) && fs.statSync(jpgPath).size > 500) {
    return res.sendFile(jpgPath);
  }
  return res.sendFile(ensureDefaultThumbnail());
}

function serveStreamThumbnail(req, res, rawKeyInput) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  const rawKey = path.basename(rawKeyInput || '');
  const matchedKey = findRegisteredKey(rawKey) || rawKey;
  if (CPANEL_MODE && (MEDIA_PUBLIC_URL || (isRemoteBridgeFresh() && remoteBridgeState.mediaBaseUrl))) {
    const mediaOrigin = getMediaOriginFromRequest(req);
    return res.redirect(302, `${mediaOrigin}/thumb/s/${encodeURIComponent(matchedKey)}.jpg`);
  }
  const info = validStreams.get(matchedKey);

  res.setHeader('Content-Type', 'image/jpeg');

  if (info && info.active) {
    const appName = info.app || 'live';
    const mediaKey = info.publishKey || matchedKey;
    const hlsDir = path.join(MEDIA_ROOT, appName, mediaKey);
    const liveJpg = path.join(THUMBNAILS_DIR, `live_${matchedKey.replace(/[^a-zA-Z0-9._-]/g, '_')}_og.jpg`);

    const isFresh =
      fs.existsSync(liveJpg) &&
      fs.statSync(liveJpg).size > 500 &&
      Date.now() - fs.statSync(liveJpg).mtimeMs < 15000;

    if (!isFresh && fs.existsSync(hlsDir)) {
      try {
        const tsFiles = fs
          .readdirSync(hlsDir)
          .filter((f) => f.endsWith('.ts'))
          .map((f) => ({ f, t: fs.statSync(path.join(hlsDir, f)).mtimeMs }))
          .sort((a, b) => b.t - a.t);
        if (tsFiles.length) {
          generateVideoThumbnail(path.join(hlsDir, tsFiles[0].f), liveJpg, 0);
        }
      } catch {}
    }

    res.setHeader('Cache-Control', 'public, max-age=15');
    if (fs.existsSync(liveJpg) && fs.statSync(liveJpg).size > 500) {
      return res.sendFile(liveJpg);
    }
  }

  const latestRec = getLatestRecordingForStream(matchedKey);
  if (latestRec) {
    return serveVideoThumbnail(req, res, latestRec.filename);
  }

  res.setHeader('Cache-Control', 'public, max-age=60');
  return res.sendFile(ensureDefaultThumbnail());
}

// URL thumbnail bersih (tanpa ekstensi ganda .mp4.jpg) untuk kompatibilitas penuh WhatsApp & Facebook
app.get('/thumb/v/:base.jpg', (req, res) => serveVideoThumbnail(req, res, req.params.base));
app.get('/thumb/s/:key.jpg', (req, res) => serveStreamThumbnail(req, res, req.params.key));

// Alias kompatibilitas untuk route thumbnail lama
app.get('/api/thumbnails/video/:filename.jpg', (req, res) => serveVideoThumbnail(req, res, req.params.filename));
app.get('/api/thumbnails/stream/:key.jpg', (req, res) => serveStreamThumbnail(req, res, req.params.key));

// Halaman tonton dinamis dengan Open Graph optimal untuk preview gambar di WhatsApp, Facebook, & Telegram
app.get('/watch.html', (req, res) => {
  const origin = getOriginFromRequest(req);
  const mediaOrigin = getMediaOriginFromRequest(req);
  const fullUrl = `${origin}${req.originalUrl}`;
  const videoParam = req.query.video ? path.basename(String(req.query.video)) : '';
  const streamParam = req.query.stream ? String(req.query.stream).trim() : '';

  let pageTitle = 'Siaran Langsung - Live Detik Ambon';
  let ogTitle = 'Siaran Langsung — Live Detik Ambon';
  let ogDesc = 'Tonton siaran langsung secara real-time di Live Detik Ambon.';
  let ogImage = `${mediaOrigin}/thumb/s/${encodeURIComponent(streamParam || 'ch1-live-2026')}.jpg`;

  if (videoParam && isSafeRecordingFilename(videoParam)) {
    const remoteRec = isRemoteBridgeFresh()
      ? remoteBridgeState.recordings.find((r) => r.filename === videoParam)
      : null;
    const meta = recordingsMeta[videoParam] || {};
    const baseName = videoParam.replace(/\.mp4$/i, '');
    const parts = baseName.split('__');
    const recTitle = (remoteRec && remoteRec.title) || meta.title || `Rekaman (${parts[1] || 'Siaran'})`;
    pageTitle = `${recTitle} - Live Detik Ambon`;
    ogTitle = `▶ ${recTitle} — Live Detik Ambon`;
    ogDesc = `Judul: ${recTitle} | File: ${videoParam} — Klik untuk langsung menonton video.`;
    ogImage = `${mediaOrigin}/thumb/v/${encodeURIComponent(baseName)}.jpg`;
  } else {
    const key = streamParam || 'ch1-live-2026';
    const matchedKey = findRegisteredKey(key) || key;
    const info = validStreams.get(matchedKey);
    const remote = getRemoteStreamStatus(matchedKey);
    const latestRec =
      getLatestRecordingForStream(matchedKey) ||
      (isRemoteBridgeFresh()
        ? remoteBridgeState.recordings.find(
            (r) => !r.recording && !r.processing && String(r.streamKey || '').toLowerCase() === matchedKey.toLowerCase()
          )
        : null);
    const chTitle = (info && info.title) || (remote && remote.title) || `Siaran (${matchedKey})`;

    if ((info && info.active) || remote) {
      pageTitle = `LIVE: ${chTitle} - Live Detik Ambon`;
      ogTitle = `🔴 LIVE: ${chTitle} — Live Detik Ambon`;
      ogDesc = `Sedang LIVE sekarang: ${chTitle} — Klik untuk langsung menonton siaran langsung!`;
      ogImage = `${mediaOrigin}/thumb/s/${encodeURIComponent(matchedKey)}.jpg?v=${Math.floor(Date.now() / 15000)}`;
    } else if (latestRec) {
      const baseName = latestRec.filename.replace(/\.mp4$/i, '');
      pageTitle = `${chTitle} (Tayangan Ulang) - Live Detik Ambon`;
      ogTitle = `▶ ${chTitle} — Tayangan Ulang | Live Detik Ambon`;
      ogDesc = `Judul: ${chTitle} | File: ${latestRec.filename} — Klik untuk langsung menonton video.`;
      ogImage = `${mediaOrigin}/thumb/v/${encodeURIComponent(baseName)}.jpg`;
    } else {
      pageTitle = `${chTitle} - Live Detik Ambon`;
      ogTitle = `${chTitle} — Live Detik Ambon`;
      ogDesc = `Channel: ${chTitle} — Live Detik Ambon.`;
      ogImage = `${mediaOrigin}/thumb/s/${encodeURIComponent(matchedKey)}.jpg`;
    }
  }

  let html = fs.readFileSync(path.join(__dirname, 'public', 'watch.html'), 'utf8');
  const ogBlock = [
    `<title>${escapeMetaAttr(pageTitle)}</title>`,
    `  <meta name="description" content="${escapeMetaAttr(ogDesc)}" />`,
    `  <meta property="og:site_name" content="Live Detik Ambon" />`,
    `  <meta property="og:type" content="website" />`,
    `  <meta property="og:url" content="${escapeMetaAttr(fullUrl)}" />`,
    `  <meta property="og:title" content="${escapeMetaAttr(ogTitle)}" />`,
    `  <meta property="og:description" content="${escapeMetaAttr(ogDesc)}" />`,
    `  <meta property="og:image" content="${escapeMetaAttr(ogImage)}" />`,
    `  <meta property="og:image:secure_url" content="${escapeMetaAttr(ogImage)}" />`,
    `  <meta property="og:image:type" content="image/jpeg" />`,
    `  <meta property="og:image:width" content="1200" />`,
    `  <meta property="og:image:height" content="630" />`,
    `  <meta property="og:image:alt" content="${escapeMetaAttr(ogTitle)}" />`,
    `  <link rel="image_src" href="${escapeMetaAttr(ogImage)}" />`,
    `  <meta name="twitter:card" content="summary_large_image" />`,
    `  <meta name="twitter:title" content="${escapeMetaAttr(ogTitle)}" />`,
    `  <meta name="twitter:description" content="${escapeMetaAttr(ogDesc)}" />`,
    `  <meta name="twitter:image" content="${escapeMetaAttr(ogImage)}" />`
  ].join('\n');

  html = html.replace(
    /<meta property="og:type"[\s\S]*?<title>[\s\S]*?<\/title>/i,
    ogBlock
  );

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.send(html);
});

// File statis publik lainnya — index: false agar '/' selalu lewat guard login
app.use(express.static(path.join(__dirname, 'public'), { index: false }));

// API Login Akun Live Detik Ambon
app.post('/api/auth/login', (req, res) => {
  const clientIp = req.ip || 'unknown';
  const now = Date.now();
  const attempt = loginAttempts.get(clientIp);
  if (attempt && attempt.lockedUntil && now < attempt.lockedUntil) {
    const minsLeft = Math.ceil((attempt.lockedUntil - now) / 60000);
    return res.status(429).json({
      error: `Terlalu banyak percobaan login gagal. Coba lagi dalam ${minsLeft} menit.`
    });
  }

  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '');

  const userMatch = username.toLowerCase() === authConfig.username.toLowerCase();
  const passMatch = verifyPassword(password, authConfig.salt, authConfig.hash);

  if (!userMatch || !passMatch) {
    const prevCount = attempt && (!attempt.lockedUntil || now >= attempt.lockedUntil) ? attempt.count : 0;
    const nextCount = prevCount + 1;
    const lockedUntil = nextCount >= MAX_LOGIN_ATTEMPTS ? now + LOGIN_LOCK_MS : null;
    loginAttempts.set(clientIp, { count: nextCount, lockedUntil });
    const remaining = Math.max(0, MAX_LOGIN_ATTEMPTS - nextCount);
    return res.status(401).json({
      error: remaining > 0
        ? `Username atau password salah. Sisa percobaan: ${remaining}×.`
        : 'Terlalu banyak percobaan gagal. Akun dikunci sementara 10 menit.'
    });
  }

  loginAttempts.delete(clientIp);
  const token = crypto.randomBytes(32).toString('hex');
  activeSessions.set(token, {
    username: authConfig.username,
    expiresAt: now + SESSION_TTL_MS
  });
  saveSessions();
  setSessionCookie(req, res, token);
  res.json({
    authenticated: true,
    username: authConfig.username,
    isDefaultPassword: !!authConfig.isDefaultPassword
  });
});

// API Logout
app.post('/api/auth/logout', (req, res) => {
  const sess = getAuthenticatedSession(req);
  if (sess) {
    activeSessions.delete(sess.token);
    saveSessions();
  }
  clearSessionCookie(req, res);
  res.json({ loggedOut: true });
});

// API cek status sesi login saat ini
app.get('/api/auth/me', (req, res) => {
  const sess = getAuthenticatedSession(req);
  if (!sess) {
    return res.json({ authenticated: false });
  }
  res.json({
    authenticated: true,
    username: sess.username,
    isDefaultPassword: !!authConfig.isDefaultPassword
  });
});

// API ganti username / password akun Live Detik Ambon
app.post('/api/auth/change-password', requireAdmin, (req, res) => {
  const currentPassword = String(req.body.currentPassword || '');
  const newUsername = String(req.body.newUsername || authConfig.username).trim();
  const newPassword = String(req.body.newPassword || '');

  if (!verifyPassword(currentPassword, authConfig.salt, authConfig.hash)) {
    return res.status(400).json({ error: 'Password saat ini salah.' });
  }
  if (!/^[a-zA-Z0-9._-]{3,32}$/.test(newUsername)) {
    return res.status(400).json({ error: 'Username harus 3-32 karakter (huruf, angka, titik, -, _).' });
  }
  if (newPassword.length < 6) {
    return res.status(400).json({ error: 'Password baru minimal 6 karakter.' });
  }

  const { salt, hash } = hashPassword(newPassword);
  authConfig = {
    username: newUsername,
    salt,
    hash,
    isDefaultPassword: false,
    updatedAt: new Date().toISOString()
  };
  fs.writeFileSync(AUTH_FILE, JSON.stringify(authConfig, null, 2), 'utf8');
  if (db.isEnabled()) {
    db.saveAuth(authConfig).catch(() => {});
  }

  // Putus sesi lain selain sesi admin saat ini agar lebih aman
  for (const token of Array.from(activeSessions.keys())) {
    if (token !== req.admin.token) activeSessions.delete(token);
  }
  activeSessions.set(req.admin.token, {
    username: authConfig.username,
    expiresAt: Date.now() + SESSION_TTL_MS
  });
  saveSessions();

  res.json({ updated: true, username: authConfig.username });
});

// Sajikan file rekaman MP4 dengan dukungan Range Request & tanpa batas timeout untuk file besar
app.use('/recordings', (req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  req.setTimeout(0);
  res.setTimeout(0);
  next();
}, express.static(RECORDINGS_DIR));

// Sajikan file HLS (.m3u8 & .ts) langsung di port web yang sama (/hls/...)
// agar 100% kompatibel dengan HTTPS (Cloudflare Tunnel / Nginx VPS) tanpa Mixed Content
app.use('/hls', (req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  if (req.path.endsWith('.m3u8')) {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Surrogate-Control', 'no-store');
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
  } else if (req.path.endsWith('.ts')) {
    res.setHeader('Cache-Control', 'public, max-age=10');
    res.setHeader('Content-Type', 'video/mp2t');
  }
  next();
}, express.static(MEDIA_ROOT));

// Resolve FFmpeg binary: prefer system PATH, fallback to bundled ffmpeg-static
function resolveFfmpegPath() {
  if (process.env.FFMPEG_PATH && fs.existsSync(process.env.FFMPEG_PATH)) {
    return process.env.FFMPEG_PATH;
  }
  try {
    const cmd = process.platform === 'win32' ? 'where ffmpeg' : 'which ffmpeg';
    const found = execSync(cmd, { stdio: ['ignore', 'pipe', 'ignore'] })
      .toString()
      .split(/\r?\n/)[0]
      .trim();
    if (found && fs.existsSync(found)) {
      return found;
    }
  } catch {
    // System ffmpeg not found; fallback below
  }
  try {
    const staticPath = require('ffmpeg-static');
    if (staticPath && fs.existsSync(staticPath)) {
      return staticPath;
    }
  } catch {
    // ffmpeg-static not installed
  }
  return 'ffmpeg';
}

const ffmpegPath = resolveFfmpegPath();

// Default Stream Keys (persisted in data/streams.json)
const defaultStreams = [
  ['ch1-live-2026', { title: 'Siaran Langsung Channel 1', active: false, createdAt: new Date().toISOString() }],
  ['berita-utama', { title: 'Live Berita & Dialog', active: false, createdAt: new Date().toISOString() }]
];

function loadStreamsFromDisk() {
  try {
    if (fs.existsSync(STREAMS_FILE)) {
      const raw = JSON.parse(fs.readFileSync(STREAMS_FILE, 'utf8'));
      const map = new Map();
      for (const [key, info] of Object.entries(raw)) {
        map.set(key, {
          title: info.title || 'Siaran Tanpa Judul',
          active: false,
          startedAt: null,
          createdAt: info.createdAt || new Date().toISOString()
        });
      }
      if (map.size > 0) return map;
    }
  } catch (err) {
    console.error('[WARN] Gagal memuat data/streams.json, menggunakan default:', err.message);
  }
  return new Map(defaultStreams);
}

function saveStreamsToDisk() {
  try {
    const obj = {};
    for (const [key, info] of validStreams.entries()) {
      obj[key] = {
        title: info.title,
        createdAt: info.createdAt
      };
    }
    fs.writeFileSync(STREAMS_FILE, JSON.stringify(obj, null, 2), 'utf8');
  } catch (err) {
    console.error('[WARN] Gagal menyimpan data/streams.json:', err.message);
  }
  if (db.isEnabled()) {
    db.saveStreams(validStreams).catch(() => {});
  }
}

const validStreams = loadStreamsFromDisk();
saveStreamsToDisk();

function getHostHeaderFromRequest(req) {
  const fwdHost = req.get('x-forwarded-host');
  return (fwdHost ? fwdHost.split(',')[0].trim() : req.get('host')) || `localhost:${WEB_PORT}`;
}

function getHostFromRequest(req) {
  return getHostHeaderFromRequest(req).split(':')[0];
}

function getOriginFromRequest(req) {
  const forwardedProto = req.get('x-forwarded-proto');
  const proto = forwardedProto ? forwardedProto.split(',')[0].trim() : req.protocol;
  const hostHeader = getHostHeaderFromRequest(req);
  return `${proto}://${hostHeader}`;
}

function getMediaOriginFromRequest(req) {
  if (isRemoteBridgeFresh() && remoteBridgeState.mediaBaseUrl) {
    return remoteBridgeState.mediaBaseUrl;
  }
  if (MEDIA_PUBLIC_URL) {
    return MEDIA_PUBLIC_URL;
  }
  return getOriginFromRequest(req);
}

function getRtmpHostFromRequest(req) {
  if (process.env.RTMP_PUBLIC_HOST) {
    return process.env.RTMP_PUBLIC_HOST.trim();
  }
  if (CPANEL_MODE && MEDIA_PUBLIC_URL) {
    return '127.0.0.1';
  }
  const host = getHostFromRequest(req);
  // Cloudflare Quick Tunnel / ngrok hanya meneruskan HTTP/HTTPS,
  // sehingga vMix & OBS tetap mengirim RTMP ke komputer lokal (127.0.0.1)
  if (/\.(trycloudflare\.com|ngrok-free\.app|ngrok\.io)$/i.test(host)) {
    return '127.0.0.1';
  }
  return host;
}

function generateStreamKey() {
  const hex = crypto.randomBytes(8).toString('hex');
  return `${hex.slice(0, 4)}-${hex.slice(4, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}`;
}

// Normalisasi Custom Stream Key agar selalu kompatibel dengan vMix, OBS, RTMP path, & HLS folder Windows
function normalizeStreamKey(rawInput, title) {
  let value = String(rawInput || '').trim();
  if (!value) return generateStreamKey();

  // Jika pengguna menempelkan URL RTMP/HTTP lengkap (mis. rtmp://a.rtmp.youtube.com/live2 atau rtmp://host/live/mykey)
  if (/^[a-zA-Z]+:\/\//.test(value) || value.includes('/')) {
    const withoutQuery = value.split('?')[0].split('#')[0];
    const parts = withoutQuery.split('/').filter(Boolean);
    const lastPart = parts[parts.length - 1] || '';

    // Jika hanya URL dasar tanpa stream key di belakangnya, kombinasikan dengan judul agar unik & jelas
    if (!lastPart || /^(live|live2|app|stream)$/i.test(lastPart)) {
      const slug = String(title || '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 32);
      value = slug ? `${slug}-${lastPart || generateStreamKey().slice(0, 9)}` : (lastPart || generateStreamKey());
    } else {
      value = lastPart;
    }
  }

  // Izinkan karakter standar key vMix/OBS/YouTube/Facebook (huruf, angka, -, _, .)
  value = value
    .replace(/\s+/g, '-')
    .replace(/[^a-zA-Z0-9._-]/g, '')
    .replace(/-{2,}/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '')
    .slice(0, 128);

  if (!value) return generateStreamKey();
  return value;
}

// API untuk membuat Stream Key baru dari halaman Studio
app.post('/api/keys', requireAdmin, (req, res) => {
  const title = String(req.body.title || 'Siaran Tanpa Judul').trim() || 'Siaran Tanpa Judul';
  const rawCustomKey = req.body.customKey ? String(req.body.customKey).trim() : '';

  let key = rawCustomKey ? normalizeStreamKey(rawCustomKey, title) : generateStreamKey();

  // Jika key hasil normalisasi sudah ada, tambahkan akhiran pendek agar tidak bentrok
  if (validStreams.has(key)) {
    if (!rawCustomKey || rawCustomKey !== key) {
      key = `${key.slice(0, 118)}-${crypto.randomBytes(2).toString('hex')}`;
    } else {
      return res.status(409).json({ error: 'Stream Key sudah terdaftar. Gunakan key lain atau kosongkan untuk buat otomatis.' });
    }
  }

  validStreams.set(key, {
    title,
    active: false,
    startedAt: null,
    createdAt: new Date().toISOString()
  });
  saveStreamsToDisk();

  const mediaOrigin = getMediaOriginFromRequest(req);
  const rtmpHost = getRtmpHostFromRequest(req);
  res.status(201).json({
    streamKey: key,
    title,
    rtmpUrl: `rtmp://${rtmpHost}:${RTMP_PORT}/live`,
    hlsUrl: `${mediaOrigin}/hls/live/${encodeURIComponent(key)}/index.m3u8`,
    watchUrl: buildWatchStreamUrl(key, title)
  });
});

// API untuk menghapus Stream Key
app.delete('/api/keys/:key', requireAdmin, (req, res) => {
  const key = req.params.key;
  if (!validStreams.has(key)) {
    return res.status(404).json({ error: 'Stream Key tidak ditemukan.' });
  }
  validStreams.delete(key);
  saveStreamsToDisk();
  res.json({ deleted: true, streamKey: key });
});

// API Hybrid Media Bridge: menerima status LIVE & rekaman dari PC Studio lokal
app.post('/api/bridge/sync', (req, res) => {
  if (!MEDIA_BRIDGE_SECRET) {
    return res.status(503).json({ error: 'MEDIA_BRIDGE_SECRET belum dikonfigurasi di server.' });
  }
  const provided = String(req.get('x-bridge-secret') || '');
  const expectedBuf = Buffer.from(MEDIA_BRIDGE_SECRET, 'utf8');
  const providedBuf = Buffer.from(provided, 'utf8');
  if (expectedBuf.length !== providedBuf.length || !crypto.timingSafeEqual(expectedBuf, providedBuf)) {
    return res.status(403).json({ error: 'Bridge secret tidak valid.' });
  }

  const incomingMediaBase = String(req.body.mediaBaseUrl || '').trim().replace(/\/+$/, '');
  const incomingStreams = Array.isArray(req.body.activeStreams) ? req.body.activeStreams : [];
  const incomingRecordings = Array.isArray(req.body.recordings) ? req.body.recordings : [];
  const incomingRestreamStatuses =
    req.body.restreamStatuses && typeof req.body.restreamStatuses === 'object' ? req.body.restreamStatuses : {};

  remoteBridgeState.lastHeartbeatAt = Date.now();
  if (/^https?:\/\//i.test(incomingMediaBase)) {
    remoteBridgeState.mediaBaseUrl = incomingMediaBase;
  } else if (MEDIA_PUBLIC_URL) {
    remoteBridgeState.mediaBaseUrl = MEDIA_PUBLIC_URL;
  }

  const nextActive = new Map();
  let streamsChanged = false;
  for (const s of incomingStreams) {
    const key = String(s && s.key ? s.key : '').trim();
    if (!key) continue;
    const appName = String(s.app || 'live').trim() || 'live';
    const publishKey = String(s.publishKey || key).trim() || key;
    const title = String(s.title || `Live Masuk (${key})`).trim();
    const startedAt = s.startedAt || new Date().toISOString();
    nextActive.set(key.toLowerCase(), { key, app: appName, publishKey, title, startedAt });

    if (!findRegisteredKey(key) && !STRICT_STREAM_KEYS) {
      validStreams.set(key, {
        title,
        active: false,
        startedAt: null,
        app: appName,
        publishKey,
        createdAt: new Date().toISOString()
      });
      streamsChanged = true;
    }
  }
  remoteBridgeState.activeStreams = nextActive;
  remoteBridgeState.recordings = incomingRecordings.slice(0, 100);
  remoteBridgeState.restreamStatuses = incomingRestreamStatuses;
  if (streamsChanged) saveStreamsToDisk();

  const registeredStreams = [];
  for (const [key, info] of validStreams.entries()) {
    registeredStreams.push({
      streamKey: key,
      title: info.title,
      createdAt: info.createdAt
    });
  }
  res.json({ ok: true, registeredStreams, restreamTargets });
});

// API daftar channel & status LIVE untuk halaman Studio & Penonton
app.get('/api/streams', (req, res) => {
  const isAdmin = !!getAuthenticatedSession(req);
  const mediaOrigin = getMediaOriginFromRequest(req);
  const rtmpHost = getRtmpHostFromRequest(req);
  const list = [];
  for (const [key, info] of validStreams.entries()) {
    const remote = getRemoteStreamStatus(key);
    const appName = (remote && remote.app) || info.app || 'live';
    const mediaKey = (remote && remote.publishKey) || info.publishKey || key;
    const isActive = Boolean(info.active || remote);
    const startedAt = (remote && remote.startedAt) || info.startedAt || null;
    let latestRecording = getLatestRecordingForStream(key);
    if (!latestRecording && isRemoteBridgeFresh() && remoteBridgeState.recordings.length > 0) {
      const targetLower = String(key).toLowerCase();
      const match = remoteBridgeState.recordings.find(
        (r) => !r.recording && !r.processing && String(r.streamKey || '').toLowerCase() === targetLower
      );
      if (match) {
        latestRecording = {
          filename: match.filename,
          title: match.title,
          size: match.size,
          createdAt: match.createdAt,
          playUrl: match.playUrl,
          watchUrl: buildWatchVideoUrl(match.filename, match.title),
          downloadUrl: match.downloadUrl
        };
      }
    }
    const item = {
      streamKey: key,
      title: info.title,
      active: isActive,
      startedAt,
      hlsUrl: `${mediaOrigin}/hls/${appName}/${encodeURIComponent(mediaKey)}/index.m3u8`,
      watchUrl: buildWatchStreamUrl(key, info.title),
      latestRecording
    };
    if (isAdmin) {
      item.rtmpUrl = `rtmp://${rtmpHost}:${RTMP_PORT}/${appName}`;
    }
    list.push(item);
  }
  res.json(list);
});

// API info konfigurasi server
app.get('/api/config', requireAdmin, (req, res) => {
  const rtmpHost = getRtmpHostFromRequest(req);
  res.json({
    rtmpUrl: `rtmp://${rtmpHost}:${RTMP_PORT}/live`,
    rtmpPort: RTMP_PORT,
    httpMediaPort: HTTP_MEDIA_PORT,
    webPort: WEB_PORT
  });
});

// =========================================================================
// REKAMAN OTOMATIS LIVE STREAMING (LOSSLESS -c copy -> MP4 +faststart)
// =========================================================================
const activeRecorders = new Map(); // sessionId -> recorder info
const remuxingFiles = new Set();

function loadRecordingsMeta() {
  try {
    if (fs.existsSync(RECORDINGS_META_FILE)) {
      return JSON.parse(fs.readFileSync(RECORDINGS_META_FILE, 'utf8'));
    }
  } catch {
    // ignore corrupt meta
  }
  return {};
}

function saveRecordingsMeta(meta) {
  try {
    fs.writeFileSync(RECORDINGS_META_FILE, JSON.stringify(meta, null, 2), 'utf8');
  } catch (err) {
    console.error('[WARN] Gagal menyimpan metadata rekaman:', err.message);
  }
  if (db.isEnabled()) {
    db.saveRecordings(meta).catch(() => {});
  }
}

const recordingsMeta = loadRecordingsMeta();

function formatLocalStamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return (
    date.getFullYear() +
    pad(date.getMonth() + 1) +
    pad(date.getDate()) +
    '-' +
    pad(date.getHours()) +
    pad(date.getMinutes()) +
    pad(date.getSeconds())
  );
}

function remuxPartsToMp4(tsPaths, mp4Path, metaInfo) {
  const validParts = tsPaths.filter((p) => {
    if (!fs.existsSync(p)) return false;
    const st = fs.statSync(p);
    if (st.size < 1024) {
      try { fs.unlinkSync(p); } catch {}
      return false;
    }
    return true;
  });

  if (!validParts.length) return;

  const mp4Name = path.basename(mp4Path);
  if (remuxingFiles.has(mp4Name)) return;
  remuxingFiles.add(mp4Name);

  let concatListPath = null;
  if (validParts.length > 1) {
    concatListPath = mp4Path + '.concat.txt';
    const listBody = validParts
      .map((p) => `file '${p.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`)
      .join('\n');
    fs.writeFileSync(concatListPath, listBody, 'utf8');
  }

  const cleanupTemp = () => {
    for (const p of validParts) {
      try { fs.unlinkSync(p); } catch {}
    }
    if (concatListPath) {
      try { fs.unlinkSync(concatListPath); } catch {}
    }
  };

  const runRemux = (useAudioBsf) => {
    const args = ['-y', '-fflags', '+genpts+discardcorrupt'];
    if (concatListPath) {
      args.push('-f', 'concat', '-safe', '0', '-i', concatListPath);
    } else {
      args.push('-i', validParts[0]);
    }
    args.push('-c', 'copy');
    if (useAudioBsf) args.push('-bsf:a', 'aac_adtstoasc');
    args.push('-avoid_negative_ts', 'make_zero', '-movflags', '+faststart', mp4Path);

    const p = spawn(ffmpegPath, args, { stdio: 'ignore' });
    p.on('close', (code) => {
      if (code === 0 && fs.existsSync(mp4Path) && fs.statSync(mp4Path).size > 0) {
        cleanupTemp();
        recordingsMeta[mp4Name] = {
          ...(recordingsMeta[mp4Name] || {}),
          title: metaInfo.title || (recordingsMeta[mp4Name] && recordingsMeta[mp4Name].title) || mp4Name,
          streamKey: metaInfo.streamKey || '-',
          startedAt: metaInfo.startedAt || new Date().toISOString(),
          finishedAt: new Date().toISOString()
        };
        saveRecordingsMeta(recordingsMeta);
        // Pre-generate thumbnail 1200x630 segera agar preview WhatsApp/FB langsung instan (<50ms)
        const thumbBase = mp4Name.replace(/\.mp4$/i, '');
        generateVideoThumbnail(mp4Path, path.join(THUMBNAILS_DIR, `${thumbBase}_og.jpg`), 2);
        remuxingFiles.delete(mp4Name);
        console.log(`[REKAMAN SIAP] ${mp4Name} (${validParts.length} bagian digabung utuh)`);
      } else if (useAudioBsf) {
        runRemux(false);
      } else {
        if (concatListPath) {
          try { fs.unlinkSync(concatListPath); } catch {}
        }
        remuxingFiles.delete(mp4Name);
        console.error(`[REKAMAN] Gagal remux ${mp4Name}`);
      }
    });
  };

  runRemux(true);
}

function recoverOrphanedRecordings() {
  try {
    const files = fs.readdirSync(RECORDINGS_DIR).filter((f) => f.endsWith('.ts'));
    // Kelompokkan part rekaman berdasarkan baseName (sebelum .partN.ts atau .ts)
    const groups = new Map();
    for (const tsFile of files) {
      const base = tsFile.replace(/(?:\.part\d+)?\.ts$/i, '');
      if (!groups.has(base)) groups.set(base, []);
      groups.get(base).push(path.join(RECORDINGS_DIR, tsFile));
    }

    for (const [base, partPaths] of groups.entries()) {
      partPaths.sort();
      const mp4File = `${base}.mp4`;
      const mp4Path = path.join(RECORDINGS_DIR, mp4File);
      const parts = base.split('__');
      const streamKey = parts[1] || '-';
      const savedMeta = recordingsMeta[mp4File] || {};
      remuxPartsToMp4(partPaths, mp4Path, {
        title: savedMeta.title || `Rekaman (${streamKey})`,
        streamKey: savedMeta.streamKey || streamKey,
        startedAt: savedMeta.startedAt || fs.statSync(partPaths[0]).birthtime.toISOString()
      });
    }
  } catch (err) {
    console.error('[WARN] Gagal memulihkan rekaman lama:', err.message);
  }
}

recoverOrphanedRecordings();

// Default false: suara diteruskan 100% asli (-c:a copy) dari master vMix/OBS
// (set AUDIO_CLEANUP=true jika suatu saat ingin mengaktifkan filter pembersih audio di server)
const AUDIO_CLEANUP_ENABLED = process.env.AUDIO_CLEANUP === 'true';
const BROADCAST_AUDIO_FILTER =
  'highpass=f=80,equalizer=f=50:t=q:w=2:g=-18,equalizer=f=100:t=q:w=2:g=-10,afftdn=nf=-25:nr=12,lowpass=f=14000,acompressor=threshold=-18dB:ratio=3:attack=10:release=120:makeup=2,alimiter=limit=0.95';

function startRecording(sessionId, StreamPath, streamKey, title) {
  if (activeRecorders.has(sessionId)) return;

  const safeKey = String(streamKey || 'stream').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 64);
  const baseName = `${formatLocalStamp()}__${safeKey}`;
  const mp4File = `${baseName}.mp4`;
  const mp4Path = path.join(RECORDINGS_DIR, mp4File);
  const startedAt = new Date().toISOString();

  // Simpan metadata sejak awal agar judul tidak pernah hilang meski terjadi restart
  recordingsMeta[mp4File] = { title, streamKey, startedAt };
  saveRecordingsMeta(recordingsMeta);

  const recInfo = {
    proc: null,
    parts: [],
    mp4Path,
    filename: mp4File,
    streamKey,
    title,
    startedAt,
    stopRequested: false,
    finalized: false,
    retryTimer: null
  };
  activeRecorders.set(sessionId, recInfo);

  const spawnPart = () => {
    if (recInfo.stopRequested || recInfo.finalized) return;

    const partIdx = recInfo.parts.length + 1;
    const partPath = path.join(RECORDINGS_DIR, `${baseName}.part${String(partIdx).padStart(3, '0')}.ts`);
    recInfo.parts.push(partPath);

    const inUrl = `rtmp://127.0.0.1:${RTMP_PORT}${StreamPath}`;
    const recArgs = [
      '-y',
      '-analyzeduration', '5000000',
      '-probesize', '5000000',
      '-fflags', '+genpts+discardcorrupt',
      '-i', inUrl,
      '-c:v', 'copy'
    ];
    if (AUDIO_CLEANUP_ENABLED) {
      recArgs.push('-c:a', 'aac', '-b:a', '128k', '-ar', '48000', '-ac', '2', '-af', BROADCAST_AUDIO_FILTER);
    } else {
      recArgs.push('-c:a', 'copy');
    }
    recArgs.push('-f', 'mpegts', partPath);

    const proc = spawn(ffmpegPath, recArgs, { stdio: ['pipe', 'ignore', 'ignore'] });
    recInfo.proc = proc;

    if (partIdx === 1) {
      console.log(`[MEREKAM] ${title} -> ${mp4File}`);
    } else {
      console.log(`[REKAMAN LANJUT] ${mp4File} (bagian #${partIdx})`);
    }

    proc.on('close', () => {
      if (recInfo.finalized) return;

      // Jika siaran masih LIVE namun FFmpeg rekaman sempat terputus, otomatis sambung ke bagian berikutnya!
      const streamObj = validStreams.get(streamKey);
      if (!recInfo.stopRequested && streamObj && streamObj.active) {
        recInfo.retryTimer = setTimeout(spawnPart, 1000);
        return;
      }

      recInfo.finalized = true;
      clearTimeout(recInfo.retryTimer);
      activeRecorders.delete(sessionId);
      remuxPartsToMp4(recInfo.parts, mp4Path, { title, streamKey, startedAt });
    });

    proc.on('error', (err) => {
      console.error('[REKAMAN ERR]', err.message);
    });
  };

  // Tunggu 500ms setelah postPublish agar header video + audio pertama sudah siap di gop_cache
  recInfo.retryTimer = setTimeout(spawnPart, 500);
}

function stopRecording(sessionId) {
  const rec = activeRecorders.get(sessionId);
  if (!rec) return;
  rec.stopRequested = true;
  clearTimeout(rec.retryTimer);

  // Jika proses belum sempat spawn, langsung bersihkan
  if (!rec.proc) {
    rec.finalized = true;
    activeRecorders.delete(sessionId);
    if (rec.parts.length) {
      remuxPartsToMp4(rec.parts, rec.mp4Path, { title: rec.title, streamKey: rec.streamKey, startedAt: rec.startedAt });
    }
    return;
  }

  // Biarkan FFmpeg selesai menulis frame terakhir saat RTMP selesai, lalu tutup lembut
  setTimeout(() => {
    if (!activeRecorders.has(sessionId) || !rec.proc) return;
    try {
      rec.proc.stdin.write('q');
    } catch {}
    setTimeout(() => {
      if (activeRecorders.has(sessionId) && rec.proc) {
        try { rec.proc.kill(); } catch {}
      }
    }, 2000);
  }, 1500);
}

function isSafeRecordingFilename(name) {
  return /^[a-zA-Z0-9._-]+\.mp4$/.test(name) && !name.includes('..');
}

function getLatestRecordingForStream(streamKey) {
  try {
    const targetLower = String(streamKey || '').toLowerCase();
    const files = fs.readdirSync(RECORDINGS_DIR).filter((f) => isSafeRecordingFilename(f) && !remuxingFiles.has(f));
    let best = null;
    for (const file of files) {
      const meta = recordingsMeta[file] || {};
      const parts = file.replace(/\.mp4$/i, '').split('__');
      const keyFromFile = (parts[1] || '').replace(/_GABUNGAN$/i, '');
      const recKey = String(meta.streamKey || keyFromFile).toLowerCase();
      if (recKey !== targetLower) continue;

      const fullPath = path.join(RECORDINGS_DIR, file);
      const stat = fs.statSync(fullPath);
      if (stat.size <= 0) continue;

      const ts = new Date(meta.startedAt || stat.mtime).getTime();
      const isMerged = /_GABUNGAN\.mp4$/i.test(file);
      // Prioritaskan rekaman terbaru (atau file gabungan terbaru)
      if (!best || ts > best._ts || (ts === best._ts && isMerged && !best._isMerged)) {
        best = {
          filename: file,
          title: meta.title || `Rekaman (${streamKey})`,
          size: stat.size,
          createdAt: meta.startedAt || stat.mtime.toISOString(),
          playUrl: `/recordings/${encodeURIComponent(file)}`,
          watchUrl: buildWatchVideoUrl(file, meta.title || `Rekaman (${streamKey})`),
          downloadUrl: `/api/recordings/${encodeURIComponent(file)}/download`,
          _ts: ts,
          _isMerged: isMerged
        };
      }
    }
    if (!best) return null;
    const { _ts, _isMerged, ...clean } = best;
    return clean;
  } catch {
    return null;
  }
}

function buildLocalRecordingsList(baseUrl = '') {
  const prefix = String(baseUrl || '').replace(/\/+$/, '');
  const list = [];

  // Tambahkan yang sedang aktif merekam (hitung total ukuran semua bagian)
  for (const rec of activeRecorders.values()) {
    let size = 0;
    for (const p of rec.parts) {
      try {
        if (fs.existsSync(p)) size += fs.statSync(p).size;
      } catch {}
    }
    list.push({
      filename: rec.filename,
      title: rec.title,
      streamKey: rec.streamKey,
      size,
      createdAt: rec.startedAt,
      recording: true,
      processing: false,
      playUrl: null,
      downloadUrl: null
    });
  }

  // Tambahkan file MP4 yang sedang proses remux / penggabungan
  for (const file of remuxingFiles.values()) {
    const meta = recordingsMeta[file] || {};
    list.push({
      filename: file,
      title: meta.title || file,
      streamKey: meta.streamKey || '-',
      size: 0,
      createdAt: meta.startedAt || new Date().toISOString(),
      recording: false,
      processing: true,
      playUrl: null,
      downloadUrl: null
    });
  }

  // Tambahkan file MP4 yang sudah selesai & siap diputar / diunduh
  try {
    const files = fs.readdirSync(RECORDINGS_DIR).filter((f) => isSafeRecordingFilename(f));
    for (const file of files) {
      if (remuxingFiles.has(file)) continue;
      const fullPath = path.join(RECORDINGS_DIR, file);
      const stat = fs.statSync(fullPath);
      if (stat.size <= 0) continue;

      const meta = recordingsMeta[file] || {};
      const baseName = file.replace(/\.mp4$/i, '');
      const parts = baseName.split('__');
      const fallbackKey = parts[1] || '-';

      list.push({
        filename: file,
        title: meta.title || `Rekaman (${fallbackKey})`,
        streamKey: meta.streamKey || fallbackKey,
        size: stat.size,
        createdAt: meta.startedAt || stat.mtime.toISOString(),
        recording: false,
        processing: false,
        playUrl: `${prefix}/recordings/${encodeURIComponent(file)}`,
        thumbUrl: `${prefix}/thumb/v/${encodeURIComponent(baseName)}.jpg`,
        watchUrl: buildWatchVideoUrl(file, meta.title || `Rekaman (${fallbackKey})`),
        downloadUrl: `/api/recordings/${encodeURIComponent(file)}/download`
      });
    }
  } catch (err) {
    console.error('[WARN] Gagal membaca folder rekaman:', err.message);
  }

  // Urutkan: yang sedang merekam/memproses paling atas, lalu terbaru dulu
  list.sort((a, b) => {
    if (a.recording !== b.recording) return a.recording ? -1 : 1;
    if (a.processing !== b.processing) return a.processing ? -1 : 1;
    return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
  });

  return list;
}

// API daftar rekaman MP4 (yang sedang direkam + yang sudah siap unduh)
app.get('/api/recordings', (req, res) => {
  const list = buildLocalRecordingsList('');
  if (list.length === 0 && CPANEL_MODE && isRemoteBridgeFresh() && remoteBridgeState.recordings.length > 0) {
    return res.json(remoteBridgeState.recordings);
  }
  res.json(list);
});

function executeLocalMerge(requestedFiles, res) {
  const validFiles = (Array.isArray(requestedFiles) ? requestedFiles : [])
    .map((f) => path.basename(String(f || '')))
    .filter((f) => isSafeRecordingFilename(f) && fs.existsSync(path.join(RECORDINGS_DIR, f)));

  if (validFiles.length < 2) {
    return res.status(400).json({ error: 'Pilih minimal 2 file rekaman MP4 untuk digabungkan.' });
  }

  validFiles.sort((a, b) => {
    const ma = (recordingsMeta[a] && recordingsMeta[a].startedAt) || a;
    const mb = (recordingsMeta[b] && recordingsMeta[b].startedAt) || b;
    return String(ma).localeCompare(String(mb));
  });

  const firstMeta = recordingsMeta[validFiles[0]] || {};
  const streamKey = firstMeta.streamKey || validFiles[0].replace(/\.mp4$/i, '').split('__')[1] || 'gabungan';
  const safeKey = String(streamKey).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 48);
  const outFilename = `${formatLocalStamp()}__${safeKey}_GABUNGAN.mp4`;
  const outPath = path.join(RECORDINGS_DIR, outFilename);
  const listPath = outPath + '.concat.txt';

  const listBody = validFiles
    .map((f) => `file '${path.join(RECORDINGS_DIR, f).replace(/\\/g, '/').replace(/'/g, "'\\''")}'`)
    .join('\n');
  fs.writeFileSync(listPath, listBody, 'utf8');

  remuxingFiles.add(outFilename);
  const mergeTitle = `${firstMeta.title || streamKey} (Gabungan ${validFiles.length} Bagian)`;
  recordingsMeta[outFilename] = {
    title: mergeTitle,
    streamKey,
    startedAt: new Date().toISOString()
  };
  saveRecordingsMeta(recordingsMeta);

  const p = spawn(
    ffmpegPath,
    ['-y', '-fflags', '+genpts+discardcorrupt', '-f', 'concat', '-safe', '0', '-i', listPath, '-c', 'copy', '-avoid_negative_ts', 'make_zero', '-movflags', '+faststart', outPath],
    { stdio: 'ignore' }
  );

  p.on('close', (code) => {
    try { fs.unlinkSync(listPath); } catch {}
    remuxingFiles.delete(outFilename);
    if (code === 0 && fs.existsSync(outPath) && fs.statSync(outPath).size > 0) {
      console.log(`[GABUNG SELESAI] ${outFilename} (${validFiles.length} file)`);
      pushBridgeSync();
      res.json({
        merged: true,
        filename: outFilename,
        title: mergeTitle,
        size: fs.statSync(outPath).size,
        downloadUrl: `/api/recordings/${encodeURIComponent(outFilename)}/download`
      });
    } else {
      try { fs.unlinkSync(outPath); } catch {}
      delete recordingsMeta[outFilename];
      saveRecordingsMeta(recordingsMeta);
      res.status(500).json({ error: 'Gagal menggabungkan file rekaman (pastikan resolusi/codec video sama).' });
    }
  });
}

// API gabungkan beberapa rekaman MP4 menjadi 1 file utuh (lossless -c copy)
app.post('/api/recordings/merge', requireAdmin, async (req, res) => {
  if (CPANEL_MODE && MEDIA_BRIDGE_SECRET && (MEDIA_PUBLIC_URL || (isRemoteBridgeFresh() && remoteBridgeState.mediaBaseUrl))) {
    try {
      const mediaOrigin = getMediaOriginFromRequest(req);
      const upstream = await fetch(`${mediaOrigin}/api/bridge/recordings/merge`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Bridge-Secret': MEDIA_BRIDGE_SECRET
        },
        body: JSON.stringify({ files: req.body.files || [] })
      });
      const data = await upstream.json();
      return res.status(upstream.status).json(data);
    } catch (err) {
      return res.status(502).json({ error: 'PC Studio lokal sedang offline — nyalakan server lokal untuk menggabungkan rekaman.' });
    }
  }
  return executeLocalMerge(req.body.files, res);
});

// Bridge: gabungkan rekaman di PC Studio atas perintah cPanel
app.post('/api/bridge/recordings/merge', (req, res) => {
  if (!verifyBridgeSecret(req)) {
    return res.status(403).json({ error: 'Bridge secret tidak valid.' });
  }
  return executeLocalMerge(req.body.files, res);
});

// API download file rekaman MP4 langsung ke perangkat (admin login atau signed bridge token)
app.get('/api/recordings/:filename/download', (req, res) => {
  const filename = path.basename(req.params.filename || '');
  if (!isSafeRecordingFilename(filename)) {
    return res.status(400).json({ error: 'Nama file rekaman tidak valid.' });
  }

  const isSigned = verifyBridgeDownload(filename, req.query.exp, req.query.sig);
  const sess = getAuthenticatedSession(req);
  if (!isSigned && !sess) {
    return res.status(401).json({ error: 'Silakan login terlebih dahulu ke akun Live Detik Ambon.' });
  }

  req.setTimeout(0);
  res.setTimeout(0);
  const fullPath = path.join(RECORDINGS_DIR, filename);
  if (!fs.existsSync(fullPath)) {
    if (CPANEL_MODE && MEDIA_BRIDGE_SECRET && (MEDIA_PUBLIC_URL || (isRemoteBridgeFresh() && remoteBridgeState.mediaBaseUrl))) {
      const mediaOrigin = getMediaOriginFromRequest(req);
      const exp = Date.now() + 5 * 60 * 1000; // berlaku 5 menit
      const sig = signBridgeDownload(filename, exp);
      return res.redirect(
        302,
        `${mediaOrigin}/api/recordings/${encodeURIComponent(filename)}/download?exp=${exp}&sig=${sig}`
      );
    }
    return res.status(404).json({ error: 'File rekaman tidak ditemukan.' });
  }
  res.download(fullPath, filename);
});

function deleteLocalRecordingFile(filename) {
  const fullPath = path.join(RECORDINGS_DIR, filename);
  const existed = fs.existsSync(fullPath);
  if (existed) {
    fs.unlinkSync(fullPath);
  }
  // Hapus juga thumbnail cache jika ada
  const baseName = filename.replace(/\.mp4$/i, '');
  const thumbPath = path.join(THUMBNAILS_DIR, `${baseName}_og.jpg`);
  try {
    if (fs.existsSync(thumbPath)) fs.unlinkSync(thumbPath);
  } catch {}

  if (recordingsMeta[filename]) {
    delete recordingsMeta[filename];
    saveRecordingsMeta(recordingsMeta);
  }
  return existed;
}

// Bridge: hapus file rekaman di PC Studio atas perintah cPanel
app.delete('/api/bridge/recordings/:filename', (req, res) => {
  if (!verifyBridgeSecret(req)) {
    return res.status(403).json({ error: 'Bridge secret tidak valid.' });
  }
  const filename = path.basename(req.params.filename || '');
  if (!isSafeRecordingFilename(filename)) {
    return res.status(400).json({ error: 'Nama file rekaman tidak valid.' });
  }
  const existed = deleteLocalRecordingFile(filename);
  pushBridgeSync();
  if (!existed) {
    return res.status(404).json({ error: 'File rekaman tidak ditemukan di PC Studio.' });
  }
  console.log(`[HAPUS REKAMAN] ${filename} (via cPanel Bridge)`);
  res.json({ deleted: true, filename });
});

// API hapus file rekaman MP4
app.delete('/api/recordings/:filename', requireAdmin, async (req, res) => {
  const filename = path.basename(req.params.filename || '');
  if (!isSafeRecordingFilename(filename)) {
    return res.status(400).json({ error: 'Nama file rekaman tidak valid.' });
  }
  const fullPath = path.join(RECORDINGS_DIR, filename);
  if (fs.existsSync(fullPath)) {
    deleteLocalRecordingFile(filename);
    return res.json({ deleted: true, filename });
  }

  if (CPANEL_MODE && MEDIA_BRIDGE_SECRET && (MEDIA_PUBLIC_URL || (isRemoteBridgeFresh() && remoteBridgeState.mediaBaseUrl))) {
    try {
      const mediaOrigin = getMediaOriginFromRequest(req);
      const upstream = await fetch(`${mediaOrigin}/api/bridge/recordings/${encodeURIComponent(filename)}`, {
        method: 'DELETE',
        headers: { 'X-Bridge-Secret': MEDIA_BRIDGE_SECRET }
      });
      if (upstream.ok || upstream.status === 404) {
        remoteBridgeState.recordings = remoteBridgeState.recordings.filter((r) => r.filename !== filename);
        if (recordingsMeta[filename]) {
          delete recordingsMeta[filename];
          saveRecordingsMeta(recordingsMeta);
        }
        return res.json({ deleted: true, filename });
      }
      const errData = await upstream.json().catch(() => ({}));
      return res.status(upstream.status).json({ error: errData.error || 'Gagal menghapus rekaman di PC Studio.' });
    } catch {
      return res.status(502).json({ error: 'PC Studio lokal sedang offline — nyalakan server lokal untuk menghapus file rekaman.' });
    }
  }

  return res.status(404).json({ error: 'File rekaman tidak ditemukan.' });
});

// =========================================================================
// MULTISTREAM / RESTREAM (YouTube Live, Facebook Live, Instagram, Zoom)
// =========================================================================
const PLATFORM_PRESETS = {
  youtube: 'rtmp://a.rtmp.youtube.com/live2',
  facebook: 'rtmps://live-api-s.facebook.com:443/rtmp',
  instagram: 'rtmps://live-upload.instagram.com:443/rtmp',
  zoom: '',
  custom: ''
};

function loadRestreamsFromDisk() {
  try {
    if (fs.existsSync(RESTREAMS_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(RESTREAMS_FILE, 'utf8'));
      if (Array.isArray(parsed)) return parsed;
    }
  } catch (err) {
    console.error('[WARN] Gagal memuat data/restreams.json:', err.message);
  }
  return [];
}

function saveRestreamsToDisk() {
  try {
    fs.writeFileSync(RESTREAMS_FILE, JSON.stringify(restreamTargets, null, 2), 'utf8');
  } catch (err) {
    console.error('[WARN] Gagal menyimpan data/restreams.json:', err.message);
  }
  if (db.isEnabled()) {
    db.saveRestreams(restreamTargets).catch(() => {});
  }
}

const restreamTargets = loadRestreamsFromDisk();
const activeRestreams = new Map(); // destId -> { proc, sourceKey, status, lastError, retryTimer, stopRequested }

function maskStreamKey(key) {
  const s = String(key || '');
  if (!s) return '-';
  if (s.length <= 8) return s.slice(0, 2) + '••••';
  return `${s.slice(0, 4)}••••${s.slice(-4)}`;
}

function buildTargetRtmpFullUrl(rtmpUrl, streamKey) {
  const base = String(rtmpUrl || '').trim().replace(/\/+$/, '');
  const key = String(streamKey || '').trim().replace(/^\/+/, '');
  if (!base) return '';
  if (!key) return base;
  // Jika user menempelkan URL lengkap ke kolom streamKey, gunakan langsung
  if (/^rtmps?:\/\//i.test(key)) return key;
  return `${base}/${key}`;
}

function findActiveSourceForTarget(target) {
  if (target.sourceKey && target.sourceKey !== '*') {
    const matched = findRegisteredKey(target.sourceKey) || target.sourceKey;
    const info = validStreams.get(matched);
    if (info && info.active && info.streamPath) {
      return { sourceKey: matched, streamPath: info.streamPath };
    }
    return null;
  }
  for (const [k, info] of validStreams.entries()) {
    if (info.active && info.streamPath) {
      return { sourceKey: k, streamPath: info.streamPath };
    }
  }
  return null;
}

function stopRestreamTarget(destId) {
  const state = activeRestreams.get(destId);
  if (!state) return;
  state.stopRequested = true;
  clearTimeout(state.retryTimer);
  if (state.proc) {
    try { state.proc.kill(); } catch {}
  }
  activeRestreams.delete(destId);
}

function startRestreamTarget(target, sourceKey, streamPath) {
  if (!target || !target.enabled) return;
  stopRestreamTarget(target.id);

  const outUrl = buildTargetRtmpFullUrl(target.rtmpUrl, target.streamKey);
  if (!/^rtmps?:\/\//i.test(outUrl)) {
    activeRestreams.set(target.id, {
      proc: null,
      sourceKey,
      status: 'error',
      lastError: 'URL RTMP/RTMPS tujuan tidak valid.',
      retryTimer: null,
      stopRequested: true
    });
    return;
  }

  const state = {
    proc: null,
    sourceKey,
    status: 'connecting',
    lastError: null,
    retryTimer: null,
    stopRequested: false
  };
  activeRestreams.set(target.id, state);

  const launch = () => {
    if (state.stopRequested) return;
    const srcInfo = validStreams.get(sourceKey);
    if (!srcInfo || !srcInfo.active) {
      activeRestreams.delete(target.id);
      return;
    }

    state.status = 'connecting';
    const inUrl = `rtmp://127.0.0.1:${RTMP_PORT}${streamPath}`;
    const args = [
      '-stats',
      '-rw_timeout', '15000000',
      '-rtmp_live', 'live',
      '-analyzeduration', '3000000',
      '-probesize', '3000000',
      '-fflags', '+genpts',
      '-i', inUrl,
      '-c:v', 'copy',
      '-c:a', 'copy',
      '-flvflags', 'no_duration_filesize',
      '-f', 'flv',
      outUrl
    ];

    const proc = spawn(ffmpegPath, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    state.proc = proc;
    console.log(`[RESTREAM MULAI] ${target.label} (${target.platform}) <- ${sourceKey}`);
    pushBridgeSync();

    let errTail = '';
    proc.stderr.on('data', (chunk) => {
      const txt = chunk.toString();
      if ((/Output #0,\s*flv/i.test(txt) || /frame=\s*\d+|size=\s*\d+/i.test(txt)) && state.status !== 'live') {
        state.status = 'live';
        state.lastError = null;
        console.log(`[RESTREAM LIVE] ${target.label} (${target.platform}) aktif tayang!`);
        pushBridgeSync();
      }
      errTail = (errTail + txt).slice(-1200);
    });

    proc.on('close', (code) => {
      if (state.stopRequested) return;
      state.proc = null;

      // Ambil baris error FFmpeg paling relevan (sembunyikan stream key agar aman)
      const errLines = errTail
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => /error|failed|refused|denied|invalid|timed out|unable/i.test(l));
      const rawErr = errLines[errLines.length - 1] || `Koneksi terputus (kode ${code})`;
      state.lastError = target.streamKey ? rawErr.split(target.streamKey).join('****') : rawErr;
      state.status = 'error';
      console.log(`[RESTREAM PUTUS] ${target.label}: ${state.lastError}`);
      pushBridgeSync();

      // Auto-reconnect setelah 5 detik jika siaran sumber masih LIVE
      const latestSrc = validStreams.get(sourceKey);
      if (latestSrc && latestSrc.active && target.enabled) {
        state.retryTimer = setTimeout(launch, 5000);
      } else {
        activeRestreams.delete(target.id);
      }
    });

    proc.on('error', (err) => {
      state.status = 'error';
      state.lastError = err.message;
    });
  };

  // Tunggu 600ms agar stream masuk stabil sebelum diteruskan ke YouTube/FB/IG/Zoom
  state.retryTimer = setTimeout(launch, 600);
}

function startMatchingRestreams(sourceKey, streamPath) {
  for (const target of restreamTargets) {
    if (!target.enabled) continue;
    if (target.sourceKey === '*' || target.sourceKey === sourceKey) {
      startRestreamTarget(target, sourceKey, streamPath);
    }
  }
}

function stopMatchingRestreams(sourceKey) {
  for (const [destId, state] of Array.from(activeRestreams.entries())) {
    if (state.sourceKey === sourceKey) {
      stopRestreamTarget(destId);
    }
  }
}

function applyRemoteRestreamTargets(remoteList, restartId = null) {
  if (!Array.isArray(remoteList)) return { ok: true };

  const prevById = new Map(restreamTargets.map((t) => [t.id, t]));
  const nextIds = new Set();
  const sanitized = [];

  for (const item of remoteList) {
    if (!item || !item.id) continue;
    nextIds.add(item.id);
    sanitized.push({
      id: String(item.id),
      platform: String(item.platform || 'custom').toLowerCase(),
      label: String(item.label || 'Tujuan Restream'),
      sourceKey: String(item.sourceKey || '*'),
      rtmpUrl: String(item.rtmpUrl || ''),
      streamKey: String(item.streamKey || ''),
      enabled: Boolean(item.enabled),
      createdAt: item.createdAt || new Date().toISOString()
    });
  }

  // Hentikan restream yang dihapus atau dinonaktifkan di cPanel
  for (const prev of restreamTargets) {
    if (!nextIds.has(prev.id)) {
      stopRestreamTarget(prev.id);
    }
  }

  const prevJson = JSON.stringify(restreamTargets);
  const nextJson = JSON.stringify(sanitized);
  if (prevJson !== nextJson) {
    restreamTargets.length = 0;
    restreamTargets.push(...sanitized);
    saveRestreamsToDisk();
  }

  let restartError = null;
  for (const target of restreamTargets) {
    const prev = prevById.get(target.id);
    const configChanged =
      !prev ||
      prev.enabled !== target.enabled ||
      prev.rtmpUrl !== target.rtmpUrl ||
      prev.streamKey !== target.streamKey ||
      prev.sourceKey !== target.sourceKey;

    if (!target.enabled) {
      stopRestreamTarget(target.id);
      continue;
    }

    const forceRestart = restartId && target.id === restartId;
    const isRunning = activeRestreams.has(target.id);
    if (forceRestart || configChanged || !isRunning) {
      const activeSrc = findActiveSourceForTarget(target);
      if (activeSrc) {
        if (forceRestart || configChanged || !isRunning) {
          startRestreamTarget(target, activeSrc.sourceKey, activeSrc.streamPath);
        }
      } else if (forceRestart) {
        restartError = 'Belum ada siaran lokal yang sedang LIVE. Mulai siaran dari vMix/OBS dulu.';
      }
    }
  }

  if (restartError) return { ok: false, error: restartError };
  return { ok: true };
}

async function notifyStudioRestreams(req, restartId = null) {
  if (!CPANEL_MODE || !MEDIA_BRIDGE_SECRET) return null;
  if (!MEDIA_PUBLIC_URL && !(isRemoteBridgeFresh() && remoteBridgeState.mediaBaseUrl)) return null;
  try {
    const mediaOrigin = getMediaOriginFromRequest(req);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    const resp = await fetch(`${mediaOrigin}/api/bridge/restreams/sync`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Bridge-Secret': MEDIA_BRIDGE_SECRET
      },
      body: JSON.stringify({ restreamTargets, restartId }),
      signal: controller.signal
    });
    clearTimeout(timeout);
    const data = await resp.json().catch(() => ({}));
    return { status: resp.status, ok: resp.ok, data };
  } catch {
    return { status: 502, ok: false, data: { error: 'PC Studio lokal sedang offline — nyalakan server lokal untuk meneruskan siaran.' } };
  }
}

// Bridge: terima daftar & perintah restart Restream dari cPanel ke PC Studio
app.post('/api/bridge/restreams/sync', (req, res) => {
  if (!verifyBridgeSecret(req)) {
    return res.status(403).json({ error: 'Bridge secret tidak valid.' });
  }
  const result = applyRemoteRestreamTargets(req.body.restreamTargets, req.body.restartId || null);
  pushBridgeSync();
  if (!result.ok) {
    return res.status(400).json({ error: result.error });
  }
  res.json({ ok: true });
});

// API daftar tujuan Restream (YouTube / FB / Instagram / Zoom)
app.get('/api/restreams', requireAdmin, (req, res) => {
  const useRemoteStatus = CPANEL_MODE && isRemoteBridgeFresh();
  const list = restreamTargets.map((t) => {
    const state = useRemoteStatus ? remoteBridgeState.restreamStatuses[t.id] : activeRestreams.get(t.id);
    return {
      id: t.id,
      platform: t.platform,
      label: t.label,
      sourceKey: t.sourceKey,
      rtmpUrl: t.rtmpUrl,
      maskedKey: maskStreamKey(t.streamKey),
      enabled: t.enabled,
      status: state ? state.status : 'standby',
      lastError: state ? state.lastError : null,
      createdAt: t.createdAt
    };
  });
  res.json(list);
});

// API tambah tujuan Restream baru (YouTube / FB / Instagram / Zoom)
app.post('/api/restreams', requireAdmin, async (req, res) => {
  const platform = String(req.body.platform || 'youtube').toLowerCase();
  const label = String(req.body.label || '').trim() || `Restream ${platform.toUpperCase()}`;
  const sourceKey = String(req.body.sourceKey || '*').trim() || '*';
  let rtmpUrl = String(req.body.rtmpUrl || PLATFORM_PRESETS[platform] || '').trim();
  let streamKey = String(req.body.streamKey || '').trim();
  const enabled = req.body.enabled !== false;

  // Jika pengguna menempelkan URL RTMP lengkap ke kolom Stream Key saja
  if (!rtmpUrl && /^rtmps?:\/\//i.test(streamKey)) {
    rtmpUrl = streamKey;
    streamKey = '';
  }

  if (!/^rtmps?:\/\//i.test(rtmpUrl)) {
    return res.status(400).json({ error: 'RTMP Server URL wajib diawali rtmp:// atau rtmps://.' });
  }
  if (!streamKey && rtmpUrl === PLATFORM_PRESETS[platform]) {
    return res.status(400).json({ error: 'Masukkan Stream Key dari YouTube / Facebook / Instagram / Zoom terlebih dahulu.' });
  }

  const target = {
    id: 'rst_' + crypto.randomBytes(5).toString('hex'),
    platform,
    label,
    sourceKey,
    rtmpUrl,
    streamKey,
    enabled,
    createdAt: new Date().toISOString()
  };

  restreamTargets.push(target);
  saveRestreamsToDisk();

  if (CPANEL_MODE) {
    await notifyStudioRestreams(req);
  } else if (target.enabled) {
    // Jika channel sumber sedang LIVE saat ini, langsung mulai teruskan ke YouTube/FB/IG/Zoom!
    const activeSrc = findActiveSourceForTarget(target);
    if (activeSrc) {
      startRestreamTarget(target, activeSrc.sourceKey, activeSrc.streamPath);
    }
  }

  res.status(201).json({
    id: target.id,
    platform: target.platform,
    label: target.label,
    sourceKey: target.sourceKey,
    rtmpUrl: target.rtmpUrl,
    maskedKey: maskStreamKey(target.streamKey),
    enabled: target.enabled
  });
});

// API aktifkan / nonaktifkan tujuan Restream
app.patch('/api/restreams/:id', requireAdmin, async (req, res) => {
  const target = restreamTargets.find((t) => t.id === req.params.id);
  if (!target) {
    return res.status(404).json({ error: 'Tujuan restream tidak ditemukan.' });
  }

  if (typeof req.body.enabled === 'boolean') {
    target.enabled = req.body.enabled;
  }
  if (typeof req.body.label === 'string' && req.body.label.trim()) {
    target.label = req.body.label.trim();
  }
  if (typeof req.body.streamKey === 'string' && req.body.streamKey.trim()) {
    target.streamKey = req.body.streamKey.trim();
  }
  if (typeof req.body.rtmpUrl === 'string' && /^rtmps?:\/\//i.test(req.body.rtmpUrl.trim())) {
    target.rtmpUrl = req.body.rtmpUrl.trim();
  }
  saveRestreamsToDisk();

  if (CPANEL_MODE) {
    await notifyStudioRestreams(req);
  } else if (target.enabled) {
    const activeSrc = findActiveSourceForTarget(target);
    if (activeSrc) {
      startRestreamTarget(target, activeSrc.sourceKey, activeSrc.streamPath);
    }
  } else {
    stopRestreamTarget(target.id);
  }

  res.json({ updated: true, id: target.id, enabled: target.enabled });
});

// API sambungkan ulang / mulai manual tujuan Restream
app.post('/api/restreams/:id/restart', requireAdmin, async (req, res) => {
  const target = restreamTargets.find((t) => t.id === req.params.id);
  if (!target) {
    return res.status(404).json({ error: 'Tujuan restream tidak ditemukan.' });
  }
  target.enabled = true;
  saveRestreamsToDisk();

  if (CPANEL_MODE) {
    const bridged = await notifyStudioRestreams(req, target.id);
    if (!bridged || !bridged.ok) {
      return res.status((bridged && bridged.status) || 502).json({
        error: (bridged && bridged.data && bridged.data.error) || 'Gagal menghubungi PC Studio lokal.'
      });
    }
    return res.json({ restarted: true, id: target.id });
  }

  const activeSrc = findActiveSourceForTarget(target);
  if (!activeSrc) {
    return res.status(400).json({ error: 'Belum ada siaran lokal yang sedang LIVE. Mulai siaran dari vMix/OBS dulu.' });
  }

  startRestreamTarget(target, activeSrc.sourceKey, activeSrc.streamPath);
  res.json({ restarted: true, id: target.id });
});

// API hapus tujuan Restream
app.delete('/api/restreams/:id', requireAdmin, async (req, res) => {
  const idx = restreamTargets.findIndex((t) => t.id === req.params.id);
  if (idx === -1) {
    return res.status(404).json({ error: 'Tujuan restream tidak ditemukan.' });
  }
  stopRestreamTarget(req.params.id);
  restreamTargets.splice(idx, 1);
  saveRestreamsToDisk();
  if (CPANEL_MODE) {
    await notifyStudioRestreams(req);
  }
  res.json({ deleted: true, id: req.params.id });
});

// Konfigurasi RTMP Ingest + HLS Output: video passthrough kualitas asli, audio dibersihkan anti-storing
const hlsTaskOptions = {
  vc: 'copy',
  ac: AUDIO_CLEANUP_ENABLED ? 'aac' : 'copy',
  ...(AUDIO_CLEANUP_ENABLED
    ? { acParam: ['-b:a', '128k', '-ar', '48000', '-ac', '2', '-af', BROADCAST_AUDIO_FILTER] }
    : {}),
  hls: true,
  hlsFlags: '[hls_time=1:hls_list_size=8:hls_flags=delete_segments+independent_segments]',
  hlsKeep: false
};

const nmsConfig = {
  logType: 2,
  rtmp: {
    port: RTMP_PORT,
    chunk_size: 60000,
    gop_cache: true,
    ping: 30,
    ping_timeout: 90
  },
  http: {
    port: HTTP_MEDIA_PORT,
    mediaroot: './media',
    allow_origin: '*'
  },
  trans: {
    ffmpeg: ffmpegPath,
    tasks: [
      { app: 'live', ...hlsTaskOptions },
      { app: 'live2', ...hlsTaskOptions }
    ]
  }
};

const STRICT_STREAM_KEYS = process.env.STRICT_STREAM_KEYS === 'true';

function findRegisteredKey(rawKey) {
  if (validStreams.has(rawKey)) return rawKey;
  const lower = rawKey.toLowerCase();
  for (const existingKey of validStreams.keys()) {
    if (existingKey.toLowerCase() === lower) return existingKey;
  }
  return null;
}

// Endpoint status sistem & database (untuk pengecekan cPanel / VPS)
app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    mode: CPANEL_MODE ? 'cpanel' : 'full',
    mediaServer: ENABLE_MEDIA_SERVER,
    storage: db.isEnabled() ? 'mysql' : 'json',
    dbConfigured: db.isConfigured(),
    streamsCount: validStreams.size,
    mediaPublicUrl: MEDIA_PUBLIC_URL || null,
    bridgeConnected: isRemoteBridgeFresh(),
    bridgeTarget: BRIDGE_TARGET_URL || null
  });
});

let bridgeSyncInFlight = false;
let bridgeLastLogError = '';

async function pushBridgeSync() {
  if (!ENABLE_MEDIA_SERVER || !BRIDGE_TARGET_URL || !MEDIA_BRIDGE_SECRET) return;
  if (bridgeSyncInFlight) return;
  bridgeSyncInFlight = true;
  try {
    const activeStreams = [];
    for (const [key, info] of validStreams.entries()) {
      if (!info.active) continue;
      activeStreams.push({
        key,
        app: info.app || 'live',
        publishKey: info.publishKey || key,
        title: info.title,
        startedAt: info.startedAt || new Date().toISOString()
      });
    }
    const recordings = MEDIA_PUBLIC_URL ? buildLocalRecordingsList(MEDIA_PUBLIC_URL) : [];
    const restreamStatuses = {};
    for (const [destId, st] of activeRestreams.entries()) {
      restreamStatuses[destId] = {
        status: st.status,
        lastError: st.lastError || null,
        sourceKey: st.sourceKey || null
      };
    }
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 8000);
    const resp = await fetch(`${BRIDGE_TARGET_URL}/api/bridge/sync`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Bridge-Secret': MEDIA_BRIDGE_SECRET
      },
      body: JSON.stringify({
        mediaBaseUrl: MEDIA_PUBLIC_URL,
        activeStreams,
        recordings,
        restreamStatuses
      }),
      signal: controller.signal
    });
    clearTimeout(timeout);

    if (!resp.ok) {
      const msg = `HTTP ${resp.status}`;
      if (bridgeLastLogError !== msg) {
        bridgeLastLogError = msg;
        console.warn(`[BRIDGE] Gagal sinkron ke ${BRIDGE_TARGET_URL}: ${msg}`);
      }
      return;
    }

    const data = await resp.json();
    if (bridgeLastLogError) {
      bridgeLastLogError = '';
      console.log(`[BRIDGE] Terhubung kembali ke ${BRIDGE_TARGET_URL}`);
    }

    // Sinkronkan Stream Key & Judul yang dibuat di cPanel ke PC Studio lokal
    if (Array.isArray(data.registeredStreams)) {
      let changed = false;
      for (const remote of data.registeredStreams) {
        const key = String(remote && remote.streamKey ? remote.streamKey : '').trim();
        if (!key) continue;
        const existing = validStreams.get(key);
        if (!existing) {
          validStreams.set(key, {
            title: remote.title || `Channel ${key}`,
            active: false,
            startedAt: null,
            createdAt: remote.createdAt || new Date().toISOString()
          });
          changed = true;
        } else if (remote.title && existing.title !== remote.title && !existing.active) {
          existing.title = remote.title;
          changed = true;
        }
      }
      if (changed) saveStreamsToDisk();
    }

    // Sinkronkan tujuan Multistream (YouTube / FB / IG / Zoom) dari cPanel ke PC Studio lokal
    if (Array.isArray(data.restreamTargets)) {
      applyRemoteRestreamTargets(data.restreamTargets);
    }
  } catch (err) {
    const msg = err && err.message ? err.message : String(err);
    if (bridgeLastLogError !== msg) {
      bridgeLastLogError = msg;
      console.warn(`[BRIDGE] Menunggu koneksi ke ${BRIDGE_TARGET_URL}: ${msg}`);
    }
  } finally {
    bridgeSyncInFlight = false;
  }
}

let nms = null;
if (ENABLE_MEDIA_SERVER) {
  nms = new NodeMediaServer(nmsConfig);

  // Validasi & auto-deteksi Stream Key saat OBS / vMix / Playout mulai mengirim siaran
  nms.on('prePublish', (id, StreamPath) => {
    const segments = String(StreamPath || '').split('/').filter(Boolean);
    const appName = segments.length >= 2 ? segments[0] : 'live';
    const rawKey = segments[segments.length - 1] || '';

    if (!rawKey) {
      console.log(`[DITOLAK] Stream Path kosong: ${StreamPath}`);
      const session = nms.getSession(id);
      if (session) session.reject();
      return;
    }

    let matchedKey = findRegisteredKey(rawKey);
    if (!matchedKey) {
      if (STRICT_STREAM_KEYS) {
        console.log(`[DITOLAK] Stream Key tidak terdaftar: ${rawKey}`);
        const session = nms.getSession(id);
        if (session) session.reject();
        return;
      }
      // Auto-daftarkan siaran masuk dari vMix/OBS agar langsung terbaca di Monitor Preview
      matchedKey = rawKey;
      validStreams.set(matchedKey, {
        title: `Live Masuk (${rawKey})`,
        active: false,
        startedAt: null,
        app: appName,
        publishKey: rawKey,
        createdAt: new Date().toISOString()
      });
      saveStreamsToDisk();
      console.log(`[AUTO-REGISTER] Stream Key baru terdeteksi dari vMix/OBS: ${matchedKey}`);
    }

    const info = validStreams.get(matchedKey);
    info.active = true;
    info.app = appName;
    info.publishKey = rawKey;
    info.streamPath = StreamPath;
    info.startedAt = new Date().toISOString();
    console.log(`[ON AIR] ${info.title} (${appName}/${rawKey})`);
    pushBridgeSync();
  });

  nms.on('postPublish', (id, StreamPath) => {
    const segments = String(StreamPath || '').split('/').filter(Boolean);
    const rawKey = segments[segments.length - 1] || '';
    const matchedKey = findRegisteredKey(rawKey);
    if (matchedKey && validStreams.has(matchedKey)) {
      const info = validStreams.get(matchedKey);
      info.streamPath = StreamPath;
      startRecording(id, StreamPath, matchedKey, info.title);
      startMatchingRestreams(matchedKey, StreamPath);
    }
  });

  nms.on('donePublish', (id, StreamPath) => {
    stopRecording(id);
    const segments = String(StreamPath || '').split('/').filter(Boolean);
    const rawKey = segments[segments.length - 1] || '';
    const matchedKey = findRegisteredKey(rawKey);
    if (matchedKey && validStreams.has(matchedKey)) {
      stopMatchingRestreams(matchedKey);
      const info = validStreams.get(matchedKey);
      info.active = false;
      info.streamPath = null;
      info.startedAt = null;
      console.log(`[OFFLINE] ${matchedKey}`);
      pushBridgeSync();
    }
  });
}

async function hydrateStateFromDatabase() {
  const connected = await db.init();
  if (!connected) return;

  try {
    const dbAuth = await db.loadAuth();
    if (dbAuth) {
      authConfig = dbAuth;
    } else {
      await db.saveAuth(authConfig);
    }

    const dbSessions = await db.loadSessions();
    if (dbSessions) {
      activeSessions.clear();
      for (const [token, sess] of dbSessions.entries()) {
        activeSessions.set(token, sess);
      }
    }

    const dbStreams = await db.loadStreams();
    if (dbStreams && dbStreams.size > 0) {
      validStreams.clear();
      for (const [key, info] of dbStreams.entries()) {
        validStreams.set(key, info);
      }
    } else {
      await db.saveStreams(validStreams);
    }

    const dbRecordings = await db.loadRecordings();
    if (dbRecordings && Object.keys(dbRecordings).length > 0) {
      Object.assign(recordingsMeta, dbRecordings);
    }

    const dbRestreams = await db.loadRestreams();
    if (dbRestreams && dbRestreams.length > 0) {
      restreamTargets.length = 0;
      restreamTargets.push(...dbRestreams);
    }
    console.log(`[DB] Sinkronisasi awal selesai (${validStreams.size} stream, ${activeSessions.size} sesi aktif).`);
  } catch (err) {
    console.error('[WARN] Gagal memuat data awal dari MySQL:', err.message);
  }
}

async function startServer() {
  await hydrateStateFromDatabase();

  if (ENABLE_MEDIA_SERVER && nms) {
    nms.run();
  }

  app.listen(WEB_PORT, () => {
    console.log(`========================================================`);
    console.log(`Web & Studio  : http://localhost:${WEB_PORT}`);
    console.log(`Storage       : ${db.isEnabled() ? 'MySQL Database' : 'JSON Lokal (data/*.json)'}`);
    if (ENABLE_MEDIA_SERVER) {
      console.log(`RTMP Ingest   : rtmp://localhost:${RTMP_PORT}/live`);
      console.log(`HLS Server    : http://localhost:${HTTP_MEDIA_PORT}/live/<STREAM_KEY>/index.m3u8`);
      console.log(`FFmpeg Binary : ${ffmpegPath}`);
      if (BRIDGE_TARGET_URL && MEDIA_BRIDGE_SECRET) {
        console.log(`Hybrid Bridge : ${BRIDGE_TARGET_URL} (Media: ${MEDIA_PUBLIC_URL || 'auto'})`);
        pushBridgeSync();
        setInterval(pushBridgeSync, 4000);
      }
    } else {
      console.log(`Media Server  : Nonaktif (CPANEL_MODE / Web-Only)`);
      if (MEDIA_PUBLIC_URL) {
        console.log(`Hybrid Media  : ${MEDIA_PUBLIC_URL}`);
      }
    }
    console.log(`========================================================`);
  });
}

startServer();
