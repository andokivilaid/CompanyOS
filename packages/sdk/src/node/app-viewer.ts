/**
 * Kortix Apps — the viewer, on the App's server.
 *
 * The Apps gate signs an identity into every proxied request
 * (`x-kortix-app-viewer`) and, for an API-scoped App, the viewer's token
 * alongside it (`x-kortix-app-viewer-token`). An App verifies the first with
 * the per-App secret Kortix injects at deploy (`KORTIX_APP_VIEWER_SECRET`) and
 * knows exactly who is looking — with no login of its own and no round trip:
 *
 * ```ts
 * const viewer = await readAppViewer(request);
 * if (!viewer) return new Response('Not found', { status: 404 });
 * const dashboards = await listFor(viewer.userId, viewer.groupIds);
 * ```
 *
 * and, when the App may act as them on the Kortix API:
 *
 * ```ts
 * const kortix = await createAppViewerKortix(request, { backendUrl });
 * await kortix.projects.list();   // as the viewer, with the viewer's role
 * ```
 *
 * A forged header cannot survive: the gate deletes any client-supplied copy
 * before forwarding, and this function refuses anything the App's own secret
 * does not sign. With no secret configured it returns `null` — an App never
 * trusts an unverified identity.
 */
import { b64url, fromB64url } from './b64url';
import { createScopedKortix } from './scoped-client';
import type { Kortix } from '../core/client/kortix';
import { agentActsForPerson, type KortixMemberAgent } from '../core/auth/kortix-member';

export const APP_VIEWER_HEADER = 'x-kortix-app-viewer';
export const APP_VIEWER_TOKEN_HEADER = 'x-kortix-app-viewer-token';
export const APP_VIEWER_SECRET_ENV = 'KORTIX_APP_VIEWER_SECRET';

export interface KortixAppViewer {
  userId: string;
  email: string | null;
  /** Display name from the viewer's profile. Null from an older gate. */
  name?: string | null;
  /** Profile picture URL. Null from an older gate. */
  picture?: string | null;
  groupIds: string[];
  /** Names of the same groups, unique within the account. Empty from an older gate. */
  groups?: string[];
  /** The viewer's account role: `owner`, `admin` or `member`. Null from an older gate. */
  role?: string | null;
  /** The project that owns the App. Null from an older gate. */
  projectId?: string | null;
  accountId: string;
  appId: string;
  /** The App's access mode when the gate authorized this request. */
  accessMode: string;
  /** The viewer's App-scoped Kortix bearer, or null for an identity-only App. */
  token: string | null;
  /** When the signed identity expires (the gate re-signs on every request). */
  expiresAt: Date;
  /**
   * The agent making the request. Absent on a person's own request. `userId`
   * is the agent's service account (My Kortix: its person, `actsForPerson`);
   * `agent.onBehalfOf` records who asked.
   */
  agent?: KortixMemberAgent;
  /**
   * Set on the run of an App action a person approved first (the agent's
   * connector rule asked). Absent on every other request.
   */
  approval?: KortixAppApproval;
}

/** The approval behind an App action's run. */
export interface KortixAppApproval {
  /** The held call's execution id in Kortix. */
  executionId: string;
  /** The Kortix user who approved it. Null when Kortix did not record one. */
  approvedBy: string | null;
}

export interface ReadAppViewerOptions {
  /** Defaults to `process.env.KORTIX_APP_VIEWER_SECRET`. */
  secret?: string;
}

function envSecret(): string | undefined {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
  return env?.[APP_VIEWER_SECRET_ENV];
}

/** Length-independent compare — never returns early on the first differing byte. */
function equal(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

interface SignedPayload {
  v: number;
  appId: string;
  userId: string;
  email: string | null;
  name?: string | null;
  picture?: string | null;
  groupIds: string[];
  groups?: string[];
  role?: string | null;
  projectId?: string | null;
  accountId: string;
  accessMode: string;
  agent?: { serviceAccountId?: unknown; name?: unknown; sessionId?: unknown; onBehalfOfUserId?: unknown } | null;
  approval?: { executionId?: unknown; approvedBy?: unknown } | null;
  iat: number;
  exp: number;
}

/**
 * The verified Kortix viewer behind this request, or `null` when there is none
 * (a public App, a signed-out visitor, or no secret configured).
 */
export async function readAppViewer(
  request: Request,
  options: ReadAppViewerOptions = {},
): Promise<KortixAppViewer | null> {
  const secret = options.secret ?? envSecret();
  if (!secret) return null;
  const raw = request.headers.get(APP_VIEWER_HEADER);
  if (!raw) return null;
  const [payloadB64, sig, extra] = raw.split('.');
  if (!payloadB64 || !sig || extra) return null;

  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const message = new TextEncoder().encode(`kortix-app-viewer:v1\0${payloadB64}`);
  const expected = b64url(new Uint8Array(await crypto.subtle.sign('HMAC', key, message)));
  if (!equal(sig, expected)) return null;

  let payload: SignedPayload;
  try {
    payload = JSON.parse(new TextDecoder().decode(fromB64url(payloadB64))) as SignedPayload;
  } catch {
    return null;
  }
  if (payload.v !== 1 || typeof payload.userId !== 'string' || !payload.userId) return null;
  if (typeof payload.exp !== 'number' || payload.exp * 1000 <= Date.now()) return null;
  /*
   * A malformed field is refused, never coerced.
   *
   * Reading a non-array `groupIds` as `[]` would hand the App a viewer with
   * their group memberships silently missing — which reads to the App as "this
   * person is in no groups" and quietly removes whatever group grants gave
   * them. No viewer at all is the honest answer, and the one an App is already
   * written to handle. (Found from the consumer side: sampleco-dashboards
   * asserts that a signed payload which is not a statement about a person is
   * refused.)
   */
  if (payload.groupIds !== undefined) {
    if (!Array.isArray(payload.groupIds)) return null;
    if (payload.groupIds.some((id) => typeof id !== 'string')) return null;
  }
  if (payload.email !== undefined && payload.email !== null && typeof payload.email !== 'string') {
    return null;
  }
  if (payload.groups !== undefined) {
    if (!Array.isArray(payload.groups)) return null;
    if (payload.groups.some((name) => typeof name !== 'string')) return null;
  }
  for (const field of [payload.name, payload.picture, payload.role, payload.projectId]) {
    if (field !== undefined && field !== null && typeof field !== 'string') return null;
  }
  let agent: KortixMemberAgent | null = null;
  if (payload.agent !== undefined && payload.agent !== null) {
    if (typeof payload.agent !== 'object' || Array.isArray(payload.agent)) return null;
    const { serviceAccountId, name, sessionId, onBehalfOfUserId } = payload.agent;
    for (const field of [serviceAccountId, name, sessionId, onBehalfOfUserId]) {
      if (field !== undefined && field !== null && typeof field !== 'string') return null;
    }
    const serviceAccount = (serviceAccountId as string | null | undefined) ?? null;
    agent = {
      serviceAccountId: serviceAccount,
      name: (name as string | null | undefined) ?? null,
      sessionId: (sessionId as string | null | undefined) ?? null,
      onBehalfOf: (onBehalfOfUserId as string | null | undefined) ?? null,
      actsForPerson: agentActsForPerson(payload.userId, serviceAccount),
    };
  }
  let approval: KortixAppApproval | null = null;
  if (payload.approval !== undefined && payload.approval !== null) {
    if (typeof payload.approval !== 'object' || Array.isArray(payload.approval)) return null;
    const { executionId, approvedBy } = payload.approval;
    if (typeof executionId !== 'string' || !executionId) return null;
    if (approvedBy !== undefined && approvedBy !== null && typeof approvedBy !== 'string') return null;
    approval = { executionId, approvedBy: (approvedBy as string | null | undefined) ?? null };
  }

  return {
    userId: payload.userId,
    email: payload.email ?? null,
    name: payload.name ?? null,
    picture: payload.picture ?? null,
    groupIds: payload.groupIds ?? [],
    groups: payload.groups ?? [],
    role: payload.role ?? null,
    projectId: payload.projectId ?? null,
    accountId: payload.accountId,
    appId: payload.appId,
    accessMode: payload.accessMode,
    token: request.headers.get(APP_VIEWER_TOKEN_HEADER),
    expiresAt: new Date(payload.exp * 1000),
    ...(agent ? { agent } : {}),
    ...(approval ? { approval } : {}),
  };
}

export class AppViewerUnavailableError extends Error {
  constructor(
    public readonly code: 'no_viewer' | 'identity_only',
    message: string,
  ) {
    super(message);
    this.name = 'AppViewerUnavailableError';
  }
}

/**
 * A request-scoped Kortix client acting AS this App's viewer.
 *
 * Needs the App to be API-scoped (`viewer_token_scope: 'api'` — Kortix web:
 * the App's Access panel). Throws `AppViewerUnavailableError` otherwise, so a
 * misconfigured App fails loudly instead of quietly acting as nobody.
 */
export async function createAppViewerKortix(
  request: Request,
  options: { backendUrl: string } & ReadAppViewerOptions,
): Promise<Kortix> {
  const viewer = await readAppViewer(request, options);
  if (!viewer) {
    throw new AppViewerUnavailableError('no_viewer', 'No verified Kortix viewer on this request');
  }
  if (!viewer.token) {
    throw new AppViewerUnavailableError(
      'identity_only',
      "This App carries viewer identity but no API token — set its access policy to viewer_token_scope: 'api' to act as the viewer.",
    );
  }
  const token = viewer.token;
  return createScopedKortix({
    backendUrl: options.backendUrl,
    getToken: async () => token,
  });
}
