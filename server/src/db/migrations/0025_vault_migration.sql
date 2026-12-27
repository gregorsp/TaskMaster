CREATE TABLE `vault_migration_settings` (
  `user_id` text PRIMARY KEY NOT NULL,
  `mode` text DEFAULT 'manual' NOT NULL,
  `updated_at` integer NOT NULL,
  FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE
);--> statement-breakpoint
CREATE TABLE `vault_migration_items` (
  `user_id` text NOT NULL,
  `domain` text NOT NULL,
  `source_id` text NOT NULL,
  `raw_path` text NOT NULL,
  `sha256` text NOT NULL,
  `status` text DEFAULT 'done' NOT NULL,
  `error` text,
  `migrated_at` integer NOT NULL,
  `legacy_cleaned_at` integer,
  PRIMARY KEY (`user_id`, `domain`, `source_id`),
  FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE
);--> statement-breakpoint
CREATE INDEX `idx_vault_migration_items_user_domain` ON `vault_migration_items` (`user_id`, `domain`);--> statement-breakpoint
CREATE TABLE `vault_migration_runs` (
  `id` text PRIMARY KEY NOT NULL,
  `user_id` text NOT NULL,
  `status` text DEFAULT 'running' NOT NULL,
  `total` integer DEFAULT 0 NOT NULL,
  `processed` integer DEFAULT 0 NOT NULL,
  `migrated` integer DEFAULT 0 NOT NULL,
  `skipped` integer DEFAULT 0 NOT NULL,
  `failed` integer DEFAULT 0 NOT NULL,
  `error` text,
  `started_at` integer NOT NULL,
  `finished_at` integer,
  FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE
);--> statement-breakpoint
CREATE INDEX `idx_vault_migration_runs_user` ON `vault_migration_runs` (`user_id`, `started_at`);
