-- ============================================================================
-- SKEMA DATABASE MYSQL - LIVE DETIK AMBON
-- Kompatibel dengan MySQL 5.7+ / MySQL 8.0+ / MariaDB 10.3+ (cPanel phpMyAdmin)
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

-- 2. Tabel Sesi Login (bertahan meski aplikasi restart di cPanel / VPS)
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

-- 5. Tabel Tujuan Multistream / Restream (YouTube, Facebook, TikTok, dll.)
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
