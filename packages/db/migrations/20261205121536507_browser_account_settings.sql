-- Migration: browser_account_settings
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
--
-- The Browser connector's per-account browser settings
-- (apps/api/src/connectors/kortix-agent/browser/settings.ts): proxy, display,
-- OS, locale, timezone, region and timeouts, applied at every browser open.
-- `browser_accounts` is the table the previous migration created, empty until
-- the `browser_accounts` flag is on. ADD COLUMN with a constant default is a
-- catalog-only change (no rewrite, no backfill); missing keys read as defaults.
-- A custom proxy's credentials are a project secret, never this column.
set lock_timeout = '2s';
set statement_timeout = '30s';

ALTER TABLE "kortix"."browser_accounts" ADD COLUMN "settings" jsonb DEFAULT '{}'::jsonb NOT NULL;
