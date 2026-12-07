CREATE TABLE `events` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`type` text NOT NULL,
	`space_key` text,
	`issue_key` text,
	`at` text NOT NULL,
	`data` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `events_at_idx` ON `events` (`at`);--> statement-breakpoint
CREATE TABLE `webhook_status` (
	`webhook_id` text PRIMARY KEY NOT NULL,
	`state` text NOT NULL,
	`last_error` text,
	`at` text NOT NULL
);
