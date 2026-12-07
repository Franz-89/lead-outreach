CREATE TABLE `inbound_retry` (
	`message_id` text PRIMARY KEY NOT NULL,
	`first_failed_at` text NOT NULL
);
