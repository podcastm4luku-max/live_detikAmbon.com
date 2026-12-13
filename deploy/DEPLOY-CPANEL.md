# Panduan Hosting & Database MySQL di cPanel (`live.detikambon.com`)

Panduan ini menyiapkan database MySQL, data seeder, dan aplikasi Node.js agar website `https://live.detikambon.com` dapat berjalan di **cPanel (Setup Node.js App + MySQL)**.

> **Catatan Penting soal Shared Hosting cPanel:**
> - **Yang berjalan 24 jam di cPanel:** Halaman Login (`/login`), Live Studio Dashboard, Halaman Penonton (`/watch.html`), API & Database MySQL (Akun Admin, Sesi Login, Daftar Stream Key, Metadata Rekaman, Daftar Restream).
> - **Yang tetap dibatasi Shared Hosting cPanel:** **RTMP Ingest (port `1935` untuk vMix/OBS)** dan **FFmpeg live transcoding** biasanya diblokir firewall/limit shared hosting. Karena itu `.env` memakai `CPANEL_MODE=true` agar aplikasi web tidak crash di cPanel. Untuk siaran RTMP mandiri 24 jam dari vMix/OBS, tetap disarankan VPS (lihat `deploy/DEPLOY-VPS.md`).

---

## Langkah 1 — Buat Database MySQL di cPanel
1. Login ke **cPanel** hosting Anda.
2. Buka menu **MySQL Databases** (atau **Manage My Databases**).
3. Buat **Database baru**, misalnya: `cpaneluser_livedetikambon`.
4. Buat **MySQL User baru** beserta password yang kuat.
5. Pada bagian **Add User To Database**, hubungkan user tersebut ke database baru dan centang **ALL PRIVILEGES** → klik **Make Changes**.

---

## Langkah 2 — Import Skema & Data Seeder ke phpMyAdmin
1. Di cPanel, buka menu **phpMyAdmin**.
2. Klik nama database yang baru dibuat di panel kiri.
3. Klik tab **Import**.
4. Pilih file **`database/full-cpanel-import.sql`** (sudah mencakup seluruh tabel + data awal admin & channel).
5. Klik **Import / Go**.

Tabel yang terbentuk otomatis:
- `users` — akun admin studio (bawaan: `admin` / `DetikAmbon2026!`)
- `sessions` — sesi login 7 hari (tidak logout saat app restart)
- `streams` — daftar channel & stream key (`ch1-live-2026`, `berita-utama`)
- `recordings` — metadata rekaman MP4
- `restreams` — daftar tujuan multistream

*(Alternatif via Terminal cPanel/SSH: jalankan `npm run db:seed` atau `npm run db:seed:local` setelah `.env` diisi.)*

---

## Langkah 3 — Upload File Proyek ke cPanel
Upload file/folder berikut ke folder aplikasi di cPanel (misalnya `/home/cpaneluser/live-detikambon`):
- `server.js`
- `package.json`
- `package-lock.json`
- `database/` (`db.js`, `schema.sql`, `seeder.sql`, `seed.js`, `full-cpanel-import.sql`)
- `public/` (`index.html`, `login.html`, `watch.html`)
- `.env.example` → salin/rename menjadi **`.env`**

*(Tidak perlu upload `node_modules/`, `bin/`, atau `media/`.)*

---

## Langkah 4 — Isi File `.env`
Edit file `.env` di folder aplikasi cPanel Anda:

```env
CPANEL_MODE=true
DB_HOST=localhost
DB_PORT=3306
DB_USER=cpaneluser_liveuser
DB_PASSWORD=password_mysql_anda
DB_NAME=cpaneluser_livedetikambon
PUBLIC_DOMAIN=live.detikambon.com
```

---

## Langkah 5 — Jalankan di cPanel → Setup Node.js App
1. Buka menu **Setup Node.js App** di cPanel → klik **Create Application**.
2. Isi pengaturan:
   - **Node.js version:** `20.x` (atau `18.x` / terbaru yang tersedia)
   - **Application mode:** `Production`
   - **Application root:** `live-detikambon` *(sesuai folder upload Anda)*
   - **Application URL:** `live.detikambon.com`
   - **Application startup file:** `server.js`
3. Klik **Create**, lalu klik tombol **Run NPM Install** (menginstal `express`, `mysql2`, dll.).
4. Klik **Restart** / **Start App**.

---

## Langkah 6 — Verifikasi Koneksi Database
Buka di browser:
- `https://live.detikambon.com/api/health`

Jika berhasil terhubung ke MySQL di cPanel, hasilnya akan menampilkan:
```json
{
  "ok": true,
  "mode": "cpanel",
  "mediaServer": false,
  "storage": "mysql",
  "dbConfigured": true,
  "streamsCount": 2
}
```
Lalu buka `https://live.detikambon.com/login` dan login dengan akun admin (`admin` / `DetikAmbon2026!`), kemudian segera ganti password lewat menu **Ganti Password**.
