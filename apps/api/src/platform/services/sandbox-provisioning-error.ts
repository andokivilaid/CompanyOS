export type SandboxProvisioningFailureCategory =
  | 'provider-capacity'
  | 'git-auth'
  | 'invalid-secret-boundary-policy'
  | 'snapshot-too-large'
  | 'drives-unavailable'
  | 'sandbox-provider';

export interface SandboxProvisioningFailure {
  category: SandboxProvisioningFailureCategory;
  userMessage: string;
  isCapacity: boolean;
  isGitAuth: boolean;
  /**
   * The same input may succeed on a later attempt: the provider was at
   * capacity, rate limited, or answered a transient 5xx, or the Git host
   * refused a credential the next attempt resolves again. A transient failure
   * keeps the session's volume and is re-attempted by the next `/start`; every
   * other category is a configuration state that fails identically each time.
   */
  transient: boolean;
}

/** A /workspace volume that did not open because storage did not answer: the next `/start` retries it. */
export const WORKSPACE_VOLUME_UNREACHABLE_MESSAGE =
  '[workspace] This session’s workspace volume is not reachable right now, so the session did not start. Try again in a minute.';

/**
 * A sandbox template asks for a residential IP that cannot be served, so the
 * session did not start. A configuration state: never transient, never a
 * provider fault, and never a boot on the sandbox's own address.
 */
const RESIDENTIAL_PROXY_PREFIX = '[residential-proxy] ';
export const RESIDENTIAL_PROXY_NOT_OFFERED_MESSAGE =
  `${RESIDENTIAL_PROXY_PREFIX}This sandbox template asks for a residential IP, which this deployment does not offer, so the session did not start. ` +
  'Turn off residential_proxy in the sandbox template, or ask Kortix to enable it.';
export const RESIDENTIAL_PROXY_PLATINUM_ONLY_MESSAGE =
  `${RESIDENTIAL_PROXY_PREFIX}This sandbox template asks for a residential IP, which runs on Platinum only, and this session's sandbox provider is not Platinum, so it did not start. ` +
  'Switch the sandbox provider to Platinum, or turn off residential_proxy in the sandbox template.';

/** An environment's `network` restricts egress: only a provider that enforces it outside the box may run it. */
const NETWORK_POLICY_PREFIX = '[network-policy] ';
export const NETWORK_POLICY_PLATINUM_ONLY_MESSAGE =
  `${NETWORK_POLICY_PREFIX}This agent's environment restricts its network, which only Platinum enforces, and this session's sandbox provider is not Platinum, so it did not start. ` +
  'Switch the sandbox provider to Platinum, or remove `network` from the environment.';

export const SANDBOX_PROVIDER_CAPACITY_MESSAGE =
  'The sandbox provider is at capacity right now. Try again in a minute.';

export const SANDBOX_PROVIDER_FAILURE_MESSAGE =
  'The sandbox provider could not start this session. Try again.';

/** A failure before the provider was asked: the session's configuration, secrets or credential could not be read. */
export const SESSION_SETUP_FAILURE_MESSAGE =
  "Kortix could not read this session's configuration and secrets. Try again.";

export const SANDBOX_PROVIDER_STORAGE_FULL_MESSAGE =
  'The sandbox provider is out of storage, so no new session can start on it. ' +
  'Try again later, or ask a workspace admin to switch the sandbox provider in Customize → Settings → Sandbox.';

export const INVALID_SECRET_BOUNDARY_POLICY_MESSAGE =
  "A network-boundary secret in this project has an invalid outbound policy, so no session can start. " +
  'Two secrets cannot inject the same header for the same host. Fix the secret delivery settings — retrying will not help.';

export const SNAPSHOT_TOO_LARGE_MESSAGE =
  "This project's sandbox image is larger than the provider allows, so no session can start on it. " +
  'Slim the image down — retrying will not help.';

/**
 * The project's custom sandbox image is over the provider's snapshot ceiling.
 *
 * PERMANENT and user-fixable, and it used to be neither: with no pattern here it
 * fell through to `sandbox-provider`, whose copy blames the provider and tells
 * the user to "Try again" — for a build that can never succeed. Prod
 * 2026-09-16: a project's `kortix-tpl-` snapshot measured 10.04 GB against
 * Daytona's 10 GB cap, and every new Daytona session on that project either
 * sat in `provisioning` or came back with "The sandbox provider could not
 * start this session. Try again." The 40 MB it was over was nowhere in the
 * message, so there was nothing to act on.
 */
const SNAPSHOT_TOO_LARGE_PATTERN =
  /exceeds maximum allowed size|snapshot size .* exceeds|image (?:size )?too large|exceeds the maximum snapshot size/i;

/**
 * The provider organization's storage quota is full. Capacity, but not "a
 * minute": it frees only as the provider archives stopped boxes. Prod
 * 2026-10-06: Daytona answered "Total disk limit exceeded. Maximum allowed:
 * 40000GiB." to a pinned project for 13 hours, and every failed session said
 * "could not start this session. Try again."
 */
const STORAGE_FULL_PATTERN = /total disk limit exceeded|disk quota exceeded|storage quota exceeded/i;

const CAPACITY_PATTERN =
  /resource pool exhausted|too many starts in flight|no available runner|no runners available|no capacity|out of capacity|capacity exceeded|failed to place sandbox|rate ?limit|too many requests|maximum number of concurrent sandboxes|max(?:imum)? number of running sandboxes(?: on node)? reached|too many sandboxes starting on this node/i;

/**
 * A provider answer that says "not now" rather than "never": 429, or a 5xx a
 * later attempt can clear. Matches the status as each provider SDK prints it
 * (`-> 503 {...}`, `status code 502`, `HTTP 504`).
 */
const TRANSIENT_HTTP_PATTERN = /(?:->|\bstatus(?: code)?:?|\bHTTP(?:\/[\d.]+)?)\s*(?:429|500|502|503|504)\b/i;

/** git's answer when the credential cannot see the repository, or it is gone. */
export const REPOSITORY_NOT_FOUND_PATTERN = /repository '[^']*' not found/i;

/** git's own words only: another host's "access denied" or 403 (a registry, the provider) is not a Git failure. */
const GIT_AUTH_PATTERN =
  /could not read Username|terminal prompts disabled|Authentication failed|fatal: could not read|Invalid username or password|remote: Repository not found|unable to access '[^']*': The requested URL returned error: 40[13]|RPC failed; HTTP 40[13]|HTTP Basic: Access denied|Permission denied \(publickey\)/i;

/**
 * The project's own network-boundary config is unusable, so `resolveNetworkBoundaryBindings`
 * refuses the whole set before any provider is contacted.
 *
 * A Kortix-side configuration error, and it used to be indistinguishable from a provider fault:
 * with no pattern here it fell through to `sandbox-provider`, whose copy blames the provider and
 * says "Try again" — for a state where retrying can never succeed. Two secrets claiming the same
 * (host, header) is now rejected at save time, so this classifies the configs that predate that
 * check, plus the other policy throws (invalid consumer, missing policy, non-exact host).
 *
 * There is no longer a PROVIDER capability gap to distinguish it from: one mechanism serves
 * every provider, so
 * the `unsupported-secret-delivery` category is never produced. It stays on the wire contract
 * because sandbox rows written before this change still carry it.
 */
const INVALID_SECRET_BOUNDARY_POLICY_PATTERN =
  /both target .+ header |Network-boundary secret |Network-boundary delivery |invalid header injection/i;

/**
 * One policy per failure category: the copy a user sees (`FROM_RAW` — the
 * raw message, already prefix-stripped by the branch that knows the prefix),
 * and whether the same input can succeed on a later attempt. `isCapacity` and
 * `isGitAuth` derive from the category in `failure`.
 */
const FROM_RAW = Symbol('fromRaw');

const CATEGORY_POLICY: Record<
  SandboxProvisioningFailureCategory,
  { userMessage: string | typeof FROM_RAW; transient: boolean | ((rawMessage: string) => boolean) }
> = {
  'provider-capacity': { userMessage: SANDBOX_PROVIDER_CAPACITY_MESSAGE, transient: true },
  // Transient: a GitHub outage fails the token mint, and git then reports a
  // missing credential exactly as it reports a revoked one. The next attempt
  // resolves the credential again, which tells the two apart.
  'git-auth': {
    userMessage:
      "Kortix could not access this workspace's Git repository. If this continues, check its connection in Git settings. Try again.",
    transient: true,
  },
  'invalid-secret-boundary-policy': { userMessage: INVALID_SECRET_BOUNDARY_POLICY_MESSAGE, transient: false },
  'snapshot-too-large': { userMessage: SNAPSHOT_TOO_LARGE_MESSAGE, transient: false },
  'drives-unavailable': { userMessage: FROM_RAW, transient: (raw) => raw === WORKSPACE_VOLUME_UNREACHABLE_MESSAGE },
  'sandbox-provider': { userMessage: SANDBOX_PROVIDER_FAILURE_MESSAGE, transient: (raw) => TRANSIENT_HTTP_PATTERN.test(raw) },
};

/** One failure from its category's policy. */
function failure(
  category: SandboxProvisioningFailureCategory,
  rawMessage: string,
  userMessage?: string,
  transient?: boolean,
): SandboxProvisioningFailure {
  const policy = CATEGORY_POLICY[category];
  return {
    category,
    userMessage: userMessage ?? (policy.userMessage === FROM_RAW ? rawMessage : policy.userMessage),
    isCapacity: category === 'provider-capacity',
    isGitAuth: category === 'git-auth',
    transient: transient ?? (typeof policy.transient === 'function' ? policy.transient(rawMessage) : policy.transient),
  };
}

/**
 * Convert a provider or initialization error into one stable user contract.
 * The raw provider message remains in diagnostic metadata. It is not user copy.
 */
export function classifySandboxProvisioningFailure(error: unknown): SandboxProvisioningFailure {
  const rawMessage = error instanceof Error ? error.message : String(error);

  // Kortix Drive: the session's drives did not mount, so it did not start.
  // The message already says which drives and why (drives/service.ts). A
  // /workspace volume that did not open is the same class: storage the box
  // mounts (platform/services/workspace-volume.ts).
  const storagePrefix = ['[drives] ', '[workspace] '].find((p) => rawMessage.startsWith(p));
  if (storagePrefix) {
    return failure('drives-unavailable', rawMessage, rawMessage.slice(storagePrefix.length));
  }
  if (rawMessage.startsWith(RESIDENTIAL_PROXY_PREFIX)) {
    return failure('sandbox-provider', rawMessage, rawMessage.slice(RESIDENTIAL_PROXY_PREFIX.length), false);
  }
  if (rawMessage.startsWith(NETWORK_POLICY_PREFIX)) {
    return failure('sandbox-provider', rawMessage, rawMessage.slice(NETWORK_POLICY_PREFIX.length), false);
  }
  const isStorageFull = STORAGE_FULL_PATTERN.test(rawMessage);
  const isCapacity = isStorageFull || CAPACITY_PATTERN.test(rawMessage);
  const isGitAuth =
    !isCapacity && (GIT_AUTH_PATTERN.test(rawMessage) || REPOSITORY_NOT_FOUND_PATTERN.test(rawMessage));

  if (INVALID_SECRET_BOUNDARY_POLICY_PATTERN.test(rawMessage)) {
    return failure('invalid-secret-boundary-policy', rawMessage);
  }

  // Before the capacity branch: a provider at capacity is transient, this is
  // not, and a message that says "try again in a minute" for a 10 GB image is
  // worse than no message.
  if (SNAPSHOT_TOO_LARGE_PATTERN.test(rawMessage)) {
    return failure('snapshot-too-large', rawMessage);
  }

  if (isCapacity) {
    return failure('provider-capacity', rawMessage, isStorageFull ? SANDBOX_PROVIDER_STORAGE_FULL_MESSAGE : undefined);
  }

  if (isGitAuth) {
    return failure('git-auth', rawMessage);
  }

  return failure('sandbox-provider', rawMessage);
}

/**
 * A failure before the provider was asked (the box env build). The provider's
 * generic copy is replaced: the reads that failed (git, secrets, the database)
 * can succeed on the next `/start`, so it is transient. A specific category keeps its own copy.
 */
export function classifySessionSetupFailure(error: unknown): SandboxProvisioningFailure {
  const failure = classifySandboxProvisioningFailure(error);
  return failure.userMessage === SANDBOX_PROVIDER_FAILURE_MESSAGE
    ? { ...failure, userMessage: SESSION_SETUP_FAILURE_MESSAGE, transient: true }
    : failure;
}
