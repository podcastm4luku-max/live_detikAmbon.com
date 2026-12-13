-- ============================================================================
-- DATA SEEDER MYSQL - LIVE DETIK AMBON
-- Jalankan setelah schema.sql (aman dijalankan berulang kali / idempoten)
-- ============================================================================

SET NAMES utf8mb4;

-- 1. Akun Admin Bawaan
--    Username : admin
--    Password : DetikAmbon2026!
--    (Segera ganti password melalui menu Live Studio setelah login pertama)
INSERT INTO `users` (`username`, `password_salt`, `password_hash`, `is_default_password`)
VALUES (
  'admin',
  'bb567df3f3d54bb95edc337cccf0dcc6',
  '0c4c2624b3b72f97d9e1f2c44ffc13460f26aefc432298cb0ac4fa41a8bf41d5ea3bbe5ad73f92a6a9fd1a8a52090bf1e45bc456b86fb6fcf5553615d0a76a65',
  1
)
ON DUPLICATE KEY UPDATE `username` = VALUES(`username`);

-- 2. Channel / Stream Key Awal
INSERT INTO `streams` (`stream_key`, `title`, `created_at`)
VALUES
  ('ch1-live-2026', 'Siaran Langsung Channel 1', '2026-12-13T00:00:00.000Z'),
  ('berita-utama', 'Live Berita & Dialog', '2026-12-13T00:00:00.000Z')
ON DUPLICATE KEY UPDATE `title` = `title`;
