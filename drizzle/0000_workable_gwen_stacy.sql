CREATE TABLE `health_checks` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`mailbox` text NOT NULL,
	`domain` text NOT NULL,
	`check` text NOT NULL,
	`status` text NOT NULL,
	`detail` text,
	`checked_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `inbound_log` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`mailbox` text NOT NULL,
	`uid` integer NOT NULL,
	`message_id` text NOT NULL,
	`issue_key` text,
	`kind` text NOT NULL,
	`received_at` text NOT NULL,
	`processed_at` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `inbound_log_message_id_unique` ON `inbound_log` (`message_id`);--> statement-breakpoint
CREATE TABLE `leads_cache` (
	`issue_key` text PRIMARY KEY NOT NULL,
	`space_key` text NOT NULL,
	`email` text,
	`first_name` text,
	`last_name` text,
	`company` text,
	`language` text,
	`source` text,
	`outreach_status` text,
	`next_send_at` text,
	`thread_message_ids` text,
	`updated_at` text NOT NULL
);
--> statement-breakpoint
CREATE TABLE `queue` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`space_key` text NOT NULL,
	`issue_key` text NOT NULL,
	`kind` text NOT NULL,
	`due_at` text NOT NULL,
	`payload` text,
	`state` text DEFAULT 'pending' NOT NULL
);
--> statement-breakpoint
CREATE TABLE `send_log` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`mailbox` text NOT NULL,
	`space_key` text NOT NULL,
	`issue_key` text NOT NULL,
	`recipient` text NOT NULL,
	`message_id` text NOT NULL,
	`kind` text NOT NULL,
	`template_id` text,
	`sent_at` text NOT NULL,
	`result` text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `send_log_message_id_unique` ON `send_log` (`message_id`);--> statement-breakpoint
CREATE TABLE `ui_seen` (
	`space_key` text NOT NULL,
	`issue_key` text NOT NULL,
	`seen_at` text NOT NULL,
	PRIMARY KEY(`space_key`, `issue_key`)
);
