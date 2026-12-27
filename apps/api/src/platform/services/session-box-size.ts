/**
 * The size a session box is created at, apart from the image it boots.
 *
 * Platinum takes `cpu`, `ram_mb` and `disk_gb` on a create from a template
 * (App machines already do). The template's own size is a floor: Platinum
 * refuses a box below it (`400`). A create at exactly the template's size
 * restores its warm memory snapshot (~0.4 s); any other size cold-boots from
 * its disk (~3 s). So the create carries a size only when it differs.
 *
 * Where a size comes from, first match wins:
 * 1. `session_sandboxes.metadata.size`: set for this one session (a resize).
 * 2. My Kortix: the workspace's `default_environment` size. My Kortix boots the
 *    platform's own image, so without this it ran at that image's size and
 *    never at the workspace's.
 * 3. Nothing: the image's size.
 */

import type { SandboxImageSpec } from '../../snapshots/builder';

export type SessionBoxSize = SandboxImageSpec;

/** The platform default size, for an image that recorded none. */
const PLATFORM_DEFAULT_SIZE: SessionBoxSize = { cpu: 2, memoryGb: 4, diskGb: 20 };

function wholePositive(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined;
}

/** A size saved on the session row (`metadata.size`), or null. */
export function sessionSizeOf(metadata: unknown): Partial<SessionBoxSize> | null {
  const raw = (metadata as { size?: unknown } | null | undefined)?.size;
  if (!raw || typeof raw !== 'object') return null;
  const size: Partial<SessionBoxSize> = {};
  for (const key of ['cpu', 'memoryGb', 'diskGb'] as const) {
    const value = wholePositive((raw as Record<string, unknown>)[key]);
    if (value !== undefined) size[key] = value;
  }
  return Object.keys(size).length ? size : null;
}

/**
 * The box size for a create: the image's size raised to what was asked, field
 * by field. Null when that is the image's size: the create sends none.
 */
export function sessionBoxSize(
  image: SandboxImageSpec | null | undefined,
  requested: Partial<SessionBoxSize> | null | undefined,
): SessionBoxSize | null {
  if (!requested) return null;
  const base = image ?? PLATFORM_DEFAULT_SIZE;
  const size: SessionBoxSize = {
    cpu: Math.max(base.cpu, requested.cpu ?? 0),
    memoryGb: Math.max(base.memoryGb, requested.memoryGb ?? 0),
    diskGb: Math.max(base.diskGb, requested.diskGb ?? 0),
  };
  return size.cpu === base.cpu && size.memoryGb === base.memoryGb && size.diskGb === base.diskGb ? null : size;
}

/** The largest box Platinum creates: 16 vCPU, 32 GB memory, 100 GB disk. */
export const PLATINUM_MAX_BOX_SIZE: SessionBoxSize = { cpu: 16, memoryGb: 32, diskGb: 100 };

/**
 * The largest size the agent inside a session may give its own box without a
 * person: 8 vCPU, 16 GB, 100 GB, or the workspace default environment's size
 * when that is larger. A person goes up to `PLATINUM_MAX_BOX_SIZE`.
 */
export const AGENT_RESIZE_CAP: SessionBoxSize = { cpu: 8, memoryGb: 16, diskGb: 100 };

const SIZE_FIELDS = ['cpu', 'memoryGb', 'diskGb'] as const;

/**
 * The size a session's box has now. A billed box: its compute window's size,
 * because that is what the box was created or resized at (a saved size below
 * the image's runs at the image's). No billed box: the saved size over the
 * fallback (My Kortix: the default environment's) over 2 vCPU / 4 GB / 20 GB.
 */
export function currentSessionSize(input: {
  billed?: SessionBoxSize | null;
  saved?: Partial<SessionBoxSize> | null;
  fallback?: Partial<SessionBoxSize> | null;
}): SessionBoxSize {
  if (input.billed) return { cpu: input.billed.cpu, memoryGb: input.billed.memoryGb, diskGb: input.billed.diskGb };
  return { ...PLATFORM_DEFAULT_SIZE, ...(input.fallback ?? {}), ...(input.saved ?? {}) };
}

/** A resize asks for one or more fields; GB for memory and disk. */
export type SessionResizeRequest = Partial<SessionBoxSize>;

/** Who asks: a person, or the agent inside a session through that session's token. */
export type SessionResizeCaller = { kind: 'person' } | { kind: 'agent'; sessionId: string };

export type SessionResizeDecision =
  | { ok: true; size: SessionBoxSize; changed: boolean }
  | { ok: false; status: 400 | 403; code: string; error: string };

function sizeText(size: Partial<SessionBoxSize>): string {
  return [
    size.cpu !== undefined ? `${size.cpu} vCPU` : null,
    size.memoryGb !== undefined ? `${size.memoryGb} GB` : null,
    size.diskGb !== undefined ? `${size.diskGb} GB disk` : null,
  ]
    .filter(Boolean)
    .join(' / ');
}

/** The agent's cap: `AGENT_RESIZE_CAP` raised to the workspace default, never past Platinum's maximum. */
export function agentResizeCap(workspaceDefault: Partial<SessionBoxSize> | null | undefined): SessionBoxSize {
  const cap = { ...AGENT_RESIZE_CAP };
  for (const key of SIZE_FIELDS) {
    cap[key] = Math.min(PLATINUM_MAX_BOX_SIZE[key], Math.max(cap[key], workspaceDefault?.[key] ?? 0));
  }
  return cap;
}

/**
 * Decide a resize. The target is the current size with the asked fields
 * replaced. Refusals, in order:
 *  - 403 `session_token_other_session`: a session token names another session;
 *  - 400 `invalid_session_size`: no field, or a field that is not a whole number ≥ 1;
 *  - 400 `session_size_over_max`: past `PLATINUM_MAX_BOX_SIZE`;
 *  - 403 `session_size_over_cap`: an agent asks past `agentResizeCap` (only the asked fields count);
 *  - 400 `disk_shrink_unsupported`: the disk only grows.
 */
export function decideSessionResize(input: {
  sessionId: string;
  caller: SessionResizeCaller;
  current: SessionBoxSize;
  request: SessionResizeRequest;
  workspaceDefault?: Partial<SessionBoxSize> | null;
}): SessionResizeDecision {
  const { caller, current, request } = input;
  if (caller.kind === 'agent' && caller.sessionId !== input.sessionId) {
    return {
      ok: false,
      status: 403,
      code: 'session_token_other_session',
      error: "A session's token resizes only its own session. A person can resize this one.",
    };
  }
  const asked = SIZE_FIELDS.filter((key) => request[key] !== undefined);
  if (asked.length === 0 || asked.some((key) => !Number.isInteger(request[key]) || (request[key] as number) < 1)) {
    return {
      ok: false,
      status: 400,
      code: 'invalid_session_size',
      error: 'Pass at least one of cpu, memory (GB) and disk (GB), each a whole number of at least 1.',
    };
  }
  if (asked.some((key) => (request[key] as number) > PLATINUM_MAX_BOX_SIZE[key])) {
    return {
      ok: false,
      status: 400,
      code: 'session_size_over_max',
      error: `A session's computer is at most ${sizeText(PLATINUM_MAX_BOX_SIZE)}.`,
    };
  }
  if (caller.kind === 'agent') {
    const cap = agentResizeCap(input.workspaceDefault);
    if (asked.some((key) => (request[key] as number) > cap[key])) {
      return {
        ok: false,
        status: 403,
        code: 'session_size_over_cap',
        error: `An agent can resize its computer up to ${sizeText(cap)}. A person can make it bigger, up to ${sizeText(PLATINUM_MAX_BOX_SIZE)}.`,
      };
    }
  }
  const size: SessionBoxSize = { ...current };
  for (const key of asked) size[key] = request[key] as number;
  if (size.diskGb < current.diskGb) {
    return {
      ok: false,
      status: 400,
      code: 'disk_shrink_unsupported',
      error: `The disk only grows: it is ${current.diskGb} GB now.`,
    };
  }
  const changed = SIZE_FIELDS.some((key) => size[key] !== current[key]);
  return { ok: true, size, changed };
}

/** "8 vCPU / 16 GB / 40 GB disk": one size, as the CLI, the route and the agent's notice print it. */
export function sessionSizeText(size: SessionBoxSize): string {
  return sizeText(size);
}

/**
 * `session_sandboxes.metadata.resizedSize`: the exact size the provider just
 * resized the box to. The resume after the resize bills it, then drops it
 * (projects/session-open/resume-stopped-sandbox.ts). One-shot, because only
 * that first window would otherwise reuse the size from before the resize.
 */
export const RESIZED_SIZE_KEY = 'resizedSize' as const;

/** The full size under `metadata.resizedSize`, or null. */
export function resizedSizeOf(metadata: unknown): SessionBoxSize | null {
  const size = sessionSizeOf({ size: (metadata as Record<string, unknown> | null | undefined)?.[RESIZED_SIZE_KEY] });
  return size && size.cpu !== undefined && size.memoryGb !== undefined && size.diskGb !== undefined
    ? { cpu: size.cpu, memoryGb: size.memoryGb, diskGb: size.diskGb }
    : null;
}
