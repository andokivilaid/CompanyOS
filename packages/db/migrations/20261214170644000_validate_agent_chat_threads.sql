-- Migration: validate_agent_chat_threads
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
set lock_timeout = '2s';
set statement_timeout = '30s';

-- VALIDATE takes SHARE UPDATE EXCLUSIVE: reads and writes continue while it scans.
ALTER TABLE "kortix"."agent_chat_messages" VALIDATE CONSTRAINT "agent_chat_messages_source_check";
ALTER TABLE "kortix"."agent_chat_runs" VALIDATE CONSTRAINT "agent_chat_runs_trigger_check";
