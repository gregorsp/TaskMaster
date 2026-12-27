CREATE TABLE `user_ai_keys` (
  `user_id` text NOT NULL,
  `provider` text NOT NULL,
  `encrypted_key` text NOT NULL,
  `updated_at` integer NOT NULL,
  PRIMARY KEY (`user_id`, `provider`),
  FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE
);--> statement-breakpoint
INSERT OR IGNORE INTO `user_ai_keys` (`user_id`, `provider`, `encrypted_key`, `updated_at`)
SELECT `id`, `ai_provider`, `ai_key_encrypted`, COALESCE(`created_at`, 0)
FROM `users`
WHERE `ai_key_encrypted` IS NOT NULL
  AND `ai_key_encrypted` <> ''
  AND `ai_provider` IN ('gemini', 'deepseek');--> statement-breakpoint
UPDATE `users` SET `ai_key_encrypted` = NULL WHERE `ai_key_encrypted` IS NOT NULL;--> statement-breakpoint
CREATE TABLE `ai_jobs` (
  `id` text PRIMARY KEY NOT NULL,
  `user_id` text NOT NULL,
  `provider` text NOT NULL,
  `purpose` text NOT NULL,
  `status` text DEFAULT 'pending' NOT NULL,
  `attempts` integer DEFAULT 0 NOT NULL,
  `max_attempts` integer DEFAULT 3 NOT NULL,
  `next_attempt_at` integer NOT NULL,
  `request_encrypted` text,
  `result_encrypted` text,
  `error_code` text,
  `error_message` text,
  `http_status` integer,
  `retry_after_sec` integer,
  `created_at` integer NOT NULL,
  `updated_at` integer NOT NULL,
  `started_at` integer,
  `finished_at` integer,
  FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE
);--> statement-breakpoint
CREATE INDEX `idx_ai_jobs_status_next` ON `ai_jobs` (`status`, `next_attempt_at`);--> statement-breakpoint
CREATE INDEX `idx_ai_jobs_user_created` ON `ai_jobs` (`user_id`, `created_at`);--> statement-breakpoint
CREATE TABLE `ai_daily_usage` (
  `user_id` text NOT NULL,
  `provider` text NOT NULL,
  `day_key` text NOT NULL,
  `requests` integer DEFAULT 0 NOT NULL,
  PRIMARY KEY (`user_id`, `provider`, `day_key`),
  FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE
);
