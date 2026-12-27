-- Migration: agent_fallback_chains
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
set lock_timeout = '2s';
set statement_timeout = '30s';

-- One agent's own model fallback chain: `{"<agent name>": {"models": [...], "fallbackOn": "transient"}}`.
-- An agent with no entry inherits the workspace's chain. A constant DEFAULT is
-- metadata-only (no table rewrite), and older API pods never name the column.
ALTER TABLE "kortix"."project_llm_routing_policies" ADD COLUMN "agent_fallbacks" jsonb DEFAULT '{}'::jsonb NOT NULL;
