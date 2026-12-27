/**
 * Connecting the computer the TUI runs on: the pure rules.
 *
 * A connected computer gives the person's private sessions its files at their
 * own paths, its clipboard, `open <url>`, notifications and its localhost
 * (`@kortix/agent-tunnel`, `kortix computer connect`). Until one of the
 * person's computers is live, the chat input waits behind the gate
 * (`computerGate`): connect, resume, or skip for this run.
 *
 * Whether it is connected comes from the agent's own files
 * (`readComputerHere`, `apps/cli/src/commands/computer.ts`): no process runs
 * at boot.
 */

import type {
  ComputerAccessRequest,
  ComputerAction,
  ComputerHere,
} from '@kortix/cli/src/commands/computer.ts';
import { ACCESS_NAMES, CAPABILITY_NAMES } from '@kortix/cli/src/commands/computer.ts';
import type { SessionComputerStatus } from '@kortix/sdk';

import type { ToastKind } from '../../ui/index.ts';

/** Exit code of an agent the person stopped with Ctrl-C. */
const INTERRUPTED = 130;

/**
 * The one toast line a connect ends with: the result, or what failed and the
 * fix. `here` is this computer read again after the agent ended.
 */
export function computerConnectToast(
  result: { code: number; error: string | null },
  here: ComputerHere,
): { message: string; kind: ToastKind } {
  if (result.code === 0 && here.kind === 'connected')
    return { message: 'Computer connected', kind: 'info' };
  if (result.code === INTERRUPTED) return { message: 'Connect cancelled', kind: 'info' };
  if (result.error) {
    // The agent's line starts "Could not run …": the toast names the object, then keeps the fix.
    const fix = result.error.replace(/^Could not run [^.]*\.\s*/, '');
    return { message: `Could not connect this computer. ${fix}`.trim(), kind: 'error' };
  }
  return {
    message:
      'Could not connect this computer. Run /computer to try again, or kortix computer connect in a terminal.',
    kind: 'error',
  };
}

const STATE_NAMES: Record<string, string> = {
  online: 'Online',
  connecting: 'Connecting',
  standby: 'Connecting',
  offline: 'Offline',
};

const ALLOW_ORDER = ['files', 'write', 'clipboard', 'open', 'notify'] as const;

function sessionLine(
  status: SessionComputerStatus | null | undefined,
  hasSession: boolean,
): string {
  if (!hasSession) return '—';
  if (status === undefined) return 'Not read yet';
  if (status === null) return 'This session runs an older daemon without the computer link';
  if (status.linked) {
    const allows = ALLOW_ORDER.filter((key) => status.allows[key]).join(', ') || 'nothing';
    return `Linked to ${status.computer?.name ?? 'your computer'} · ${allows}`;
  }
  return (
    status.unavailable?.message ?? 'Not linked yet: the first request for a computer path links it'
  );
}

/** "allowed for 24 h", "allowed for 40 min": what is left of an allow. */
function allowLeft(grantedUntil: string | null, nowMs: number): string | null {
  const until = grantedUntil ? Date.parse(grantedUntil) : Number.NaN;
  if (Number.isNaN(until) || until <= nowMs) return null;
  const minutes = Math.round((until - nowMs) / 60_000);
  return minutes >= 60 ? `allowed for ${Math.round(minutes / 60)} h` : `allowed for ${Math.max(minutes, 1)} min`;
}

/** The rows of `/computer`. */
/** One of the person's computers as the server lists it (`GET /tunnel/connections`). */
export interface YourComputer {
  tunnelId: string;
  name: string;
  isLive: boolean;
  /** `null`: an owner-less team machine, not this person's. */
  ownerUserId?: string | null;
  access?: {
    mode: string;
    grantedUntil: string | null;
    pendingRequest?: { capability: string; requestedAt: string; change?: unknown } | null;
  } | null;
}

/** The person's own computers, live first. */
function ownComputers<T extends YourComputer>(computers: readonly T[] | undefined): T[] {
  return (computers ?? [])
    .filter((computer) => computer.ownerUserId !== null)
    .sort((a, b) => Number(b.isLive) - Number(a.isLive));
}

function yourComputerLine(computer: YourComputer, nowMs: number): string {
  const access = computer.isLive && computer.access ? computer.access : null;
  return [
    computer.name,
    computer.isLive ? 'Online' : 'Offline',
    access ? (ACCESS_NAMES[access.mode] ?? access.mode) : null,
    access?.mode === 'ask' ? allowLeft(access.grantedUntil, nowMs) : null,
    access?.pendingRequest ? 'waiting for your OK there' : null,
  ]
    .filter(Boolean)
    .join(' · ');
}

/**
 * Requests waiting for the person on another of their computers ("Ask each
 * time"). Only that computer can allow one (a widening from elsewhere is a
 * `409`), so the TUI says where to answer. `hereTunnelId`: this computer,
 * whose own request the request sheet answers.
 */
export function remoteRequests(
  computers: readonly YourComputer[] | undefined,
  hereTunnelId: string | null | undefined,
): { key: string; line: string }[] {
  return ownComputers(computers).flatMap((computer) => {
    const request = computer.isLive ? computer.access?.pendingRequest : null;
    if (!request || computer.tunnelId === hereTunnelId) return [];
    const what = request.change
      ? 'to change when Kortix may use it'
      : `to use ${CAPABILITY_NAMES[request.capability] ?? request.capability}`;
    return [
      {
        key: `${computer.tunnelId}:${request.requestedAt}`,
        line: `${computer.name} asks ${what}: answer in the Kortix app on ${computer.name}`,
      },
    ];
  });
}

/** Your other computers: shown on more than one row, at most this many. */
const MAX_COMPUTER_ROWS = 4;

export function computerStatusLines(input: {
  here: ComputerHere;
  hostOrigin: string;
  /** `useSessionComputer(...).status` for the open session. */
  session: SessionComputerStatus | null | undefined;
  hasSession: boolean;
  /** The TUI runs on a PTXP box or over SSH (`remoteMachine`). */
  remote?: boolean;
  /** `GET /tunnel/connections`; undefined while it loads. */
  computers?: readonly YourComputer[];
  nowMs?: number;
}): { label: string; value: string }[] {
  const nowMs = input.nowMs ?? Date.now();
  const hereTunnelId = input.here.kind === 'connected' ? input.here.tunnelId : null;
  const others = ownComputers(input.computers)
    .filter((computer) => !hereTunnelId || computer.tunnelId !== hereTunnelId)
    .slice(0, MAX_COMPUTER_ROWS)
    .map((computer, index) => ({
      label: index === 0 ? (input.here.kind === 'connected' ? 'other computers' : 'your computers') : '',
      value: yourComputerLine(computer, nowMs),
    }));
  const lines = hereLines({ ...input, nowMs });
  const session = lines.pop()!;
  if (input.remote && input.here.kind === 'not_connected') {
    lines.splice(0, lines.length, {
      label: 'this machine',
      value: 'Remote (a PTXP box or SSH): your sessions use your own computer',
    });
  }
  return [...lines, ...others, session];
}

function hereLines(input: {
  here: ComputerHere;
  hostOrigin: string;
  session: SessionComputerStatus | null | undefined;
  hasSession: boolean;
  nowMs: number;
}): { label: string; value: string }[] {
  const { here } = input;
  const session = { label: 'this session', value: sessionLine(input.session, input.hasSession) };
  if (here.kind === 'not_connected') {
    return [
      { label: 'this computer', value: 'Not connected' },
      { label: 'host', value: input.hostOrigin },
      session,
    ];
  }
  if (here.kind === 'other_host') {
    return [
      {
        label: 'this computer',
        value: `Connected to ${here.apiUrl ?? 'another host'}, not to this host`,
      },
      { label: 'host', value: input.hostOrigin },
      session,
    ];
  }
  if (here.kind === 'needs_reconnect') {
    return [
      { label: 'this computer', value: 'Kortix no longer accepts it: connect it again' },
      { label: 'API', value: here.apiUrl ?? input.hostOrigin },
      session,
    ];
  }
  return [
    {
      label: 'this computer',
      value: `Connected · ${STATE_NAMES[here.state ?? 'offline'] ?? 'Offline'}`,
    },
    { label: 'API', value: here.apiUrl ?? input.hostOrigin },
    {
      label: 'access',
      value: [
        here.access ? (ACCESS_NAMES[here.access] ?? here.access) : 'Always',
        allowLeft(here.grantedUntil, input.nowMs),
      ]
        .filter(Boolean)
        .join(' · '),
    },
    { label: 'keep awake', value: here.keepAwake ? 'On' : 'Off' },
    {
      label: 'switches',
      value: here.capabilities.map((key) => CAPABILITY_NAMES[key] ?? key).join(', ') || 'none on',
    },
    session,
  ];
}

const NEXT_ACCESS: Record<string, 'ask' | 'always' | 'off'> = { ask: 'always', always: 'off', off: 'ask' };

/**
 * The tray action a key runs in `/computer`, or null. The same agent commands
 * the desktop app's tray runs (`runComputerAction`), so both change one agent.
 */
export function computerKeyAction(key: string, here: ComputerHere): ComputerAction | null {
  if (here.kind !== 'connected') return null;
  switch (key) {
    case 'a':
      // No access file means the agent behaves as Always: the next mode is Off.
      return { kind: 'access', mode: NEXT_ACCESS[here.access ?? 'always'] ?? 'ask' };
    case 'g':
      return { kind: 'allow', minutes: 1440 };
    case 'r':
      return { kind: 'revoke' };
    case 'w':
      return { kind: 'keep-awake', on: !here.keepAwake };
    case 'p':
      return here.state === 'online' || here.state === 'connecting' ? { kind: 'pause' } : { kind: 'resume' };
    case 'd':
      return { kind: 'disconnect' };
    default:
      return null;
  }
}

export const COMPUTER_KEYS_HINT = 'a access · g allow 24 h · r revoke · w awake · p pause · d disconnect · Esc';

/** What the toast says after an action worked. */
export function computerActionDone(action: ComputerAction): string {
  switch (action.kind) {
    case 'access':
      return `Access: ${ACCESS_NAMES[action.mode] ?? action.mode}`;
    case 'allow':
      return 'Allowed for 24 h';
    case 'deny':
      return 'Refused for 10 minutes';
    case 'revoke':
      return 'Allow ended';
    case 'keep-awake':
      return action.on ? 'Keeps this computer awake' : 'Lets this computer sleep';
    case 'pause':
      return 'Paused. p resumes it';
    case 'resume':
      return 'Resumed';
    case 'disconnect':
      return 'Computer disconnected';
  }
}

const REQUEST_WHAT: Record<string, string> = {
  filesystem: "this computer's files",
  shell: "this computer's terminal",
  desktop: "this computer's screen and keyboard",
};

/** The one line of an approval sheet. */
export function computerRequestLine(request: ComputerAccessRequest): string {
  if (request.change) return 'Kortix asks to change when it may use this computer.';
  return `A Kortix session asks to use ${REQUEST_WHAT[request.capability ?? ''] ?? 'this computer'}.`;
}

/** A remote machine, not the person's own computer: a PTXP box or an SSH shell. */
export function remoteMachine(env: Record<string, string | undefined> = process.env): boolean {
  return Boolean(env.PT_BOX || env.SSH_CONNECTION || env.SSH_TTY);
}

/**
 * What stands between the person and the chat input at boot. Kortix works
 * best with their own computer linked (its files at their own paths, its
 * clipboard, `open`, its ports), so until one of theirs is live the input is
 * blocked by a deliberate choice: connect it, or skip for this run.
 *
 * - `none`: one of their computers is live (this one, or their Mac while the
 *   TUI runs on a PTXP box), or the gate does not apply.
 * - `resume`: this computer is paired with this host but not live: start it.
 * - `connect`: nothing of theirs is live, and this is their own machine.
 * - `elsewhere`: nothing is live, and this is a remote machine (a PTXP box,
 *   SSH): their own computer has to connect, not this one.
 */
export type ComputerGate = 'none' | 'resume' | 'connect' | 'elsewhere';

export function computerGate(input: {
  here: ComputerHere;
  /** `GET /tunnel/connections`; undefined while it loads (the gate waits, never flashes). */
  computers: readonly { isLive: boolean; ownerUserId?: string | null }[] | undefined;
  tty: boolean;
  inSession: boolean;
  remote: boolean;
  skipped: boolean;
  env?: Record<string, string | undefined>;
}): ComputerGate {
  if (!input.tty || input.inSession || input.skipped) return 'none';
  if ((input.env ?? process.env).KORTIX_TUI_COMPUTER_GATE === '0') return 'none';
  if (input.computers === undefined) return 'none';
  // Their own machine: owner-less ones are team machines, not this person's.
  if (input.computers.some((computer) => computer.isLive && computer.ownerUserId !== null)) return 'none';
  if (input.remote) return 'elsewhere';
  return input.here.kind === 'connected' ? 'resume' : 'connect';
}

export const COMPUTER_GATE_COPY: Record<Exclude<ComputerGate, 'none'>, { title: string; line: string; hint: string }> = {
  connect: {
    title: 'Connect this computer',
    line: 'Kortix works on your computer: its files at their own paths, its clipboard, its localhost. Connect it once to start.',
    hint: 'Enter connect · s skip for now',
  },
  resume: {
    title: 'This computer is not online',
    line: 'It is connected to Kortix but its agent is paused or stopped. Resume it so your sessions reach it.',
    hint: 'Enter resume · s skip for now',
  },
  elsewhere: {
    title: 'Connect your own computer',
    line: 'This machine is remote (a PTXP box or SSH). Open Kortix on your own computer, or run kortix computer connect there; this unlocks when it is online.',
    hint: 'Enter check again · s skip for now',
  },
};
