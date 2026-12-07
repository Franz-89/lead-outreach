CREATE TABLE `mailbox_state` (
	`mailbox` text PRIMARY KEY NOT NULL,
	`last_uid` integer DEFAULT 0 NOT NULL,
	`uid_validity` text
);
