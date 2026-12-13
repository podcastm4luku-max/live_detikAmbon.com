const { spawn, execSync } = require('child_process');
const path = require('path');
const fs = require('fs');

const WEB_PORT = Number(process.env.WEB_PORT) || 3000;
const RTMP_PORT = Number(process.env.RTMP_PORT) || 1935;
const withServer = process.argv.includes('--with-server');

function loadEnvTunnel() {
  const envFile = path.join(__dirname, '.env.tunnel');
  if (!fs.existsSync(envFile)) return {};
  const out = {};
  const lines = fs.readFileSync(envFile, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
    out[key] = val;
  }
  return out;
}

function resolveCloudflared() {
  const localBin = path.join(__dirname, 'bin', process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared');
  if (fs.existsSync(localBin)) return localBin;
  try {
    const cmd = process.platform === 'win32' ? 'where cloudflared' : 'which cloudflared';
    const found = execSync(cmd, { stdio: ['ignore', 'pipe', 'ignore'] })
      .toString()
      .split(/\r?\n/)[0]
      .trim();
    if (found && fs.existsSync(found)) return found;
  } catch {
    // not in PATH
  }
  return null;
}

const cloudflaredPath = resolveCloudflared();
if (!cloudflaredPath) {
  console.error('[ERROR] cloudflared tidak ditemukan di bin/cloudflared.exe maupun PATH sistem.');
  process.exit(1);
}

const fileEnv = loadEnvTunnel();
const rawToken = process.env.CLOUDFLARE_TUNNEL_TOKEN || fileEnv.CLOUDFLARE_TUNNEL_TOKEN || '';
// Jika pengguna menempelkan seluruh perintah "cloudflared.exe service install eyJ...", ambil token eyJ... saja
const tokenMatch = rawToken.match(/eyJ[A-Za-z0-9_+=/.-]+/);
const tunnelToken = tokenMatch ? tokenMatch[0] : rawToken.trim();
const customDomain = process.env.PUBLIC_DOMAIN || fileEnv.PUBLIC_DOMAIN || 'live.detikambon.com';

let serverProc = null;
let tunnelProc = null;

function shutdown() {
  if (tunnelProc) tunnelProc.kill();
  if (serverProc) serverProc.kill();
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

function startTunnel() {
  if (tunnelToken) {
    console.log(`[TUNNEL] Menghubungkan Cloudflare Named Tunnel permanen (https://${customDomain}) ...`);
    tunnelProc = spawn(cloudflaredPath, ['tunnel', '--no-autoupdate', 'run', '--token', tunnelToken], {
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let announced = false;
    const handleNamedOutput = (chunk) => {
      const text = chunk.toString();
      if (/Registered tunnel connection/i.test(text) && !announced) {
        announced = true;
        console.log('');
        console.log('================================================================');
        console.log('  LIVE STREAMING ONLINE PERMANEN (HTTPS CLOUDFLARE TUNNEL)');
        console.log('================================================================');
        console.log(`  Live Studio   : https://${customDomain}`);
        console.log(`  Link Penonton : https://${customDomain}/watch.html?stream=ch1-live-2026`);
        console.log(`  RTMP vMix/OBS : rtmp://127.0.0.1:${RTMP_PORT}/live`);
        console.log('================================================================');
        console.log('  Tekan Ctrl + C untuk menghentikan siaran online.');
        console.log('================================================================');
        console.log('');
      } else if (/ERR|failed|invalid/i.test(text)) {
        process.stderr.write('[TUNNEL] ' + text);
      }
    };

    tunnelProc.stdout.on('data', handleNamedOutput);
    tunnelProc.stderr.on('data', handleNamedOutput);
  } else {
    console.log('[TUNNEL] Membuka Cloudflare Quick Tunnel ke http://127.0.0.1:' + WEB_PORT + ' ...');
    tunnelProc = spawn(cloudflaredPath, ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${WEB_PORT}`], {
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let announced = false;
    const handleOutput = (chunk) => {
      const text = chunk.toString();
      const match = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/i);
      if (match && !announced) {
        announced = true;
        const publicUrl = match[0];
        console.log('');
        console.log('================================================================');
        console.log('  LIVE STREAMING ONLINE (HTTPS) - SIAP DIBAGI KE WA / FB / HP');
        console.log('================================================================');
        console.log(`  Live Studio   : ${publicUrl}`);
        console.log(`  Link Penonton : ${publicUrl}/watch.html?stream=ch1-live-2026`);
        console.log(`  RTMP vMix/OBS : rtmp://127.0.0.1:${RTMP_PORT}/live`);
        console.log('================================================================');
        console.log('  Buka Link Live Studio di atas pada browser untuk mendapatkan');
        console.log('  tombol Bagikan WA / FB / YouTube dengan link HTTPS publik ini.');
        console.log('  Tekan Ctrl + C untuk menghentikan tunnel.');
        console.log('================================================================');
        console.log('');
      }
    };

    tunnelProc.stdout.on('data', handleOutput);
    tunnelProc.stderr.on('data', handleOutput);
  }

  tunnelProc.on('close', (code) => {
    console.log(`[TUNNEL] Cloudflare Tunnel berhenti (exit code ${code}).`);
    if (serverProc) serverProc.kill();
    process.exit(code || 0);
  });
}

if (withServer) {
  serverProc = spawn(process.execPath, [path.join(__dirname, 'server.js')], {
    stdio: 'inherit',
    env: {
      ...process.env,
      RTMP_PUBLIC_HOST: '127.0.0.1'
    }
  });
  serverProc.on('close', (code) => {
    if (tunnelProc) tunnelProc.kill();
    process.exit(code || 0);
  });
  setTimeout(startTunnel, 2000);
} else {
  startTunnel();
}
