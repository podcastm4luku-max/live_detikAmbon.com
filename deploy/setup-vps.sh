#!/usr/bin/env bash
set -euo pipefail

DOMAIN="live.detikambon.com"
APP_DIR="/var/www/live-detikambon"

echo "=== 1. Update sistem & install dependensi (FFmpeg, Nginx, Certbot) ==="
sudo apt-get update -y
sudo apt-get install -y curl git ffmpeg nginx certbot python3-certbot-nginx ufw

echo "=== 2. Install Node.js 20 LTS & PM2 ==="
if ! command -v node >/dev/null 2>&1; then
  curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
  sudo apt-get install -y nodejs
fi
sudo npm install -g pm2

echo "=== 3. Install dependensi aplikasi di ${APP_DIR} ==="
cd "${APP_DIR}"
npm install --omit=dev

echo "=== 4. Pasang konfigurasi Nginx untuk ${DOMAIN} ==="
sudo cp "${APP_DIR}/deploy/nginx-live.detikambon.com.conf" "/etc/nginx/sites-available/${DOMAIN}"
sudo ln -sf "/etc/nginx/sites-available/${DOMAIN}" "/etc/nginx/sites-enabled/${DOMAIN}"
sudo rm -f /etc/nginx/sites-enabled/default
sudo nginx -t
sudo systemctl reload nginx

echo "=== 5. Buka Firewall (SSH 22, HTTP 80, HTTPS 443, RTMP 1935) ==="
sudo ufw allow 22/tcp
sudo ufw allow 80/tcp
sudo ufw allow 443/tcp
sudo ufw allow 1935/tcp
sudo ufw --force enable

echo "=== 6. Jalankan server live streaming 24 jam via PM2 ==="
pm2 start ecosystem.config.js
pm2 save
sudo env PATH=$PATH:/usr/bin pm2 startup systemd -u "$USER" --hp "$HOME" || true

echo "=== 7. Aktifkan SSL HTTPS gratis (Let's Encrypt) ==="
echo "Pastikan A Record ${DOMAIN} sudah mengarah ke IP VPS ini sebelum lanjut!"
sudo certbot --nginx -d "${DOMAIN}" --non-interactive --agree-tos --register-unsafely-without-email --redirect || {
  echo "[INFO] Certbot belum berhasil (mungkin DNS belum propagasi). Jalankan manual nanti:"
  echo "       sudo certbot --nginx -d ${DOMAIN}"
}

echo ""
echo "================================================================"
echo "  SELESAI! Platform Live Streaming aktif di:"
echo "  Live Studio   : https://${DOMAIN}"
echo "  Link Penonton : https://${DOMAIN}/watch.html?stream=ch1-live-2026"
echo "  RTMP vMix/OBS : rtmp://${DOMAIN}:1935/live"
echo "================================================================"
