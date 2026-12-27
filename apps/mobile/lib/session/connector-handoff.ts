/**
 * Pure decisions behind the in-chat connector connect/approve hand-off
 * (COR-158, connector remainder — the model-provider half is
 * `lib/session/connect-model.ts` / `components/session/ConnectProviderSheet.tsx`).
 *
 * Web's mechanism: a `kortix-connectors_call` denial for an unconnected
 * connector carries `connect_url` — an agent-minted `/connect/<token>` setup
 * link (`apps/api/src/connectors/principal-access.ts` `connectorDenialBody`,
 * `apps/api/src/connectors/db-deps.ts` `mintConnectorConnectLink`). Web's
 * markdown link interceptor turns that link into `SetupLinkButton` /
 * `ConnectorIntake` wherever the agent happens to paste it in prose. Mobile
 * reads the SAME field straight off the `kortix-connectors_call` tool part
 * (`components/session/tool/tools/connector-tools.tsx`'s `ConnectorCallTool`)
 * — the tool part is the one place this fact is guaranteed to show up — and
 * draws the same row for a link in prose (`lib/markdown/setup-links.ts`,
 * `components/session/turn/setup-link-card.tsx`).
 *
 * The connect hand-off itself prefers the project's own connect round trip
 * (`lib/projects/projects-client.ts` `connectorConnect` /
 * `connectorFinalize`) over opening the agent's `connect_url` directly: the
 * project-scoped flow mints a URL that supports a `kortix://` redirect, so
 * the in-app browser auto-dismisses; the public `/connect/<token>` page does
 * not, and is kept only as a fallback (`ConnectorAuthSheet`).
 *
 * A connection setup call renders as a standalone transcript row. Decisions
 * on pending approvals belong to the session-level composer, not the log.
 */

import type { SessionLogBlock } from '@kortix/sdk';

import { partInput, partOutput } from './tool-part-accessors';
import { parseConnectorOutput } from './tool-output-parsers';

/** "google_drive" / "gmail" → "Google Drive" / "Gmail" — a friendly fallback
 *  name from a slug. */
export function prettifyConnectorName(slug: string): string {
  const out = slug
    .split(/[_-]+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
  return out || slug;
}

export interface ConnectorConnectNeed {
  slug: string;
  label: string;
  /** The agent's own setup-link URL — a `/connect/<token>` public page. */
  connectUrl: string;
}

/**
 * A `kortix-connectors_call` denial whose remedy is "connect the app" —
 * `connectorDenialBody`'s `connector_not_connected` case is the only denial
 * reason that carries `connect_url`, so its presence is the signal, not just
 * the reason string (a future denial reason that also mints a link should
 * still show the row).
 */
export function connectorConnectNeed(
  input: Record<string, unknown>,
  parsed: Record<string, unknown> | null,
): ConnectorConnectNeed | null {
  if (!parsed) return null;
  if (parsed.ok === true) return null;
  if (parsed.status !== 'denied') return null;
  const connectUrl = typeof parsed.connect_url === 'string' ? parsed.connect_url.trim() : '';
  if (!connectUrl) return null;
  const slug = String(parsed.connector ?? input.connector ?? '').trim();
  if (!slug) return null;
  return { slug, label: prettifyConnectorName(slug), connectUrl };
}

/**
 * True for `kortix-connectors_call` under every spelling `ToolRegistry.get`
 * resolves to that renderer: `_`/`-` swapped, any case, a namespace prefix.
 */
export function isConnectorCallTool(tool: string): boolean {
  const name = tool.trim().toLowerCase().replace(/-/g, '_');
  const short = name.slice(name.lastIndexOf('/') + 1);
  return short === 'kortix_connectors_call' || short.endsWith('_kortix_connectors_call');
}

/**
 * The connector calls that require connection setup stay out of activity bursts.
 */
export function connectorHandoffCallIds(blocks: ReadonlyArray<SessionLogBlock>): string[] {
  const ids: string[] = [];
  for (const block of blocks) {
    if (block.type !== 'tool_call' || !isConnectorCallTool(block.name)) continue;
    const parsed = parseConnectorOutput(partOutput(block));
    if (!parsed) continue;
    const input = partInput(block);
    if (connectorConnectNeed(input, parsed)) ids.push(block.call_id);
  }
  return ids;
}

/**
 * A pending connector call this viewer may not decide (KRTX-1724). The API
 * lists it as `waiting` for such a viewer; an API older than that still says
 * `needs_you`, but its `canResolve` (from `args_preview_authorized`) is false.
 */
export function approvalWaitsOnOthers(item: { status: string; canResolve?: boolean }): boolean {
  return item.status === 'waiting' || (item.status === 'needs_you' && item.canResolve === false);
}

/**
 * The line that says who decides a call this viewer may not decide. A session
 * started with an API token or a service account is decided by managers only
 * (`resolvers: 'managers'`, KRTX-1724).
 */
export function approvalWaitingWhoKey(
  resolvers: 'managers' | 'managers_and_launcher' | undefined,
): 'approvals.waitingManagers' | 'approvals.waitingWho' {
  return resolvers === 'managers' ? 'approvals.waitingManagers' : 'approvals.waitingWho';
}

/**
 * The connect sheet's words. The title is the card's title, so the sheet
 * continues the row that opened it. The body says where the sign-in happens
 * and the one thing a reader worries about; the pill names where it goes.
 */
export function connectorHandoffCopy(
  providerLabel: string,
  projectName?: string | null,
): { title: string; body: string; action: string } {
  return {
    title: projectName ? `Connect ${providerLabel} to ${projectName}` : `Connect ${providerLabel}`,
    body: `You sign in on ${providerLabel} in the browser, then come back to this chat. Kortix never sees your password.`,
    action: `Continue to ${providerLabel}`,
  };
}

export function connectorHandoffToast(providerLabel: string, connected: boolean): string {
  return connected ? `${providerLabel} connected` : `${providerLabel} not connected`;
}

/**
 * A connector counts as connected once it has a stored credential. `credentialMode` is
 * always `'shared'` today, so `secretSet` alone is the whole answer — kept as
 * a function (not an inline `.secretSet` read) so the one rule has one name.
 */
export function isConnectorConnected(
  connector: { secretSet?: boolean } | null | undefined,
): boolean {
  return !!connector?.secretSet;
}
