import type {
  ConnectionShare,
  ProjectSecret,
  ProjectSecretsResponse,
  SecretConsumer,
  SecretDeliveryStatus,
  SecretDeliveryStrategy,
  SecretEgressPolicy,
} from '@kortix/sdk';

export type Requirement = 'required' | 'optional' | null;

/**
 * A project secret is `{ identifier, key, value }`. Which AGENT receives it is
 * the agent grant (by identifier, in kortix.yaml); which PEOPLE may use the
 * value is its audience (`sharedWith`, the same "Who can use it" as a connector
 * account). `identifier` is the unique handle; `key` (the env var name) is NOT
 * unique — two identifiers may share one.
 */
export interface SecretRow {
  identifier: string;
  key: string;
  requirement: Requirement;
  configured: boolean;
  system: boolean;
  readonly: boolean;
  purpose: string | null;
  canRotate: boolean;
  updatedAt: string | null;
  strategy: SecretDeliveryStrategy;
  consumer: SecretConsumer | null;
  deliveryStatus: SecretDeliveryStatus;
  egressPolicy: SecretEgressPolicy | null;
  requiresRotation: boolean;
  /** 'no_agent_grant' only when the API is certain. Null covers "unknown" too. */
  deliveryBlockedReason: 'no_agent_grant' | null;
  /** Who can use the shared value. Empty = everyone in the project. */
  sharedWith: ConnectionShare[];
  /** Enabled manifest agents admitted by identifier; unknown on older servers. */
  agents?: string[] | 'all' | null;
  /** False when it is shared with specific people and the viewer is not one of them. */
  usable: boolean;
  /** Kortix can no longer decrypt the shared value (`status: 'undecryptable'`). */
  undecryptable: boolean;
  /** The viewer's own active override, which their sessions read, cannot be
   *  decrypted (`mine.status: 'undecryptable'`). */
  mineUndecryptable: boolean;
}

/**
 * Normalize whatever the API gave us into the shape we expect. We're defensive
 * about: (a) older API builds that returned a bare array, (b) malformed
 * manifests that left required/optional missing.
 */
export function normalizeSecretsResponse(
  data: ProjectSecretsResponse | ProjectSecret[] | null | undefined,
): ProjectSecretsResponse {
  if (Array.isArray(data)) {
    return { items: data, required: [], optional: [] };
  }
  return {
    items: Array.isArray(data?.items) ? data!.items : [],
    required: Array.isArray(data?.required) ? data!.required : [],
    optional: Array.isArray(data?.optional) ? data!.optional : [],
    manifest_status: data?.manifest_status,
    manifest_path: data?.manifest_path,
    manifest_error: data?.manifest_error,
  };
}

export function buildRows(
  raw: ProjectSecretsResponse | ProjectSecret[] | null | undefined,
): SecretRow[] {
  const data = normalizeSecretsResponse(raw);
  const requirementByKey = new Map<string, Requirement>();
  for (const key of data.required) requirementByKey.set(key, 'required');
  for (const key of data.optional) {
    if (!requirementByKey.has(key)) requirementByKey.set(key, 'optional');
  }

  const toRow = (item: ProjectSecret, requirement: Requirement): SecretRow => ({
    identifier: item.identifier,
    key: item.name,
    requirement,
    configured: Boolean(item.configured),
    system: Boolean(item.system),
    readonly: Boolean(item.readonly),
    purpose: item.purpose ?? null,
    canRotate: Boolean(item.can_rotate),
    updatedAt: item.updated_at ?? null,
    strategy: item.strategy ?? 'runtime',
    consumer: item.consumer ?? (item.strategy === 'denied' ? null : 'sandbox'),
    deliveryStatus: item.delivery_status ?? (item.strategy === 'denied' ? 'disabled' : 'available'),
    egressPolicy: item.egress_policy ?? null,
    requiresRotation: Boolean(item.requires_rotation),
    deliveryBlockedReason: item.delivery_blocked_reason === 'no_agent_grant' ? 'no_agent_grant' : null,
    sharedWith: item.shared_with ?? [],
    agents: item.agents,
    usable: item.usable ?? true,
    undecryptable: item.status === 'undecryptable',
    mineUndecryptable: Boolean(item.mine?.active && item.mine.status === 'undecryptable'),
  });

  const rows: SecretRow[] = [];
  const keysWithRows = new Set<string>();
  for (const item of data.items) {
    rows.push(toRow(item, requirementByKey.get(item.name) ?? null));
    keysWithRows.add(item.name);
  }
  // Manifest-declared keys with NO stored secret under them yet → one
  // "not set" placeholder row, keyed by the key itself (identifier === key,
  // matching what creating it would default to).
  for (const [key, requirement] of requirementByKey) {
    if (keysWithRows.has(key)) continue;
    rows.push({
      identifier: key,
      key,
      requirement,
      configured: false,
      system: false,
      readonly: false,
      purpose: null,
      canRotate: false,
      updatedAt: null,
      strategy: 'runtime',
      consumer: 'sandbox',
      deliveryStatus: 'available',
      egressPolicy: null,
      requiresRotation: false,
      deliveryBlockedReason: null,
      sharedWith: [],
      usable: true,
      undecryptable: false,
      mineUndecryptable: false,
    });
  }

  const rank = (r: SecretRow) =>
    r.requirement === 'required' ? 0 : r.requirement === 'optional' ? 1 : 2;
  rows.sort(
    (a, b) =>
      rank(a) - rank(b) || a.key.localeCompare(b.key) || a.identifier.localeCompare(b.identifier),
  );
  return rows;
}
