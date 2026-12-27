-- Migration: board_channels
--
-- SAFETY HEADER (house rules -- see packages/db/MIGRATIONS.md#zero-downtime-rules).
-- Tune these down further for large/hot tables; raise statement_timeout only
-- for an operation you've deliberately reasoned about (e.g. a NOT VALID
-- constraint's later VALIDATE, or a batched backfill with its own paging).
set lock_timeout = '2s';
set statement_timeout = '30s';

-- REVIEW THE GENERATED SQL BELOW. drizzle-kit writes it from the diff between
-- kortix.ts and the snapshot; it knows the target shape, not how to reach it
-- without downtime. Check the same list `migrate:create` prints:
--   [ ] Bare NOT NULL added to an existing populated table (needs a backfill first).
--   [ ] Plain CREATE INDEX / DROP INDEX on an EXISTING table -- move it to
--       `pnpm migrate:create <slug> --concurrent`; it blocks writes here.
--   [ ] New FK/constraint on an existing table -- add NOT VALID, VALIDATE after.
--   [ ] A DROP/RENAME/ALTER ... TYPE the generator proposed from a STALE
--       snapshot. Delete anything already applied by an earlier migration.
--   [ ] Any DROP/RENAME/ALTER ... TYPE/DROP NOT NULL needs the enforced line:
-- mixed-version-safe: agent_chats.agent_name and user_id lose NOT NULL. Old code writes only dm rows, which keep both (agent_chats_dm_fields_check), and old code never reads the new columns. Old code CAN read a channel row (agent_name and user_id null): its per-project agent_chats scans (agentSlugState lowercases every agent_name and throws on null, so an agent create on an old replica answers 500 in that workspace) and its lookups of a chat by a run or a session of a channel worker. No channel row exists until a person creates a channel, and only new code creates one, behind kortix_v2_ux (off by default). Channel routing jobs go on the queue agent-chat.channel-messages, which old replicas never claim, so an old replica never routes or drops a channel message.
--   Remaining risk: a workspace that creates a channel while old replicas still serve it, until the rollout replaces them. Rollout is dev-first; turn kortix_v2_ux on for a workspace only after every replica runs this release.
--   [ ] Any ALTER TYPE ... ADD VALUE needs:
-- enum-value-checked: <how you verified every env, including any faked baseline, has this value>

-- Channels on the Board (flag `kortix_v2_ux`, packages/api-contract/src/board.ts):
-- a channel is an agent_chats row with kind = 'channel' and no agent or person
-- of its own, so it shares the decoupled store of the Agent 1:1 (stored
-- messages, one hidden worker session per thread).
--
-- Expand only. The two new tables are empty, so their keys and index scan
-- nothing. The FKs to agent_chats take a brief SHARE ROW EXCLUSIVE lock
-- (bounded by lock_timeout). RLS on with no policy, as for the other
-- agent_chat tables. agent_chat_channels.project_id has no FK of its own:
-- chat_id cascades from agent_chats, whose project key deletes it with the
-- workspace (a key into projects would also need a workspaces twin).
-- `kind` has a constant default: metadata-only on PG >= 11, no rewrite. The
-- two checks are NOT VALID (no scan under ACCESS EXCLUSIVE); every existing row
-- passes, and the validate migration that follows checks them.

CREATE TABLE "kortix"."agent_chat_channels" (
	"chat_id" uuid PRIMARY KEY NOT NULL,
	"project_id" uuid NOT NULL,
	"name" text NOT NULL,
	"topic" text DEFAULT '' NOT NULL,
	"created_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "kortix"."agent_chat_channels" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "kortix"."agent_chat_members" (
	"chat_id" uuid NOT NULL,
	"agent_name" text NOT NULL,
	"added_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "agent_chat_members_chat_id_agent_name_pk" PRIMARY KEY("chat_id","agent_name")
);
--> statement-breakpoint
ALTER TABLE "kortix"."agent_chat_members" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "kortix"."agent_chats" ADD COLUMN "kind" text DEFAULT 'dm' NOT NULL;--> statement-breakpoint
ALTER TABLE "kortix"."agent_chats" ADD CONSTRAINT "agent_chats_kind_check" CHECK ("kortix"."agent_chats"."kind" in ('dm', 'channel')) NOT VALID;--> statement-breakpoint
ALTER TABLE "kortix"."agent_chats" ADD CONSTRAINT "agent_chats_dm_fields_check" CHECK ("kortix"."agent_chats"."kind" = 'channel' or ("kortix"."agent_chats"."agent_name" is not null and "kortix"."agent_chats"."user_id" is not null)) NOT VALID;--> statement-breakpoint
-- Deliberate (mixed-version-safe above): old code writes only dm rows, which keep both values (agent_chats_dm_fields_check).
-- squawk-ignore ban-drop-not-null
ALTER TABLE "kortix"."agent_chats" ALTER COLUMN "agent_name" DROP NOT NULL;--> statement-breakpoint
-- squawk-ignore ban-drop-not-null
ALTER TABLE "kortix"."agent_chats" ALTER COLUMN "user_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "kortix"."agent_chat_messages" ADD COLUMN "agent_name" text;--> statement-breakpoint
ALTER TABLE "kortix"."agent_chat_runs" ADD COLUMN "agent_name" text;--> statement-breakpoint
ALTER TABLE "kortix"."agent_chat_channels" ADD CONSTRAINT "agent_chat_channels_chat_id_agent_chats_chat_id_fk" FOREIGN KEY ("chat_id") REFERENCES "kortix"."agent_chats"("chat_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "kortix"."agent_chat_members" ADD CONSTRAINT "agent_chat_members_chat_id_agent_chats_chat_id_fk" FOREIGN KEY ("chat_id") REFERENCES "kortix"."agent_chats"("chat_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uniq_agent_chat_channels_name" ON "kortix"."agent_chat_channels" USING btree ("project_id","name");
