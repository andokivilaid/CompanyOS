-- Migration: browser_account_proxy_credentials
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
--
-- A Browser account's custom proxy credentials move from a shared project
-- secret onto the account row, sealed with the project secret envelope
-- (apps/api/src/connectors/kortix-agent/browser/proxy-credentials.ts). One
-- nullable column: a catalog-only ADD COLUMN (no default, no rewrite, no
-- backfill). `browser_accounts` is empty until the `browser_accounts` flag is
-- on. The move of any existing secret into the column is NOT done here: it is
-- an idempotent pass of the Browser worker tick (it needs the envelope key).
-- Old code never reads the column.
set lock_timeout = '2s';
set statement_timeout = '30s';

ALTER TABLE "kortix"."browser_accounts" ADD COLUMN "proxy_credentials_enc" text;
