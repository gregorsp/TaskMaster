CREATE TABLE `user_ai_model_settings` (
  `user_id` text NOT NULL,
  `provider` text NOT NULL,
  `model` text,
  `tool_model` text,
  `updated_at` integer NOT NULL,
  PRIMARY KEY (`user_id`, `provider`),
  FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE
);--> statement-breakpoint
CREATE TABLE `user_entity_ai_settings` (
  `user_id` text PRIMARY KEY NOT NULL,
  `enabled` integer DEFAULT 0 NOT NULL,
  `analysis_provider` text DEFAULT 'gwdg' NOT NULL,
  `auto_threshold` integer DEFAULT 80 NOT NULL,
  `question_threshold` integer DEFAULT 40 NOT NULL,
  `include_local_only` integer DEFAULT 0 NOT NULL,
  `external_providers_json` text DEFAULT '[]' NOT NULL,
  `updated_at` integer NOT NULL,
  FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE
);
