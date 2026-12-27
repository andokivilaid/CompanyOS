-- Migration: review_waiting_notification_kind
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
-- Tune these down further for large/hot tables; raise statement_timeout only
-- for an operation you've deliberately reasoned about (e.g. a NOT VALID
-- constraint's later VALIDATE, or a batched backfill with its own paging).
set lock_timeout = '2s';
set statement_timeout = '30s';

-- Widen the inbox kind check by `review_waiting` (changes that wait for review,
-- flag `review_automation`, worker/jobs/review-reminders.ts). Runs after
-- 20261201180454209_chat_delivery_health and keeps its `channel_failed` and
-- `channel_recovered` kinds.
-- mixed-version-safe: the new check admits every kind the old check admitted; old code never writes `review_waiting`. New code checks the constraint before it writes the kind (reviewWaitingKindAccepted), so it skips the reminders on a database without this migration.
ALTER TABLE "kortix"."notifications" DROP CONSTRAINT "notifications_kind";--> statement-breakpoint
ALTER TABLE "kortix"."notifications" ADD CONSTRAINT "notifications_kind" CHECK ("kortix"."notifications"."kind" IN ('turn_done', 'turn_error', 'question', 'permission', 'shared', 'automation_failed', 'automation_recovered', 'capture_device_down', 'capture_device_recovered', 'mention', 'message', 'artifact_comment', 'channel_failed', 'channel_recovered', 'review_waiting')) NOT VALID;
-- Existing rows already satisfy the looser check; it binds every new row, so no VALIDATE scan runs.
