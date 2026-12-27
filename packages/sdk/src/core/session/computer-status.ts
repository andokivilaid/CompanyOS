/**
 * The person's own computer in a session: `GET /kortix/computer` on the
 * session's daemon, through the API's runtime proxy.
 *
 * When a person connects their computer (the computer agent,
 * `@kortix/agent-tunnel`), their private sessions reach it on demand: the
 * computer's files at their own paths (`/Users/…`, and `/computer/…`), and in
 * the person's own terminal the clipboard, links and notifications. This read
 * says whether this session has it now, what the computer allows, and why not.
 *
 * The types are a copy of `ComputerLinkStatus` in
 * `@kortix/api-contract/src/computer-link.ts`. `src/contract-drift.test.ts`
 * holds them equal; the SDK never imports the contract at runtime.
 */

import { authenticatedFetch } from '../http/auth';

/**
 * Why a session has no computer. The daemon names the reason; a host shows its
 * fix.
 * - `not_private`: a shared session, or one that runs for no person (a
 *   trigger, a channel). It never reaches a person's computer.
 * - `no_computer`: the person has connected no computer.
 * - `computer_offline`: their computer is connected but not online now.
 * - `agent_outdated`: the computer agent is older than the link.
 * - `access_off`: the computer's access is off, or it denied this session.
 * - `no_file_access`: the computer allows no file access (its Files switch).
 */
export type SessionComputerUnavailableReason =
  | 'not_private'
  | 'no_computer'
  | 'computer_offline'
  | 'agent_outdated'
  | 'access_off'
  | 'no_file_access';

/** Whether this session has the person's computer, as its daemon reports it. */
export interface SessionComputerStatus {
  /** A computer is linked now. */
  linked: boolean;
  /** The linked computer, or the last one linked to this session. */
  computer: { name: string; os: 'macos' | 'linux' | 'windows'; user: string; home: string } | null;
  /** What the computer allows this session. All false while unlinked. */
  allows: { files: boolean; write: boolean; clipboard: boolean; open: boolean; notify: boolean };
  /** `/computer` in the sandbox: mounted, failed (with why), or not tried. */
  mount: { state: 'mounted' | 'failed' | 'none'; detail?: string };
  /** The computer's paths mapped at their own place in this sandbox. */
  mapped: string[];
  /** Why there is no computer, from the last answer. Null while linked or before any request. */
  unavailable: { reason: SessionComputerUnavailableReason; message: string } | null;
  /** ISO time the current link opened. */
  since: string | null;
}

const REASONS: readonly string[] = [
  'not_private',
  'no_computer',
  'computer_offline',
  'agent_outdated',
  'access_off',
  'no_file_access',
];
const OSES: readonly string[] = ['macos', 'linux', 'windows'];
const MOUNT_STATES: readonly string[] = ['mounted', 'failed', 'none'];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The status in `json`, or null when it is not one. */
function parseSessionComputerStatus(json: unknown): SessionComputerStatus | null {
  if (!isRecord(json) || typeof json.linked !== 'boolean') return null;
  const { computer, allows, mount, mapped, unavailable, since } = json;
  if (computer !== null) {
    if (!isRecord(computer) || !OSES.includes(computer.os as string)) return null;
    if (![computer.name, computer.user, computer.home].every((field) => typeof field === 'string')) return null;
  }
  if (!isRecord(allows)) return null;
  if (!['files', 'write', 'clipboard', 'open', 'notify'].every((key) => typeof allows[key] === 'boolean')) return null;
  if (!isRecord(mount) || !MOUNT_STATES.includes(mount.state as string)) return null;
  if (mount.detail !== undefined && typeof mount.detail !== 'string') return null;
  if (!Array.isArray(mapped) || !mapped.every((path) => typeof path === 'string')) return null;
  if (unavailable !== null) {
    if (!isRecord(unavailable) || !REASONS.includes(unavailable.reason as string)) return null;
    if (typeof unavailable.message !== 'string') return null;
  }
  if (since !== null && typeof since !== 'string') return null;
  return json as unknown as SessionComputerStatus;
}

/**
 * `GET /kortix/computer` on `runtimeUrl`, the session's runtime base
 * (`${backendUrl}/p/{externalId}/8000`).
 *
 * - `null` when there is no runtime yet (`runtimeUrl` null or empty: no
 *   request), and when the daemon answers 404 (a daemon built before the
 *   computer link; a host hides its control).
 * - `link: true` asks the daemon to link the person's computer now. A poll
 *   never sets it.
 * - Throws on any other failure, and on a body that is not a status.
 */
export async function getSessionComputerStatus(
  runtimeUrl: string | null | undefined,
  options: { link?: boolean; signal?: AbortSignal } = {},
): Promise<SessionComputerStatus | null> {
  if (!runtimeUrl) return null;
  const response = await authenticatedFetch(
    `${runtimeUrl}/kortix/computer${options.link ? '?link=1' : ''}`,
    { method: 'GET', signal: options.signal },
    { retryOnAuthError: false },
  );
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`GET /kortix/computer answered ${response.status}`);
  const status = parseSessionComputerStatus(await response.json().catch(() => null));
  if (!status) throw new Error('GET /kortix/computer answered a body that is not a computer status');
  return status;
}
