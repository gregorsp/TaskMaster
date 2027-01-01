ALTER TABLE `user_knowledge_settings` ADD COLUMN `auto_maintain_wiki` integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE TABLE `knowledge_task_suggestions` (
  `id` text PRIMARY KEY NOT NULL,
  `user_id` text NOT NULL,
  `source_key` text NOT NULL,
  `source_type` text NOT NULL,
  `source_kind` text DEFAULT '' NOT NULL,
  `source_title` text NOT NULL,
  `source_date` text,
  `input_sha256` text NOT NULL,
  `unit_id` text NOT NULL,
  `unit_text` text NOT NULL,
  `unit_quote` text DEFAULT '' NOT NULL,
  `unit_owner` text,
  `unit_anchor_json` text,
  `action` text NOT NULL,
  `status` text DEFAULT 'pending' NOT NULL,
  `info_reason` text,
  `target_task_id` text,
  `target_task_title` text,
  `target_task_fingerprint` text,
  `payload_json` text DEFAULT '{}' NOT NULL,
  `rationale` text,
  `result_json` text,
  `error` text,
  `created_at` integer NOT NULL,
  `resolved_at` integer,
  FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE
);--> statement-breakpoint
CREATE INDEX `idx_knowledge_task_suggestions_user_status` ON `knowledge_task_suggestions` (`user_id`, `status`);--> statement-breakpoint
CREATE INDEX `idx_knowledge_task_suggestions_user_source` ON `knowledge_task_suggestions` (`user_id`, `source_key`);--> statement-breakpoint
CREATE INDEX `idx_knowledge_task_suggestions_user_created` ON `knowledge_task_suggestions` (`user_id`, `created_at`);
