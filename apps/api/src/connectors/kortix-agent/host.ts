/**
 * Kortix's own MCP servers: Kortix Vault, the password manager and
 * authenticator an agent uses as its own; Kortix Agentic Payments, the payment
 * cards people give an agent (./payments.ts); Browser, whose accounts are
 * signed-in Platinum browser profiles people give agents (./browser/); Kortix
 * Toolbox (paid tools, no sign-in, ./toolbox.ts); and `kortix` (the Kortix API
 * itself, acting as the caller). Served by this API in-process, like the
 * Google servers (../google/host.ts): `../egress.ts` hands every request for
 * {@link KORTIX_AGENT_MCP_ORIGIN} to `dispatchKortixAgentMcp`, and the name
 * does not resolve in DNS, so a request that bypassed the egress fails closed.
 *
 * They are ordinary `mcp` connectors: grants, tool rules, approvals, held
 * calls and the audit log apply as for any connector. Each account's
 * credential is its own encrypted state (./state.ts); the model never sees it.
 */

export const KORTIX_AGENT_MCP_ORIGIN = 'https://agent.mcp.kortix.com';

/**
 * The calling session, as the gateway knows it. The gateway sets it on every
 * request to these servers, after any header a connector declares, so a
 * caller can never name another session. Empty outside a session.
 */
export const KORTIX_CALLER_SESSION_HEADER = 'x-kortix-caller-session';

/** Kortix Toolbox's connector slug: a platform connector in every project (sync.ts). */
export const TOOLBOX_CONNECTOR_SLUG = 'kortix_toolbox';

export const KORTIX_AGENT_SERVICES = ['vault', 'payments', 'browser', 'kortix', 'toolbox'] as const;
export type KortixAgentService = (typeof KORTIX_AGENT_SERVICES)[number];

const SERVICE_SET: ReadonlySet<string> = new Set(KORTIX_AGENT_SERVICES);

/** Earlier names of a service: the Vault was Kortix Vault until 2026-12-02. */
const SERVICE_ALIASES: Readonly<Record<string, KortixAgentService>> = { authenticator: 'vault' };

/** The connector slug each service installs as. */
export const KORTIX_AGENT_SLUGS: Record<KortixAgentService, string> = {
  vault: 'kortix_vault',
  payments: 'kortix_payments',
  browser: 'kortix_browser',
  kortix: 'kortix',
  toolbox: TOOLBOX_CONNECTOR_SLUG,
};

/** Each service's name, as people read it. */
export const KORTIX_AGENT_TITLES: Record<KortixAgentService, string> = {
  vault: 'Kortix Vault',
  payments: 'Kortix Agentic Payments',
  browser: 'Agent browser',
  kortix: 'Kortix',
  toolbox: 'Kortix Toolbox',
};

/** A service's earlier titles. An install writes the title into kortix.yaml, so a stored earlier title is an install's, never a person's. */
const EARLIER_TITLES: Readonly<Partial<Record<KortixAgentService, readonly string[]>>> = { browser: ['Browser'] };

/**
 * The name a connector shows. A Kortix agent connector installed under an earlier title (the
 * Agent browser, installed as "Browser" until 2026-12-06) or with no name shows its current
 * title; a name a person gave it stays. Any other connector shows its stored name.
 */
export function shownConnectorName(row: { name: string; providerType: string; config: unknown }): string {
  const service = row.providerType === 'mcp' ? kortixAgentServiceForUrl(String((row.config as { url?: unknown } | null)?.url ?? '')) : null;
  if (!service) return row.name;
  const name = row.name.trim();
  return !name || EARLIER_TITLES[service]?.includes(name) ? KORTIX_AGENT_TITLES[service] : row.name;
}

export function kortixAgentMcpUrl(service: KortixAgentService): string {
  return `${KORTIX_AGENT_MCP_ORIGIN}/${service}`;
}

/** The platform connectors in every project (sync.ts `withPlatformConnectors`), by slug. */
const PLATFORM_CONNECTOR_SERVICES: Readonly<Record<string, KortixAgentService>> = { kortix: 'kortix', [TOOLBOX_CONNECTOR_SLUG]: 'toolbox' };

/**
 * The kortix.yaml entry a platform connector gets when a person first saves a
 * rule on it: the slug, provider and server sync uses anyway. Null for any
 * other slug.
 */
export function platformConnectorEntry(slug: string): Record<string, unknown> | null {
  const service = PLATFORM_CONNECTOR_SERVICES[slug];
  return service ? { slug, provider: 'mcp', url: kortixAgentMcpUrl(service) } : null;
}

/** The service a Kortix agent MCP URL names, or `null` for any other URL. */
export function kortixAgentServiceForUrl(url: string | URL): KortixAgentService | null {
  let parsed: URL;
  try {
    parsed = typeof url === 'string' ? new URL(url) : url;
  } catch {
    return null;
  }
  if (parsed.origin !== KORTIX_AGENT_MCP_ORIGIN || parsed.search || parsed.hash) return null;
  const service = parsed.pathname.replace(/^\/+|\/+$/g, '');
  if (SERVICE_SET.has(service)) return service as KortixAgentService;
  return SERVICE_ALIASES[service] ?? null;
}

/**
 * Slugs only a Kortix agent server may take: kortix.yaml parsing and connector
 * writes refuse them for any other URL ({@link reservedKortixAgentSlugRefusal}),
 * so a gate may trust the slug alone. The Vault's also include its slug from
 * before 2026-12-02 (Agent Authenticator).
 */
const RESERVED_SLUGS: Readonly<Record<string, KortixAgentService>> = {
  'kortix-vault': 'vault',
  kortix_vault: 'vault',
  'kortix-agent-authenticator': 'vault',
  kortix_agent_authenticator: 'vault',
  'kortix-payments': 'payments',
  kortix_payments: 'payments',
  'kortix-browser': 'browser',
  kortix_browser: 'browser',
};

const reservedService = (slug: string): KortixAgentService | null =>
  Object.prototype.hasOwnProperty.call(RESERVED_SLUGS, slug) ? RESERVED_SLUGS[slug]! : null;

/** The Kortix agent service a reserved connector slug names (`kortix_vault` → `vault`), or null for any other slug. */
export const perCallerConnectorService = reservedService;

/** Why `slug` may not name this connector, or null when it may. */
export function reservedKortixAgentSlugRefusal(slug: string, provider: string, url: string | null | undefined): string | null {
  // The platform connectors (the Kortix API, Kortix Toolbox) exist once, under
  // their own slug: a second slug on their URL would run them under that
  // connector's rules instead of theirs.
  const target = provider === 'mcp' && url ? kortixAgentServiceForUrl(url) : null;
  if ((target === 'kortix' || target === 'toolbox') && slug !== KORTIX_AGENT_SLUGS[target]) {
    return `${KORTIX_AGENT_TITLES[target]} is built into every workspace as "${KORTIX_AGENT_SLUGS[target]}"; it cannot be added under another name`;
  }
  const service = reservedService(slug);
  if (!service) return null;
  if (provider === 'mcp' && url && kortixAgentServiceForUrl(url) === service) return null;
  return `"${slug}" is reserved for ${KORTIX_AGENT_TITLES[service]}; install it with \`kortix connectors catalog install kortix:${KORTIX_AGENT_SLUGS[service]}\``;
}

/**
 * Every agent may call these connectors without a `connectors:` grant: which
 * vault or wallet it reaches is decided by the accounts' sharing (each agent's
 * own vault is shared with it alone; a wallet with the agents a person picks),
 * so a grant would protect nothing. Tool rules (Allow / Ask / Block per agent)
 * still apply.
 */
export const isPerCallerConnectorSlug = (slug: string): boolean => reservedService(slug) !== null;

/**
 * The actions of a Kortix agent-identity connector that run as no account, so
 * the gateway resolves the connector without one for them. `always`: the
 * action that adds an account (the caller may have none yet), and the Browser's
 * `request_human`, `upload_file` and `downloads`, which act on whichever browser
 * the session has open.
 * `unnamed`: when the call names no account: the Browser connector's `open`,
 * `close` and `status` act on the session's own Platinum browser, a fresh one
 * with no saved login. Every other action needs an account. A call with no
 * account reaches no person's identity, so it runs as a read.
 */
const ACCOUNTLESS_ACTIONS: Partial<Record<KortixAgentService, { always: readonly string[]; unnamed: readonly string[] }>> = {
  browser: { always: ['create_account', 'request_human', 'upload_file', 'downloads', 'wait_captcha'], unnamed: ['open', 'close', 'status'] },
};

/** Whether some service runs `actionPath` with no account (a cheap check before the connector is loaded). */
export const mayRunAccountless = (actionPath: string): boolean =>
  Object.values(ACCOUNTLESS_ACTIONS).some((actions) => actions!.always.includes(actionPath) || actions!.unnamed.includes(actionPath));

/** Whether this call runs with no account: the connector at `baseUrl`, the action, and whether the call named an account. */
export function runsAccountless(baseUrl: string | null | undefined, actionPath: string, accountNamed: boolean): boolean {
  const service = baseUrl ? kortixAgentServiceForUrl(baseUrl) : null;
  const actions = service ? ACCOUNTLESS_ACTIONS[service] : undefined;
  return !!actions && (actions.always.includes(actionPath) || (!accountNamed && actions.unnamed.includes(actionPath)));
}
