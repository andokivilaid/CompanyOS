-- Migration: one_tree_switch_undoing
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
-- Tune these down further for large/hot tables; raise statement_timeout only
-- for an operation you've deliberately reasoned about (e.g. a NOT VALID
-- constraint's later VALIDATE, or a batched backfill with its own paging).
set lock_timeout = '2s';
set statement_timeout = '30s';

-- A phase for a switch that is taken back: from then on its flag cannot be
-- stored. NOT VALID, and no validation later: the check it replaces allowed
-- less, so every row there passes.
-- mixed-version-safe: the new check allows every value the old one did, and a row exists only while an operator turns config_one_tree on. Nobody does before every API and worker process is new, so no old process meets the phase 'undoing'.

ALTER TABLE "kortix"."one_tree_switches" DROP CONSTRAINT "one_tree_switches_phase_check";--> statement-breakpoint
ALTER TABLE "kortix"."one_tree_switches" ADD CONSTRAINT "one_tree_switches_phase_check" CHECK ("kortix"."one_tree_switches"."phase" IN ('switching', 'undoing', 'settling')) NOT VALID;
