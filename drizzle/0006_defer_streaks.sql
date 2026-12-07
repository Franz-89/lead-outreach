CREATE TABLE `defer_streaks` (
	`issue_key` text PRIMARY KEY NOT NULL,
	`reason` text NOT NULL,
	`days` integer NOT NULL,
	`last_day` text NOT NULL
);
