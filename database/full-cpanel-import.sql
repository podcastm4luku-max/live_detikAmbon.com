-- ============================================================================
-- FULL IMPORT CPANEL (SCHEMA + DATA SEEDER) - LIVE DETIK AMBON
-- Cara pakai di cPanel:
--   1. Buka cPanel -> MySQL Databases -> buat database & user baru
--   2. Buka cPanel -> phpMyAdmin -> pilih database tersebut
--   3. Klik tab Import -> pilih file ini -> klik Go / Kirim
-- ============================================================================

SET NAMES utf8mb4;
SET time_zone = '+00:00';

-- 1. Tabel Akun Admin Studio
CREATE TABLE IF NOT EXISTS `users` (
  `id` INT UNSIGNED NOT NULL AUTO_INCREMENT,
  `username` VARCHAR(64) NOT NULL,
  `password_salt` VARCHAR(64) NOT NULL,
  `password_hash` VARCHAR(160) NOT NULL,
  `is_default_password` TINYINT(1) NOT NULL DEFAULT 1,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uniq_users_username` (`username`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 2. Tabel Sesi Login
CREATE TABLE IF NOT EXISTS `sessions` (
  `token` VARCHAR(128) NOT NULL,
  `username` VARCHAR(64) NOT NULL,
  `expires_at` BIGINT UNSIGNED NOT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`token`),
  KEY `idx_sessions_expires_at` (`expires_at`),
  KEY `idx_sessions_username` (`username`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 3. Tabel Stream Key / Channel Live Streaming
CREATE TABLE IF NOT EXISTS `streams` (
  `stream_key` VARCHAR(128) NOT NULL,
  `title` VARCHAR(255) NOT NULL,
  `created_at` VARCHAR(40) NOT NULL,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`stream_key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 4. Tabel Metadata Rekaman Siaran (MP4)
CREATE TABLE IF NOT EXISTS `recordings` (
  `filename` VARCHAR(255) NOT NULL,
  `title` VARCHAR(255) NOT NULL,
  `stream_key` VARCHAR(128) NOT NULL,
  `started_at` VARCHAR(40) DEFAULT NULL,
  `finished_at` VARCHAR(40) DEFAULT NULL,
  `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`filename`),
  KEY `idx_recordings_stream_key` (`stream_key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- 5. Tabel Tujuan Multistream / Restream
CREATE TABLE IF NOT EXISTS `restreams` (
  `id` VARCHAR(64) NOT NULL,
  `platform` VARCHAR(32) NOT NULL DEFAULT 'custom',
  `label` VARCHAR(128) NOT NULL,
  `source_key` VARCHAR(128) NOT NULL DEFAULT '*',
  `rtmp_url` VARCHAR(512) NOT NULL,
  `stream_key` VARCHAR(255) NOT NULL,
  `enabled` TINYINT(1) NOT NULL DEFAULT 1,
  `created_at` VARCHAR(40) NOT NULL,
  `updated_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_restreams_source_key` (`source_key`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ============================================================================
-- DATA AWAL (SEEDER)
-- ============================================================================

-- Akun Admin Bawaan: username = admin | password = DetikAmbon2026!
INSERT INTO `users` (`username`, `password_salt`, `password_hash`, `is_default_password`)
VALUES (
  'admin',
  'bb567df3f3d54bb95edc337cccf0dcc6',
  '0c4c2624b3b72f97d9e1f2c44ffc13460f26aefc432298cb0ac4fa41a8bf41d5ea3bbe5ad73f92a6a9fd1a8a52090bf1e45bc456b86fb6fcf5553615d0a76a65',
  1
)
ON DUPLICATE KEY UPDATE `username` = VALUES(`username`);

-- Channel / Stream Key Awal
INSERT INTO `streams` (`stream_key`, `title`, `created_at`)
VALUES
  ('ch1-live-2026', 'Siaran Langsung Channel 1', '2026-12-13T00:00:00.000Z'),
  ('berita-utama', 'Live Berita & Dialog', '2026-12-13T00:00:00.000Z')
ON DUPLICATE KEY UPDATE `title` = `title`;
