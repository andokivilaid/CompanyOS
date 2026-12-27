// Which proxied paths are the daemon's computer link socket (`/kortix/link`).
//
// Only a person's computer, with its machine credential, opens that socket
// (computer-link-socket.ts). A LEAF: it imports only other leaves.

import { COMPUTER_LINK_PATH } from '@kortix/api-contract/computer-link';
import { canonicalProxyPath } from './proxy-path';
import { carriesSessionData } from './session-data-ports';

/** A path without its `?query` or `#fragment`. */
export const pathnameOf = (path: string): string => path.split(/[?#]/, 1)[0] ?? path;

/**
 * True for the daemon's link path, or a path below it, in the daemon's own
 * spelling (`canonicalProxyPath`). An ambiguous spelling is not the link path:
 * the session-data ports refuse it upstream anyway.
 */
export function isComputerLinkPath(path: string): boolean {
  const pathname = pathnameOf(canonicalProxyPath(path, true) ?? path);
  return pathname === COMPUTER_LINK_PATH || pathname.startsWith(`${COMPUTER_LINK_PATH}/`);
}

/** A link path on a port that carries the session: only a computer may open it. */
export function refusesNonComputerLink(port: number, path: string): boolean {
  return carriesSessionData(port) && isComputerLinkPath(path);
}
