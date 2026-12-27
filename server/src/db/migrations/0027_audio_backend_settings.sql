CREATE TABLE `user_audio_settings` (
  `user_id` text PRIMARY KEY NOT NULL,
  `backend` text DEFAULT 'saia' NOT NULL,
  `local_endpoint` text,
  `local_model` text DEFAULT 'whisper-1' NOT NULL,
  `diarize` integer DEFAULT 1 NOT NULL,
  `parakeet_enabled` integer DEFAULT 0 NOT NULL,
  `prompt` text,
  `updated_at` integer NOT NULL,
  FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE
);--> statement-breakpoint
CREATE TABLE `transcript_revisions` (
  `id` text PRIMARY KEY NOT NULL,
  `recording_id` text NOT NULL,
  `revision` integer NOT NULL,
  `raw_path` text NOT NULL,
  `backend` text NOT NULL,
  `model` text,
  `provider_request_id` text,
  `created_at` integer NOT NULL,
  FOREIGN KEY (`recording_id`) REFERENCES `recordings` (`id`) ON DELETE CASCADE
);--> statement-breakpoint
CREATE INDEX `idx_transcript_revisions_recording` ON `transcript_revisions` (`recording_id`, `revision`);
