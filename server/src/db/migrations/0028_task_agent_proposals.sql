CREATE TABLE `agent_proposals` (
  `id` text PRIMARY KEY NOT NULL,
  `user_id` text NOT NULL,
  `status` text DEFAULT 'pending' NOT NULL,
  `title` text NOT NULL,
  `provider` text,
  `model` text,
  `base_fingerprint` text NOT NULL,
  `digest` text NOT NULL,
  `action_count` integer NOT NULL,
  `expires_at` integer NOT NULL,
  `created_at` integer NOT NULL,
  `resolved_at` integer,
  `confirm_key` text,
  `selection_signature` text,
  `result_json` text,
  `error` text,
  FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE
);--> statement-breakpoint
CREATE INDEX `idx_agent_proposals_user_created` ON `agent_proposals` (`user_id`, `created_at`);--> statement-breakpoint
CREATE INDEX `idx_agent_proposals_user_status` ON `agent_proposals` (`user_id`, `status`);--> statement-breakpoint
CREATE TABLE `agent_proposal_actions` (
  `id` text PRIMARY KEY NOT NULL,
  `proposal_id` text NOT NULL,
  `position` integer NOT NULL,
  `type` text NOT NULL,
  `task_id` text,
  `input_json` text NOT NULL,
  `before_json` text,
  `after_json` text,
  `before_fingerprint` text,
  `summary` text NOT NULL,
  `effects_json` text NOT NULL,
  FOREIGN KEY (`proposal_id`) REFERENCES `agent_proposals` (`id`) ON DELETE CASCADE
);--> statement-breakpoint
CREATE INDEX `idx_agent_proposal_actions_proposal` ON `agent_proposal_actions` (`proposal_id`, `position`);
