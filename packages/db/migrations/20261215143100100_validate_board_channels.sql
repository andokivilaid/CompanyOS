-- Migration: validate_board_channels
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
set lock_timeout = '2s';
set statement_timeout = '30s';

-- VALIDATE takes SHARE UPDATE EXCLUSIVE: reads and writes continue while it scans.
ALTER TABLE "kortix"."agent_chats" VALIDATE CONSTRAINT "agent_chats_kind_check";
ALTER TABLE "kortix"."agent_chats" VALIDATE CONSTRAINT "agent_chats_dm_fields_check";
