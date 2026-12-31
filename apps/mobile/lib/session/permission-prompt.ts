/**
 * Pure decision logic behind the pinned permission card (COR-137 Task 7):
 * merging live + parked runtime permissions, mapping parked ask ids, filtering
 * colleague/standing access asks, capability labels, and command/pattern detail.
 *
 * No React, no React Native. `components/session/PermissionPromptCard.tsx` and
 * `components/session/SessionAccessPrompt.tsx` own how the cards look.
 */

import type { PermissionRequest, SessionAsk } from '@kortix/sdk';

import { permissionLabel } from './activity';

// ─── Reconciling live + parked runtime asks ──────────────────────────────────

/**
 * Merges live runtime permissions with parked `permission` asks for the session,
 * deduplicating by `request_id` (live wins over parked). Returns `livePermissions`
 * by reference when no parked permissions are added so memoized callers stay stable.
 */
export function mergePendingPermissions(
  livePermissions: readonly PermissionRequest[],
  parkedAsks: readonly SessionAsk[],
  sessionId: string,
): PermissionRequest[] {
  const seen = new Set<string>();
  for (const p of livePermissions) seen.add(p.id);

  let parked: PermissionRequest[] | null = null;
  for (const ask of parkedAsks) {
    if (ask.kind !== 'permission' || !ask.permission || seen.has(ask.request_id)) continue;
    seen.add(ask.request_id);
    if (!parked) parked = [];
    parked.push({
      id: ask.request_id,
      sessionID: sessionId,
      permission: ask.permission.permission,
      patterns: ask.permission.patterns ?? [],
      metadata:
        ask.permission.args && typeof ask.permission.args === 'object'
          ? (ask.permission.args as Record<string, unknown>)
          : {},
      always: ['*'],
    });
  }

  if (!parked) return livePermissions as PermissionRequest[];
  return [...livePermissions, ...parked];
}

/**
 * Maps runtime `request_id` → parked `ask.id` for parked `question` and
 * `permission` asks so reply handlers can fall back to the asks API.
 */
export function parkedAskIdMap(parkedAsks: readonly SessionAsk[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const ask of parkedAsks) {
    if (ask.kind === 'question' || ask.kind === 'permission') {
      map.set(ask.request_id, ask.id);
    }
  }
  return map;
}

/** Returns parked colleague `access` and standing `grant` asks that carry payloads. */
export function accessAsksFrom(parkedAsks: readonly SessionAsk[]): SessionAsk[] {
  return parkedAsks.filter(
    (ask) =>
      (ask.kind === 'access' && Boolean(ask.access)) ||
      (ask.kind === 'grant' && Boolean(ask.grant)),
  );
}

/**
 * Keeps the currently-deciding access/grant ask on screen until its mutation
 * settles so buttons stay disabled in place rather than disappearing mid-flight.
 */
export function accessAsksOnScreen(
  asks: readonly SessionAsk[],
  deciding: SessionAsk | null,
): SessionAsk[] {
  const open = accessAsksFrom(asks);
  if (!deciding || open.some((ask) => ask.id === deciding.id)) return open;
  return [...open, deciding].sort((a, b) =>
    a.asked_at < b.asked_at ? -1 : a.asked_at > b.asked_at ? 1 : 0,
  );
}

// ─── Which permission to pin ─────────────────────────────────────────────────

/**
 * The permission the pinned card shows when more than one is pending. The
 * oldest ask (array order matches arrival order — the SDK pending store
 * appends) wins, same as the question prompt's `pendingQuestions[0]`.
 */
export function pinnedPermission<T extends { id: string }>(permissions: readonly T[]): T | undefined {
  return permissions[0];
}

// ─── Capability label & title ────────────────────────────────────────────────

/** Action-noun labels matching web `PERMISSION_LABELS`. */
const PERMISSION_CAPABILITY_LABELS: Record<string, string> = {
  edit: 'Edit file',
  write: 'Write file',
  read: 'Read file',
  bash: 'Run command',
  webfetch: 'Fetch URL',
  mcp: 'Use MCP tool',
  doom_loop: 'Repeat tool call',
};

/**
 * Clean action-noun label for a permission capability (e.g. "Run command" for
 * `bash`). Falls back to a metadata title when provided, then `permissionLabel`.
 */
export function permissionCapabilityLabel(
  permission: string,
  metadata?: Record<string, unknown>,
): string {
  const known = PERMISSION_CAPABILITY_LABELS[permission];
  if (known) return known;
  const metaTitle = metadata?.title;
  if (typeof metaTitle === 'string' && metaTitle.trim()) return metaTitle.trim();
  return permissionLabel(permission);
}

/** Web `ui/types.ts` `PERMISSION_LABELS` keys, phrased as the card's question. */
const PERMISSION_PROMPT_TITLES: Record<string, string> = {
  bash: 'Run this command?',
  edit: 'Edit a file?',
  write: 'Write a file?',
  read: 'Read a file?',
  webfetch: 'Fetch a URL?',
  mcp: 'Use an MCP tool?',
  doom_loop: 'Repeat this tool call?',
};

/**
 * The card's title line for a permission type, e.g. "Run a command in the
 * sandbox?" for `bash`. Falls back to a metadata title the runtime sent, then
 * to the short label (`permissionLabel`) turned into a question.
 */
export function permissionPromptTitle(permission: string, metadata?: Record<string, unknown>): string {
  const known = PERMISSION_PROMPT_TITLES[permission];
  if (known) return known;
  const metaTitle = metadata?.title;
  if (typeof metaTitle === 'string' && metaTitle.trim()) return metaTitle.trim();
  return `${permissionLabel(permission)}?`;
}

// ─── Command / pattern detail ────────────────────────────────────────────────

/**
 * The concrete thing being gated, for the mono detail block: the request's
 * match patterns (e.g. the bash command), falling back to a metadata title if
 * the runtime sent none (web `session-permission-prompt.tsx` `permissionDetail`).
 * `null` when there is nothing concrete to show.
 */
export function permissionPromptDetail(
  patterns: readonly string[] | undefined,
  metadata?: Record<string, unknown>,
): string | null {
  if (patterns && patterns.length > 0) return patterns.join('  ');
  const title = metadata?.title;
  return typeof title === 'string' && title.trim() ? title : null;
}
