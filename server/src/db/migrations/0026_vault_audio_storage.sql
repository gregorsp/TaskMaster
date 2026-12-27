ALTER TABLE `recordings` ADD `raw_path` text;--> statement-breakpoint
ALTER TABLE `recordings` ADD `sha256` text;--> statement-breakpoint
ALTER TABLE `recordings` ADD `backend` text DEFAULT 'parakeet' NOT NULL;--> statement-breakpoint
ALTER TABLE `recordings` ADD `privacy` text DEFAULT 'local_only' NOT NULL;--> statement-breakpoint
ALTER TABLE `recordings` ADD `backend_model` text;--> statement-breakpoint
ALTER TABLE `recordings` ADD `provider_request_id` text;--> statement-breakpoint
ALTER TABLE `recordings` ADD `transcript_raw_path` text;--> statement-breakpoint
CREATE TABLE `vault_audio_blobs` (
  `user_id` text NOT NULL,
  `sha256` text NOT NULL,
  `raw_path` text NOT NULL,
  `byte_size` integer NOT NULL,
  `mime_type` text NOT NULL,
  `ref_count` integer DEFAULT 1 NOT NULL,
  `created_at` integer NOT NULL,
  PRIMARY KEY (`user_id`, `sha256`),
  FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE
);--> statement-breakpoint
ALTER TABLE `vault_migration_runs` ADD `audio_migrated` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `vault_migration_runs` ADD `audio_failed` integer DEFAULT 0 NOT NULL;
