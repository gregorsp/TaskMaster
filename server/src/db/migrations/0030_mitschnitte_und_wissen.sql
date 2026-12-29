ALTER TABLE `notes` ADD COLUMN `is_mitschnitt` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE `notes` ADD COLUMN `occasion` text;--> statement-breakpoint
ALTER TABLE `notes` ADD COLUMN `participants_json` text DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE `transcript_segments` ADD COLUMN `speaker` text;--> statement-breakpoint
CREATE TABLE `note_transcript_versions` (
  `id` text PRIMARY KEY NOT NULL,
  `note_id` text NOT NULL,
  `user_id` text NOT NULL,
  `version` integer NOT NULL,
  `text` text NOT NULL,
  `segments_json` text NOT NULL,
  `sha256` text NOT NULL,
  `origin` text NOT NULL,
  `created_at` integer NOT NULL,
  FOREIGN KEY (`note_id`) REFERENCES `notes` (`id`) ON DELETE CASCADE,
  FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE
);--> statement-breakpoint
CREATE UNIQUE INDEX `idx_note_transcript_versions_note_version` ON `note_transcript_versions` (`note_id`, `version`);--> statement-breakpoint
CREATE INDEX `idx_note_transcript_versions_user` ON `note_transcript_versions` (`user_id`);--> statement-breakpoint
CREATE TABLE `user_knowledge_settings` (
  `user_id` text PRIMARY KEY NOT NULL,
  `auto_evaluate_mitschnitte` integer DEFAULT 0 NOT NULL,
  `updated_at` integer NOT NULL,
  FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE
);--> statement-breakpoint
CREATE TABLE `knowledge_jobs` (
  `id` text PRIMARY KEY NOT NULL,
  `user_id` text NOT NULL,
  `kind` text NOT NULL,
  `target_key` text NOT NULL,
  `status` text DEFAULT 'pending' NOT NULL,
  `error` text,
  `attempts` integer DEFAULT 0 NOT NULL,
  `created_at` integer NOT NULL,
  `started_at` integer,
  `finished_at` integer,
  `updated_at` integer NOT NULL,
  FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE
);--> statement-breakpoint
CREATE INDEX `idx_knowledge_jobs_status_created` ON `knowledge_jobs` (`status`, `created_at`);--> statement-breakpoint
CREATE INDEX `idx_knowledge_jobs_user_status` ON `knowledge_jobs` (`user_id`, `status`);
