# Panduan Deploy ke VPS (`https://live.detikambon.com`)

Panduan ini membuat **`https://live.detikambon.com`** aktif 24 jam di VPS Ubuntu sementara website utama **`detikambon.com`** tetap berjalan normal di cPanel Rumahweb.

---

## Langkah 1 — Arahkan Subdomain ke IP VPS (di cPanel Rumahweb)
1. Buka **cPanel → Tools → Zone Editor → Manage** pada `detikambon.com`.
2. Ketik `live` di kotak **Filter by name**, lalu klik filter **`A`**.
3. Klik **Edit** pada baris **`live.detikambon.com.`** (dan `www.live.detikambon.com.`):
   - Ubah Record dari `202.10.43.74` menjadi **IP VPS Ubuntu** kamu.
   - Klik **Save Record**.
4. *(Website utama `detikambon.com.` tetap di `202.10.43.74` dan tidak terpengaruh.)*

---

## Langkah 2 — Upload Folder Proyek ke VPS
Di komputer Windows (PowerShell), salin file proyek ke VPS (ganti `IP_VPS` dengan IP VPS kamu):

```powershell
ssh root@IP_VPS "mkdir -p /var/www/live-detikambon"
scp -r "f:\aplikasi live straiming\package.json" "f:\aplikasi live straiming\server.js" "f:\aplikasi live straiming\ecosystem.config.js" "f:\aplikasi live straiming\public" "f:\aplikasi live straiming\deploy" root@IP_VPS:/var/www/live-detikambon/
```

*(Folder `node_modules/`, `media/`, dan `bin/` tidak perlu di-upload karena akan terpasang otomatis versi Linux di VPS.)*

---

## Langkah 3 — Jalankan Script Setup di VPS
Login ke VPS via SSH lalu jalankan:

```bash
ssh root@IP_VPS
cd /var/www/live-detikambon
chmod +x deploy/setup-vps.sh
./deploy/setup-vps.sh
```

Script di atas otomatis:
- Menginstal **Node.js 20 LTS**, **FFmpeg**, **Nginx**, **Certbot SSL**, dan **PM2**
- Membuka port firewall **`80`**, **`443`** (HTTPS), dan **`1935`** (RTMP)
- Mengaktifkan SSL **HTTPS gratis (Let's Encrypt)** untuk `https://live.detikambon.com`
- Menjalankan server 24 jam dengan PM2 (otomatis menyala lagi jika VPS restart)

---

## Langkah 4 — Setting vMix & OBS Studio
- **vMix → Streaming Settings**:
  - **Destination**: `Custom RTMP Server`
  - **URL**: `rtmp://live.detikambon.com:1935/live`
  - **Stream Name or Key**: `ch1-live-2026` *(atau Stream Key yang kamu buat di `https://live.detikambon.com`)*
- **OBS Studio → Settings → Stream**:
  - **Service**: `Custom...`
  - **Server**: `rtmp://live.detikambon.com:1935/live`
  - **Stream Key**: `ch1-live-2026`

---

## Perintah Penting di VPS (PM2)
- Cek status server: `pm2 status`
- Lihat log siaran masuk: `pm2 logs live-detikambon`
- Restart server: `pm2 restart live-detikambon`

> **Catatan Keamanan:** Pada `ecosystem.config.js`, `STRICT_STREAM_KEYS` disetel ke `'true'` agar di VPS publik hanya Stream Key yang terdaftar di Live Studio yang diizinkan siaran (mencegah orang asing membajak server RTMP kamu).
