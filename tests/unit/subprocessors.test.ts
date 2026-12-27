import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  PLATINUM_INFERENCE_UPSTREAMS,
  SUBPROCESSORS_CORE,
  SUBPROCESSORS_OPTIONAL,
} from '../../packages/shared/src/subprocessors';
import { gitOrEmpty } from '../src/fixtures/git-or-empty';
import { readRepoFile, REPO_ROOT } from '../src/fixtures/repo';

// The public subprocessor list (/legal/subprocessors, DPA Annex III) must name
// every third party that receives customer data, and nothing else. On
// 2026-12-04 it named 11 inference vendors that got no traffic, and Pipedream
// and Mailtrap, whose keys had left prod on 2026-11-11 and earlier.
//
// The prod API environment is the evidence: `apps/api/.env.prod` mirrors the
// prod Secrets Manager blob that the API, worker and gateway read
// (scripts/secrets-sm-parity.py), and dotenvx leaves key names in plain text.
// A key absent from the file is not set in prod. Procedure: the compliance skill.

type Use =
  /** The key lets prod send customer data to these rows' vendors. */
  | { rows: string[] }
  /** A third party's key that no code reads; why it is not a subprocessor. */
  | { unread: string }
  /** Must stay out of prod until this vendor has a row (and its notice ran). */
  | { needsRow: string }
  /** A Kortix setting, or a third party that gets no customer data; why. */
  | { not: string };

const PLATINUM_HOSTS = ['Scaleway SAS', 'PlanetScale, Inc.', 'Hivelocity, Inc.', 'Wasabi Technologies, LLC'];
const PLATINUM_INFERENCE = [...new Set(Object.values(PLATINUM_INFERENCE_UPSTREAMS))];

/** First match wins. Order specific prefixes before the catch-alls. */
const ENV_KEYS: [RegExp, Use][] = [
  [/^(AWS_|AUDIT_ARCHIVE_|KORTIX_(CAPTURE|CONFIG_ARCHIVE|PROJECT_SNAPSHOT)_)/, { rows: ['Amazon Web Services, Inc.'] }],
  [/^(SUPABASE_|DATABASE_URL$|AUTH_EMAIL_HOOK_SECRET$)/, { rows: ['Supabase, Inc.'] }],
  [/^(CLOUDFLARE_|CF_API_TOKEN$)/, { rows: ['Cloudflare, Inc.'] }],
  [/^PLATINUM_INFERENCE_/, { rows: PLATINUM_INFERENCE }],
  [/^PLATINUM_/, { rows: PLATINUM_HOSTS }],
  [/^DAYTONA_/, { needsRow: 'Daytona Platforms, Inc.: the Daytona sandbox provider was removed 2026-12-07 (#13923)' }],
  [/^(GITHUB_TOKEN$|KORTIX_GITHUB_APP_|MANAGED_GIT_GITHUB_)/, { rows: ['GitHub, Inc.'] }],
  [/^RESEND_/, { rows: ['Resend, Inc.'] }],
  [/^BETTERSTACK_/, { rows: ['Better Stack, Inc.'] }],
  [/^LANGFUSE_/, { rows: ['Langfuse GmbH'] }],
  [/^POSTHOG_/, { rows: ['PostHog, Inc.'] }],
  [/^(TAVILY|SERPER|FIRECRAWL)_/, { rows: ['Tavily; Serper; Firecrawl'] }],
  [/^STAAN_/, { needsRow: 'European Perspective SAS (Staan): held out 2026-12-09, the current offer keeps a US fallback' }],
  [/^TREG_/, { rows: ['Superdesign Dev Pty Ltd'] }],
  [/^TYPESAFE_/, { needsRow: 'TypeSafe (the agent chat thread router): no row yet, so prod never calls it (threadRouterNoticeServed)' }],
  [/^STRIPE_/, { rows: ['Stripe, Inc.'] }],
  [/^TELNYX_/, { rows: ['Telnyx LLC'] }],
  [/^COMPOSIO_/, { rows: ['Composio'] }],
  [/^EXPO_/, { rows: ['Expo (650 Industries, Inc.)'] }],
  [/^SLACK_/, { rows: ['Slack Technologies, LLC'] }],
  [/^MICROSOFT_APP_/, { rows: ['Microsoft Corporation'] }],

  [/^MAILTRAP_API_TOKEN$/, { needsRow: 'Mailtrap (Railsware): the email chain skips Mailtrap without this token' }],
  [/^PIPEDREAM_/, { needsRow: 'Pipedream, Inc.: retired 2026-11-11 (#12433)' }],
  [/^CODE_STORAGE_/, { needsRow: 'code.storage (Pierre): retired as the managed git backend' }],
  [/^DISCORD_/, { needsRow: 'Discord Inc.: the Discord channel uses a Kortix bot, as Slack does' }],
  [/^KORTIX_PLATINUM_RESIDENTIAL_PROXY$/, { needsRow: 'IPRoyal (residential IPs through Kortix Platinum)' }],
  [/^(OPENAI|OPENROUTER|ANTHROPIC|GEMINI|GROQ|XAI|MORPH|OPENCODE_ZEN)_API_KEY$/, { needsRow: 'a Kortix-held model key; managed models go through Platinum Inference' }],

  [/^MAILTRAP_FROM_/, { not: 'sender address and name; Mailtrap gets no mail without MAILTRAP_API_TOKEN' }],
  [/^REVENUECAT_WEBHOOK_SECRET$/, { not: 'verifies inbound RevenueCat webhooks; the mobile app ships no RevenueCat SDK' }],
  [/^POSTMAN_API_KEY$/, { not: 'reads the public Postman API catalog; no customer data' }],
  [/^QUALILOOP_/, { not: 'QualiLoop tests one Kortix-owned project with synthetic conversations' }],
  [/^DRATA_API_KEY$/, { not: 'compliance monitoring of Kortix infrastructure; no customer data' }],

  [/^(AGENTMAIL_API_KEY|HETZNER_API_KEY|RAPID_API_KEY|REALITY_DEFENDER_API_KEY)$/, { unread: 'stale secret' }],
  [/^(LIVEKIT|NOVU|QSTASH|REDIS)_/, { unread: 'stale secret' }],
  [/^CRON_(API_URL|TICK_SECRET)$/, { unread: 'stale secret' }],

  [/^(KORTIX_|INTERNAL_|LLM_GATEWAY_|CHANNELS_|MOBILE_|TUNNEL_)/, { not: 'Kortix setting' }],
  [
    /^(DOTENV_PUBLIC_KEY_PROD|PORT|API_KEY_SECRET|API_KEY_SECRET_PREVIOUS|ALLOWED_SANDBOX_PROVIDERS|FRONTEND_URL|CORS_ALLOWED_ORIGINS|ENCRYPTION_KEY|ENV_MODE|GATEWAY_INTERNAL_TOKEN|INTEGRATION_AUTH_PROVIDER|MCP_CREDENTIAL_ENCRYPTION_KEY|POOL_ENABLED|SCHEDULER_ENABLED|SESSION_LOG_BACKFILL|TRIGGER_WEBHOOK_SECRET)$/,
    { not: 'Kortix setting' },
  ],
];

/** Rows that no prod API key proves, and where the proof is instead. */
const OTHER_EVIDENCE: Record<string, { path?: string; note: string }> = {
  'Vercel Inc.': { path: 'apps/web/vercel.json', note: 'Vercel builds and serves apps/web' },
  Plain: { note: 'the support desk; no product code calls it (kortix-ai/company support/README.md)' },
  'Superdesign Dev Pty Ltd': {
    path: 'apps/api/src/connectors/kortix-agent/treg.ts',
    note: "Kortix Toolbox's catalog calls treg; on prod only from the row's effective date (tregNoticeServed), when TREG_API_TOKEN is set there",
  },
};

/** Where code reads environment variables; a key no file here names is unread. */
const READERS = [
  'apps/api/src',
  'apps/llm-gateway/src',
  'packages/llm-gateway/src',
  'packages/voice/src',
];

const rowNames = [...SUBPROCESSORS_CORE, ...SUBPROCESSORS_OPTIONAL].map((row) => row.name);

function prodKeys(): string[] {
  return readRepoFile('apps/api/.env.prod')
    .split('\n')
    .map((line) => /^([A-Z0-9_]+)=/.exec(line)?.[1])
    .filter((key): key is string => Boolean(key));
}

const useOf = (key: string) => ENV_KEYS.find(([pattern]) => pattern.test(key))?.[1];

describe('the subprocessor list', () => {
  const keys = prodKeys();

  it('reads the prod API environment', () => {
    expect(keys.length).toBeGreaterThan(50);
    expect(keys).toContain('PLATINUM_INFERENCE_API_KEY');
  });

  it('classifies every key of the prod API environment', () => {
    const unclassified = keys.filter((key) => !useOf(key));
    expect(unclassified, 'classify each new key in ENV_KEYS: a vendor key names its subprocessor row').toEqual([]);
  });

  it('names an existing row for every vendor key', () => {
    const missing = ENV_KEYS.flatMap(([pattern, use]) =>
      'rows' in use ? use.rows.filter((row) => !rowNames.includes(row)).map((row) => `${pattern}: ${row}`) : [],
    );
    expect(missing, 'add the row in packages/shared/src/subprocessors.ts (compliance skill: "Add a subprocessor")').toEqual([]);
  });

  it('sets no key in prod whose vendor has no row', () => {
    const blocked = keys.flatMap((key) => {
      const use = useOf(key);
      return use && 'needsRow' in use ? [`${key}: ${use.needsRow}`] : [];
    });
    expect(blocked, 'a vendor gets a row, and 30 days of notice, before prod holds its key').toEqual([]);
  });

  it('lists no vendor that prod no longer uses', () => {
    const used = new Set<string>();
    for (const key of keys) {
      const use = useOf(key);
      if (use && 'rows' in use) for (const row of use.rows) used.add(row);
    }
    const stale = rowNames.filter((row) => !used.has(row) && !OTHER_EVIDENCE[row]);
    expect(stale, 'delete the row of a vendor that gets no customer data (no notice needed)').toEqual([]);
  });

  it('cites evidence that exists for every row without a prod key', () => {
    for (const [row, evidence] of Object.entries(OTHER_EVIDENCE)) {
      expect(rowNames, row).toContain(row);
      if (evidence.path) expect(existsSync(resolve(REPO_ROOT, evidence.path)), evidence.path).toBe(true);
    }
  });

  it('maps every Platinum Inference upstream to a row', () => {
    expect(Object.keys(PLATINUM_INFERENCE_UPSTREAMS).length).toBeGreaterThan(0);
    for (const row of PLATINUM_INFERENCE) expect(rowNames, row).toContain(row);
  });

  it('keeps unread keys unread', () => {
    const unread = keys.filter((key) => {
      const use = useOf(key);
      return use !== undefined && 'unread' in use;
    });
    expect(unread.length).toBeGreaterThan(0);
    const read = gitOrEmpty([
      'grep', '-l', '-w', '-E', unread.join('|'), '--', ...READERS, ':!*.test.ts', ':!**/__tests__/**',
    ]);
    expect(read, 'code reads a key classified as unread: classify it as a vendor key and give the vendor a row').toEqual([]);
  });
});
