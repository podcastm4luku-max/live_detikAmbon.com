const express = require('express');
const NodeMediaServer = require('node-media-server');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { execSync } = require('child_process');

const app = express();
app.set('trust proxy', 1);
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const WEB_PORT = Number(process.env.WEB_PORT) || 3000;
const RTMP_PORT = Number(process.env.RTMP_PORT) || 1935;
const HTTP_MEDIA_PORT = Number(process.env.HTTP_MEDIA_PORT) || 8000;

const DATA_DIR = path.join(__dirname, 'data');
const STREAMS_FILE = path.join(DATA_DIR, 'streams.json');
const MEDIA_ROOT = path.join(__dirname, 'media');

// Pastikan working directory berada di folder proyek agar mediaroot relatif ('./media')
// aman untuk FFmpeg tee muxer di Windows (menghindari backslash/spasi/colon path absolut)
process.chdir(__dirname);

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(MEDIA_ROOT, { recursive: true });

// Sajikan file HLS (.m3u8 & .ts) langsung di port web yang sama (/hls/...)
// agar 100% kompatibel dengan HTTPS (Cloudflare Tunnel / Nginx VPS) tanpa Mixed Content
app.use('/hls', (req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  if (req.path.endsWith('.m3u8')) {
    res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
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

function getRtmpHostFromRequest(req) {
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
app.post('/api/keys', (req, res) => {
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

  const origin = getOriginFromRequest(req);
  const rtmpHost = getRtmpHostFromRequest(req);
  res.status(201).json({
    streamKey: key,
    title,
    rtmpUrl: `rtmp://${rtmpHost}:${RTMP_PORT}/live`,
    hlsUrl: `${origin}/hls/live/${encodeURIComponent(key)}/index.m3u8`,
    watchUrl: `/watch.html?stream=${encodeURIComponent(key)}`
  });
});

// API untuk menghapus Stream Key
app.delete('/api/keys/:key', (req, res) => {
  const key = req.params.key;
  if (!validStreams.has(key)) {
    return res.status(404).json({ error: 'Stream Key tidak ditemukan.' });
  }
  validStreams.delete(key);
  saveStreamsToDisk();
  res.json({ deleted: true, streamKey: key });
});

// API daftar channel & status LIVE untuk halaman Studio & Penonton
app.get('/api/streams', (req, res) => {
  const origin = getOriginFromRequest(req);
  const rtmpHost = getRtmpHostFromRequest(req);
  const list = [];
  for (const [key, info] of validStreams.entries()) {
    const appName = info.app || 'live';
    const mediaKey = info.publishKey || key;
    list.push({
      streamKey: key,
      title: info.title,
      active: info.active,
      startedAt: info.startedAt || null,
      rtmpUrl: `rtmp://${rtmpHost}:${RTMP_PORT}/${appName}`,
      hlsUrl: `${origin}/hls/${appName}/${encodeURIComponent(mediaKey)}/index.m3u8`,
      watchUrl: `/watch.html?stream=${encodeURIComponent(key)}`
    });
  }
  res.json(list);
});

// API info konfigurasi server
app.get('/api/config', (req, res) => {
  const rtmpHost = getRtmpHostFromRequest(req);
  res.json({
    rtmpUrl: `rtmp://${rtmpHost}:${RTMP_PORT}/live`,
    rtmpPort: RTMP_PORT,
    httpMediaPort: HTTP_MEDIA_PORT,
    webPort: WEB_PORT
  });
});

// Konfigurasi RTMP Ingest + HLS Output (mendukung path /live dan /live2 untuk vMix & OBS)
const hlsTaskOptions = {
  hls: true,
  hlsFlags: '[hls_time=2:hls_list_size=4:hls_flags=delete_segments]',
  hlsKeep: false
};

const nmsConfig = {
  logType: 2,
  rtmp: {
    port: RTMP_PORT,
    chunk_size: 60000,
    gop_cache: true,
    ping: 30,
    ping_timeout: 60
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

const nms = new NodeMediaServer(nmsConfig);
const STRICT_STREAM_KEYS = process.env.STRICT_STREAM_KEYS === 'true';

function findRegisteredKey(rawKey) {
  if (validStreams.has(rawKey)) return rawKey;
  const lower = rawKey.toLowerCase();
  for (const existingKey of validStreams.keys()) {
    if (existingKey.toLowerCase() === lower) return existingKey;
  }
  return null;
}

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
  info.startedAt = new Date().toISOString();
  console.log(`[ON AIR] ${info.title} (${appName}/${rawKey})`);
});

nms.on('donePublish', (id, StreamPath) => {
  const segments = String(StreamPath || '').split('/').filter(Boolean);
  const rawKey = segments[segments.length - 1] || '';
  const matchedKey = findRegisteredKey(rawKey);
  if (matchedKey && validStreams.has(matchedKey)) {
    const info = validStreams.get(matchedKey);
    info.active = false;
    info.startedAt = null;
    console.log(`[OFFLINE] ${matchedKey}`);
  }
});

nms.run();

app.listen(WEB_PORT, () => {
  console.log(`========================================================`);
  console.log(`Web & Studio  : http://localhost:${WEB_PORT}`);
  console.log(`RTMP Ingest   : rtmp://localhost:${RTMP_PORT}/live`);
  console.log(`HLS Server    : http://localhost:${HTTP_MEDIA_PORT}/live/<STREAM_KEY>/index.m3u8`);
  console.log(`FFmpeg Binary : ${ffmpegPath}`);
  console.log(`========================================================`);
});
