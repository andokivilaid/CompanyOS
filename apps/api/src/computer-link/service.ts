/**
 * The computer link: a private session asks for its person's computer, and the
 * computer dials the session's daemon. Plain values in, plain values out.
 *
 * ONE rule decides both the request (`requestComputerLink`) and the socket the
 * computer opens (`authorizeComputerLinkSocket`): a session reaches a person's
 * computer only when it is private and works for that person
 * (`resolveSessionPersonalOwner`, strict), the person is still a member of the
 * session's account, and the computer is that person's own active account on
 * the project's `computer` connector.
 *
 * Wire contract: packages/api-contract/src/computer-link.ts.
 */
import {
  COMPUTER_LINK_RPC_METHOD,
  type ComputerLinkAnswer,
  type ComputerLinkOpen,
} from '@kortix/api-contract/computer-link';
import { config } from '../config';
import { accountMemberRow } from '../iam/membership-read';
import { logger } from '../lib/logger';
import { resolveSessionPersonalOwner } from '../projects/surface';
import { recordAuditEvent } from '../shared/audit';
import { errorMessage } from '../shared/error-message';
import { TokenBucketRateLimiter } from '../shared/rate-limit';
import { isTunnelConnectionLive } from '../tunnel/core/cluster-forwarder';
import { effectiveMachineCapabilities, executeTunnelRpc } from '../tunnel/core/rpc-core';
import {
  computerLinkRuntimeUrl,
  computerOsOf,
  mapLinkRpcFailure,
  pickLinkMachine,
  unavailable,
  type LinkMachine,
} from './logic';
import { listOwnerComputers, loadLinkSession } from './store';

/** At most 12 link requests per session per minute, per API replica. */
export const COMPUTER_LINK_RATE = { limit: 12, windowMs: 60_000 } as const;
// replica-local: limit × API replicas. It stops a daemon that loops on a
// failing link, it is not a quota; one bucket per session id.
const linkLimiter = new TokenBucketRateLimiter('computer_link');

export type ComputerLinkResult =
  | { status: 200; answer: ComputerLinkAnswer }
  | { status: 429; retryAfterMs: number }
  | { status: 502; message: string };

interface SessionRef {
  sessionId: string;
  projectId: string;
  accountId: string;
}

/** The person whose computer this session may reach, or null. Fails closed. */
export async function sessionComputerOwner(session: SessionRef): Promise<string | null> {
  const owner = await resolveSessionPersonalOwner({
    projectId: session.projectId,
    sessionId: session.sessionId,
    accountId: session.accountId,
    legacyUserId: null,
    strict: true,
  });
  return owner || null;
}

/** A person who left the account keeps their paired machine, never its reach (KRTX-1722). */
async function isAccountMember(accountId: string, userId: string): Promise<boolean> {
  return Boolean((await accountMemberRow(accountId, userId))[0]);
}

/** The person's computers this session's project reaches; none when they left the account. */
async function reachableComputers(session: SessionRef, owner: string): Promise<LinkMachine[]> {
  if (!(await isAccountMember(session.accountId, owner))) return [];
  return listOwnerComputers(session.projectId, owner);
}

/**
 * `POST /v1/computer/link`: pick the session person's computer and ask it to
 * dial the session's daemon. Every refusal is a 200 `unavailable` answer with
 * a reason and a message a person acts on; 429 and 502 are the only others.
 */
export async function requestComputerLink(input: { sessionId: string; projectId: string; ticket: string }): Promise<ComputerLinkResult> {
  const limited = linkLimiter.check(input.sessionId, COMPUTER_LINK_RATE);
  if (!limited.allowed) return { status: 429, retryAfterMs: limited.retryAfterMs ?? COMPUTER_LINK_RATE.windowMs };

  const messages = { frontendUrl: config.FRONTEND_URL, projectId: input.projectId };
  const linkSession = await loadLinkSession(input.sessionId, input.projectId);
  const session = linkSession && { ...input, accountId: linkSession.accountId };
  const owner = session ? await sessionComputerOwner(session) : null;
  if (!session || !linkSession || !owner) {
    const answer = unavailable('not_private', messages);
    await auditLinkRequest({ ...input, accountId: linkSession?.accountId ?? null, ownerUserId: null, answer });
    return { status: 200, answer };
  }

  const audited = async (result: ComputerLinkResult, machine?: LinkMachine): Promise<ComputerLinkResult> => {
    await auditLinkRequest({
      ...session,
      ownerUserId: owner,
      tunnelId: machine?.tunnelId ?? null,
      ...(result.status === 200 ? { answer: result.answer } : { failure: result.status }),
    });
    return result;
  };

  const pick = pickLinkMachine(await reachableComputers(session, owner), isTunnelConnectionLive, effectiveMachineCapabilities);
  if (!pick.ok) {
    return audited({ status: 200, answer: unavailable(pick.reason, { ...messages, machineName: pick.machine?.name }) }, pick.machine);
  }
  const machine = pick.machine;
  if (!config.KORTIX_URL) return audited({ status: 502, message: 'The API has no public URL (KORTIX_URL).' }, machine);

  const params: ComputerLinkOpen = {
    sessionId: session.sessionId,
    projectId: session.projectId,
    runtimeUrl: computerLinkRuntimeUrl(config.KORTIX_URL, linkSession.externalId ?? session.sessionId),
    ticket: input.ticket,
    ...(linkSession.title ? { sessionTitle: linkSession.title.slice(0, 200) } : {}),
  };
  const outcome = await executeTunnelRpc({
    tunnelId: machine.tunnelId,
    tunnelOwnerAccountId: machine.accountId,
    accountId: session.accountId,
    projectId: session.projectId,
    sessionId: session.sessionId,
    actorUserId: owner,
    method: COMPUTER_LINK_RPC_METHOD,
    params: params as unknown as Record<string, unknown>,
    apiInitiated: true,
  });
  if (outcome.ok) {
    return audited({ status: 200, answer: { status: 'linking', computer: { name: machine.name, os: computerOsOf(machine.machineInfo) } } }, machine);
  }
  const verdict = mapLinkRpcFailure(outcome);
  if ('rateLimited' in verdict) return audited({ status: 429, retryAfterMs: verdict.retryAfterMs }, machine);
  if ('failed' in verdict) return audited({ status: 502, message: `${machine.name} could not start the link: ${verdict.failed}` }, machine);
  return audited(
    { status: 200, answer: unavailable(verdict.reason, { ...messages, machineName: machine.name, access: verdict.access }) },
    machine,
  );
}

/**
 * May this machine open the link socket of this session? The machine is
 * member-owned, its approved ceiling has `filesystem`, and the request rule
 * holds for its owner. Asked at the upgrade and again every 60 s while the
 * socket is open: a session shared after the link closes it.
 */
export async function authorizeComputerLinkSocket(input: {
  machine: { tunnelId: string; ownerUserId: string | null; capabilities: unknown; machineInfo: unknown };
  session: SessionRef;
}): Promise<{ ok: true; ownerUserId: string } | { ok: false; why: string }> {
  const { machine, session } = input;
  if (!machine.ownerUserId) return { ok: false, why: 'machine_not_member_owned' };
  if (!effectiveMachineCapabilities(machine).includes('filesystem')) return { ok: false, why: 'no_file_access' };
  const owner = await sessionComputerOwner(session);
  if (!owner || owner !== machine.ownerUserId) return { ok: false, why: 'not_owners_private_session' };
  const computers = await reachableComputers(session, owner);
  if (!computers.some((computer) => computer.tunnelId === machine.tunnelId)) return { ok: false, why: 'not_owners_computer_here' };
  return { ok: true, ownerUserId: owner };
}

// ── Audit ───────────────────────────────────────────────────────────────────

async function auditLinkRequest(input: {
  sessionId: string;
  projectId: string;
  accountId: string | null;
  ownerUserId: string | null;
  tunnelId?: string | null;
  answer?: ComputerLinkAnswer;
  failure?: 429 | 502;
}): Promise<void> {
  const linked = input.answer?.status === 'linking';
  const reason = input.answer?.status === 'unavailable' ? input.answer.reason : input.failure ? `http_${input.failure}` : null;
  await writeAudit({
    accountId: input.accountId,
    projectId: input.projectId,
    sessionId: input.sessionId,
    actorType: 'agent',
    actorUserId: null,
    onBehalfOfUserId: input.ownerUserId,
    authoritativeSource: 'agent',
    outcome: linked ? 'success' : input.failure ? 'failure' : 'denied',
    action: 'computer.link.request',
    resourceType: 'session',
    resourceId: input.sessionId,
    metadata: {
      ...(reason ? { reason } : {}),
      ...(input.tunnelId ? { tunnel_id: input.tunnelId } : {}),
    },
  });
}

/** One row per link socket decision, the machine as the actor. Never the token. */
export async function auditLinkSocket(input: {
  tunnelId: string;
  credentialFingerprint: string | null;
  session: { sessionId: string; projectId: string; accountId: string } | null;
  ownerUserId: string | null;
  outcome: 'success' | 'denied';
  why?: string;
}): Promise<void> {
  await writeAudit({
    accountId: input.session?.accountId ?? null,
    projectId: input.session?.projectId ?? null,
    sessionId: input.session?.sessionId ?? null,
    actorType: 'system',
    actorUserId: null,
    onBehalfOfUserId: input.ownerUserId,
    authoritativeSource: 'tunnel_agent',
    credentialKind: 'tunnel_setup_token',
    outcome: input.outcome,
    action: 'computer.link.connect',
    resourceType: 'session',
    resourceId: input.session?.sessionId ?? null,
    metadata: {
      tunnel_id: input.tunnelId,
      auth: {
        kind: 'tunnel_setup_token',
        ...(input.credentialFingerprint ? { credential_fingerprint: input.credentialFingerprint } : {}),
      },
      ...(input.why ? { reason: input.why } : {}),
    },
  });
}

async function writeAudit(event: Parameters<typeof recordAuditEvent>[0]): Promise<void> {
  try {
    await recordAuditEvent(event);
  } catch (err) {
    logger.error('[computer-link] audit write failed', { action: event.action, error: errorMessage(err) });
  }
}
