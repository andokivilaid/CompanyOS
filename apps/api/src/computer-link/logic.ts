/**
 * The computer link, pure decisions: which of a person's computers a session
 * links to, the reason when none can, the message a person acts on, and how a
 * `computer.link` failure on the computer maps to a reason.
 *
 * Wire contract: packages/api-contract/src/computer-link.ts.
 */
import type { ComputerLinkAnswer, ComputerLinkUnavailable } from '@kortix/api-contract/computer-link';

/** One of the person's computers, as the link reads it. */
export interface LinkMachine {
  tunnelId: string;
  name: string;
  /** The account the machine lives in (the relay checks it). */
  accountId: string;
  capabilities: unknown;
  machineInfo: unknown;
  status: string;
  lastHeartbeatAt: Date | string | null;
  relayOwnerHeartbeatAt: Date | string | null;
  relayOwnerId: string | null;
}

export type LinkPick =
  | { ok: true; machine: LinkMachine }
  | { ok: false; reason: Extract<ComputerLinkUnavailable, 'no_computer' | 'computer_offline' | 'no_file_access'>; machine?: LinkMachine };

const heartbeatOf = (m: LinkMachine): number => {
  const at = m.relayOwnerHeartbeatAt ?? m.lastHeartbeatAt;
  const ms = at instanceof Date ? at.getTime() : at ? Date.parse(at) : Number.NaN;
  return Number.isFinite(ms) ? ms : 0;
};

/**
 * The online computer with file access and the newest heartbeat. The reason
 * names the first gate every computer failed: none at all, none online, none
 * online with file access.
 */
export function pickLinkMachine(
  machines: readonly LinkMachine[],
  isLive: (machine: LinkMachine) => boolean,
  capabilitiesOf: (machine: LinkMachine) => readonly string[],
): LinkPick {
  if (machines.length === 0) return { ok: false, reason: 'no_computer' };
  const online = machines.filter(isLive).sort((a, b) => heartbeatOf(b) - heartbeatOf(a));
  if (online.length === 0) {
    const newest = [...machines].sort((a, b) => heartbeatOf(b) - heartbeatOf(a))[0];
    return { ok: false, reason: 'computer_offline', machine: newest };
  }
  const capable = online.filter((m) => capabilitiesOf(m).includes('filesystem'));
  if (capable.length === 0) return { ok: false, reason: 'no_file_access', machine: online[0] };
  return { ok: true, machine: capable[0]! };
}

/** `<api origin>/v1/p/<external id>/8000`: the session daemon on this API. */
export function computerLinkRuntimeUrl(apiOrigin: string, externalId: string): string {
  const origin = apiOrigin.replace(/\/+$/, '').replace(/\/v1$/, '');
  return `${origin}/v1/p/${encodeURIComponent(externalId)}/8000`;
}

/** The computer's OS in the contract's words (`ComputerOs`), else what it reported. */
export function computerOsOf(machineInfo: unknown): string {
  const platform = (machineInfo as { platform?: unknown } | null)?.platform;
  if (platform === 'darwin' || platform === 'macos') return 'macos';
  if (platform === 'win32' || platform === 'windows') return 'windows';
  if (platform === 'linux') return 'linux';
  return typeof platform === 'string' && platform ? platform.slice(0, 32) : 'unknown';
}

/** Which access refusal the computer answered (agent-tunnel `TunnelErrorCode`). */
export type AccessRefusal = 'pending' | 'denied' | 'off' | 'unconfirmed';

export interface LinkMessageContext {
  /** The web app origin (`FRONTEND_URL`). */
  frontendUrl: string;
  projectId: string;
  /** The computer the reason is about, when there is one. */
  machineName?: string;
  access?: AccessRefusal;
}

/** Where a person connects a computer and sets its access: the project's Computer settings. */
export function computerSettingsUrl(frontendUrl: string, projectId: string): string {
  return `${frontendUrl.replace(/\/+$/, '')}/workspaces/${encodeURIComponent(projectId)}/settings/computer`;
}

/** The sentence a person reads, with the fix. */
export function computerLinkMessage(reason: ComputerLinkUnavailable, ctx: LinkMessageContext): string {
  const settings = computerSettingsUrl(ctx.frontendUrl, ctx.projectId);
  const name = ctx.machineName || 'your computer';
  switch (reason) {
    case 'not_private':
      return 'This session cannot reach a computer. Only a private session that works for you reaches your computer; this one is shared, or runs for no person. Open a private session to use your computer.';
    case 'no_computer':
      return `You have not connected a computer to this workspace. Connect your computer in Kortix: ${settings}`;
    case 'computer_offline':
      return `${name} is offline. Open Kortix on that computer, then try again.`;
    case 'agent_outdated':
      return `Kortix on ${name} is too old to link to a session. Update Kortix on that computer (or run \`npx @kortix/agent-tunnel@latest\`), then try again.`;
    case 'access_off':
      switch (ctx.access) {
        case 'pending':
          return `${name} is asking you to allow this session. Approve the prompt on that computer, then try again.`;
        case 'denied':
          return `${name} denied this session. Allow it on that computer or in Kortix: ${settings}`;
        default:
          return `Access to ${name} is turned off. Turn it on in Kortix: ${settings}`;
      }
    case 'no_file_access':
      return `${name} allows no file access. Turn on file access for ${name} in Kortix: ${settings}`;
  }
}

export function unavailable(reason: ComputerLinkUnavailable, ctx: LinkMessageContext): ComputerLinkAnswer {
  return { status: 'unavailable', reason, message: computerLinkMessage(reason, ctx) };
}

/** The relay's outcome for `computer.link`, as `executeTunnelRpc` returns it. */
export type LinkRpcFailure =
  | { kind: 'capability_not_approved'; message: string }
  | { kind: 'rate_limited'; retryAfterMs?: number; message: string }
  | { kind: 'bad_request'; message: string }
  | { kind: 'error'; code: number; message: string };

export type LinkRpcVerdict =
  | { reason: ComputerLinkUnavailable; access?: AccessRefusal }
  | { rateLimited: true; retryAfterMs: number }
  | { failed: string };

// agent-tunnel `TunnelErrorCode` (packages/agent-tunnel/src/shared/types.ts).
const PERMISSION_DENIED = -32000;
const CAPABILITY_NOT_REGISTERED = -32001;
const TIMEOUT = -32002;
const NOT_CONNECTED = -32004;
const AUTH_FAILED = -32007;
const METHOD_NOT_FOUND = -32601;
const ACCESS: Readonly<Record<number, AccessRefusal>> = {
  [-32010]: 'pending',
  [-32011]: 'denied',
  [-32012]: 'off',
  [-32014]: 'unconfirmed',
};
const ACCESS_PREFIX: ReadonlyArray<[string, AccessRefusal]> = [
  ['computer_access_pending:', 'pending'],
  ['computer_access_denied:', 'denied'],
  ['computer_access_off:', 'off'],
];

/**
 * Map a failed `computer.link` relay to a reason.
 *
 * An agent older than the link has no `computer.link`: its permission guard
 * finds no capability for the method and answers `-32000 Permission denied`
 * (the API's own scope refusal says "Not allowed on this computer"), or its
 * registry answers `-32001 … for method: computer.link`.
 */
export function mapLinkRpcFailure(failure: LinkRpcFailure): LinkRpcVerdict {
  switch (failure.kind) {
    case 'capability_not_approved':
      return { reason: 'no_file_access' };
    case 'rate_limited':
      return { rateLimited: true, retryAfterMs: failure.retryAfterMs ?? 60_000 };
    case 'bad_request':
      // The relay refused before the computer: the connected agent registered no filesystem.
      return /not registered/i.test(failure.message) ? { reason: 'no_file_access' } : { failed: failure.message };
    case 'error': {
      const access = ACCESS[failure.code] ?? ACCESS_PREFIX.find(([prefix]) => failure.message.startsWith(prefix))?.[1];
      if (access) return { reason: 'access_off', access };
      if (failure.code === METHOD_NOT_FOUND) return { reason: 'agent_outdated' };
      if (failure.code === CAPABILITY_NOT_REGISTERED) {
        return /for method:/i.test(failure.message) ? { reason: 'agent_outdated' } : { reason: 'no_file_access' };
      }
      if (failure.code === PERMISSION_DENIED) {
        return /^Permission denied:/.test(failure.message) ? { reason: 'agent_outdated' } : { reason: 'no_file_access' };
      }
      if (failure.code === NOT_CONNECTED || failure.code === TIMEOUT || failure.code === AUTH_FAILED) {
        return { reason: 'computer_offline' };
      }
      return { failed: failure.message };
    }
  }
}
