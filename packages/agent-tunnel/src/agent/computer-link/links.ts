/**
 * The computer links this agent holds, one per session, and the
 * `computer.link` RPC method that starts them.
 *
 * Kortix calls `computer.link` when a private session of this computer's
 * owner needs the computer (a path, the clipboard, `open`). The method
 * answers `{ linking: true }` at once; the link dials the session's sandbox
 * in the background (`client.ts`) and answers its requests (`answer.ts`)
 * within this computer's settings (`policy.ts`).
 *
 * The owner sees it: one log line per link open and close, and the live links
 * (`<home>/links.json`, written by the running agent) in `status --json`, the
 * desktop app's menu and Kortix (`tunnel.access.state`). No notifications.
 *
 * A link also carries the session's ports (`ports.ts`: each sandbox port on
 * this computer's `localhost`) and TCP streams both ways (`streams.ts`). A
 * stream from the sandbox to this computer's `localhost` needs the `shell`
 * switch on here: a program on `localhost` is about as powerful as a command.
 */
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir, hostname as osHostname, tmpdir, userInfo } from 'node:os';
import { dirname, join, resolve } from 'node:path';

import { decideAccess, readAccess } from '../access';
import type { TunnelConfig } from '../config';
import { machineDisplayName } from '../device-auth';
import { isAlive } from '../process-liveness';
import type { RpcHandler } from '../capabilities/index';
import type { LocalPermission } from '../security/permission-guard';
import { agentTunnelHome } from '../service-paths';
import { c } from '../terminal';
import { agentTunnelVersion } from '../version';
import {
  ComputerFrameKind,
  parseComputerLinkOpen,
  parseComputerPorts,
  type ComputerLinkOpen,
  type ComputerOs,
} from '../../shared/computer-link';
import { ComputerAnswers, nodeSystem, type ComputerSystem } from './answer';
import {
  ComputerLinkClient,
  buildComputerHello,
  type LinkLimits,
  type LinkState,
  type LinkTimers,
  type OpenLinkSocket,
  type ProbeStatus,
} from './client';
import { ComputerPolicy, tempRoots, type PolicyOs } from './policy';
import { LocalPortRegistry, PortMemory, SessionPorts, type ForwardedPort, type PortLimits } from './ports';
import { StreamMux, type StreamLimits } from './streams';

const LINKS_FILE = 'links.json';
/** The first connection of a sandbox to a port here is logged once per this window. */
const LOCALHOST_LOG_EVERY_MS = 10 * 60_000;

export interface ComputerLinkSummary {
  sessionId: string;
  projectId: string;
  sessionTitle: string;
  /** ISO time the link was first asked for. */
  since: string;
  state: Exclude<LinkState, 'stopped'>;
  /** The sandbox's ports on this computer's `localhost`. */
  ports: ForwardedPort[];
}

export interface ComputerLinksOptions {
  config: TunnelConfig;
  /** This agent's home: access.json and links.json. */
  home?: string;
  /** The computer's home folder. */
  computerHome?: string;
  platform?: NodeJS.Platform;
  tmpDir?: string;
  user?: string;
  hostname?: string;
  system?: ComputerSystem;
  openSocket?: OpenLinkSocket;
  probeStatus?: ProbeStatus;
  timers?: LinkTimers;
  limits?: Partial<LinkLimits>;
  log?: (line: string) => void;
  now?: () => number;
  portLimits?: Partial<PortLimits>;
  streamLimits?: Partial<StreamLimits>;
}

interface Entry {
  target: ComputerLinkOpen;
  permission: LocalPermission | null;
  client: ComputerLinkClient;
  answers: ComputerAnswers;
  policy: ComputerPolicy;
  since: string;
  state: LinkState;
  ports: SessionPorts;
  streams: StreamMux;
  /** Sends a frame while the link is up. */
  send: ((kind: ComputerFrameKind, id: number, body?: Uint8Array) => boolean) | null;
}

function policyOs(platform: NodeJS.Platform): PolicyOs {
  return platform === 'darwin' ? 'macos' : platform === 'win32' ? 'windows' : 'linux';
}

function defaultLog(line: string): void {
  process.stdout.write(`  ${c.cyan}◆${c.reset} ${c.dim}${line.replace(/[\r\n]/g, ' ')}${c.reset}\n`);
}

/** The sandbox the link reaches, for the log: the runtime URL without its ticket. */
function sandboxLabel(target: ComputerLinkOpen): string {
  try {
    const url = new URL(target.runtimeUrl);
    return `${url.host}${url.pathname.replace(/\/+$/, '')}`;
  } catch {
    return 'unknown sandbox';
  }
}

const quoted = (title: string | undefined) => (title ? `"${title}"` : 'a session');

export class ComputerLinks {
  private options: ComputerLinksOptions;
  private readonly home: string;
  private readonly computerHome: string;
  private readonly os: PolicyOs;
  private readonly system: ComputerSystem;
  private readonly now: () => number;
  private readonly log: (line: string) => void;
  /** Every active filesystem grant of this computer, from the last permission sync. */
  private fileGrants: LocalPermission[] = [];
  private readonly entries = new Map<string, Entry>();
  private identity: { hostname: string; user: string } | null = null;
  /** Local numbers every linked session holds: the first to claim one keeps it. */
  private readonly portRegistry = new LocalPortRegistry();
  private portMemory: PortMemory | null = null;
  private readonly localhostLoggedAt = new Map<number, number>();

  constructor(options: ComputerLinksOptions) {
    this.options = options;
    this.home = options.home ?? agentTunnelHome();
    this.computerHome = options.computerHome ?? homedir();
    this.os = policyOs(options.platform ?? process.platform);
    this.system = options.system ?? nodeSystem();
    this.now = options.now ?? Date.now;
    this.log = options.log ?? defaultLog;
  }

  /** A re-pair replaced the credential: links opened from now on dial with it. */
  useConfig(config: TunnelConfig): void {
    this.options.config = config;
  }

  /** Starts the link for `target`'s session, or gives the running one the new ticket. */
  open(target: ComputerLinkOpen, permission: LocalPermission | null = null): void {
    const existing = this.entries.get(target.sessionId);
    if (existing) {
      existing.target = target;
      existing.permission = permission;
      existing.policy = this.policy(permission);
      existing.answers = this.answers(existing.policy, target, permission);
      existing.client.refresh(target);
      this.save();
      return;
    }
    const policy = this.policy(permission);
    const entry: Entry = {
      target,
      permission,
      policy,
      answers: this.answers(policy, target, permission),
      since: new Date(this.now()).toISOString(),
      state: 'connecting',
      client: null as unknown as ComputerLinkClient,
      ports: null as unknown as SessionPorts,
      streams: null as unknown as StreamMux,
      send: null,
    };
    entry.streams = new StreamMux({
      send: (kind, id, body) => entry.send?.(kind, id, body) ?? false,
      linked: () => entry.send !== null,
      incomingRefusal: (port) => this.localhostRefusal(entry, port),
      onIncoming: (port) => this.onLocalhostUse(entry, port),
      ...(this.options.streamLimits ? { limits: this.options.streamLimits } : {}),
    });
    entry.ports = new SessionPorts({
      sessionId: target.sessionId,
      registry: this.portRegistry,
      memory: (this.portMemory ??= new PortMemory(this.home)),
      onConnection: (port, socket) => entry.streams.carry(port, socket),
      onChange: () => {
        this.sendForwarded(entry);
        this.save();
      },
      log: this.log,
      ...(this.options.portLimits ? { limits: this.options.portLimits } : {}),
    });
    entry.client = new ComputerLinkClient({
      target,
      token: this.options.config.token,
      tunnelId: this.options.config.tunnelId,
      userAgent: `kortix-agent-tunnel/${agentTunnelVersion()}`,
      hello: () => this.hello(entry.policy),
      answer: (request, bytes, signal) => entry.answers.answer(request, bytes, signal),
      admit: () => this.admit(entry),
      ...(this.options.openSocket ? { openSocket: this.options.openSocket } : {}),
      ...(this.options.probeStatus ? { probeStatus: this.options.probeStatus } : {}),
      ...(this.options.timers ? { timers: this.options.timers } : {}),
      ...(this.options.limits ? { limits: this.options.limits } : {}),
      onState: (state, reason) => this.onState(target.sessionId, entry, state, reason),
      channel: {
        up: (send) => {
          entry.send = send;
          this.sendForwarded(entry);
          entry.streams.linkUp();
        },
        down: () => {
          entry.send = null;
          entry.streams.linkDown();
        },
        frame: (kind, id, body) => {
          if (kind === ComputerFrameKind.PORTS) {
            // Access turned off here applies to a link that carries only ports, too.
            const refusal = this.admit(entry);
            if (refusal) return entry.client.stop(refusal);
            let ports = null;
            try {
              ports = parseComputerPorts(JSON.parse(new TextDecoder().decode(body)));
            } catch {}
            if (ports) void entry.ports.update(ports.ports);
            return;
          }
          if (kind >= ComputerFrameKind.STREAM_OPEN && kind <= ComputerFrameKind.STREAM_WINDOW) entry.streams.frame(kind, id, body);
        },
        busy: () => entry.ports.count() > 0 || entry.streams.count() > 0,
      },
    });
    this.entries.set(target.sessionId, entry);
    this.log(`Computer link open: ${quoted(target.sessionTitle)} (${sandboxLabel(target)})`);
    this.save();
    entry.client.start();
  }

  close(sessionId: string, reason: string): void {
    this.entries.get(sessionId)?.client.stop(reason);
  }

  closeAll(reason = 'agent stopping'): void {
    for (const entry of [...this.entries.values()]) entry.client.stop(reason);
  }

  /** The computer woke from sleep: every link redials at once. */
  wake(): void {
    for (const entry of this.entries.values()) entry.client.wake();
  }

  /**
   * The grants changed: a link whose filesystem grant is gone closes. With
   * `fileGrants`, every active filesystem grant of this computer: a link takes
   * their union (a pairing holds read, write and delete as separate grants).
   */
  revalidate(granted: (permissionId: string) => boolean, fileGrants?: LocalPermission[]): void {
    if (fileGrants) this.fileGrants = fileGrants;
    for (const entry of [...this.entries.values()]) {
      const id = entry.permission?.permissionId;
      if (id && !granted(id)) entry.client.stop('the filesystem grant was revoked');
    }
  }

  list(): ComputerLinkSummary[] {
    return [...this.entries.entries()].map(([sessionId, entry]) => ({
      sessionId,
      projectId: entry.target.projectId,
      sessionTitle: entry.target.sessionTitle ?? '',
      since: entry.since,
      state: entry.state === 'stopped' ? 'waiting' : entry.state,
      ports: entry.ports.forwarded(),
    }));
  }

  /** FORWARDED: where each of the session's ports is on this computer. */
  private sendForwarded(entry: Entry): void {
    const forwarded = entry.ports.forwarded().map(({ port, local }) => ({ port, local }));
    entry.send?.(ComputerFrameKind.FORWARDED, 0, new TextEncoder().encode(JSON.stringify({ forwarded })));
  }

  /**
   * Why a sandbox may not reach `port` on this computer's `localhost`: the
   * shell switch is off here (a program on localhost is about as powerful as
   * a command), access is off, or the port is one of this computer's
   * forwards (the sandbox would reach itself: a loop).
   */
  private localhostRefusal(entry: Entry, port: number): string | null {
    if (!(this.options.config.enabledCapabilities ?? ['filesystem', 'shell', 'desktop']).includes('shell')) {
      return "this computer's settings do not allow connections to its localhost (the shell switch is off)";
    }
    if (this.portRegistry.isForwarded(port)) return `localhost:${port} is a sandbox port forwarded to this computer (a loop)`;
    const refusal = this.admit(entry);
    // Access is off here: the refusal goes out first, then the link stops.
    if (refusal) queueMicrotask(() => entry.client.stop(refusal));
    return refusal;
  }

  private onLocalhostUse(entry: Entry, port: number): void {
    const now = this.now();
    const last = this.localhostLoggedAt.get(port);
    if (last === undefined || now - last >= LOCALHOST_LOG_EVERY_MS) {
      this.localhostLoggedAt.set(port, now);
      this.log(`${quoted(entry.target.sessionTitle)} connected to localhost:${port} on this computer`);
    }
  }

  private onState(sessionId: string, entry: Entry, state: LinkState, reason: string): void {
    if (this.entries.get(sessionId) !== entry) return;
    entry.state = state;
    if (state === 'stopped') {
      this.entries.delete(sessionId);
      entry.streams.closeAll();
      void entry.ports.close().then(() => this.save());
      this.log(`Computer link closed: ${quoted(entry.target.sessionTitle)} (${sandboxLabel(entry.target)}): ${reason}`);
    }
    this.save();
  }

  /**
   * Before each request: access still allows it, and the grant has not
   * expired. Access changes on this computer apply to a running link.
   */
  private admit(entry: Entry): string | null {
    const expires = entry.permission?.expiresAt ? Date.parse(entry.permission.expiresAt) : NaN;
    if (!Number.isNaN(expires) && expires < this.now()) return 'the filesystem grant expired';
    return this.accessRefusal();
  }

  /** access.json is one small file: read before every request, so a change applies at once. */
  private accessRefusal(): string | null {
    const decision = decideAccess(readAccess(this.home), this.now());
    if (decision === 'run') return null;
    if (decision === 'off') return 'the owner turned off access to this computer';
    if (decision === 'denied') return 'the owner denied access on this computer';
    return 'access to this computer needs the owner to allow it again';
  }

  /**
   * What this computer's file grants allow together: the union of their
   * operations and paths. A grant without an operation list allows every
   * operation; one without paths does not narrow.
   */
  private grantScope(permission: LocalPermission | null): { operations: string[] | null; paths: string[] | null } {
    const grants = this.fileGrants.length > 0 ? this.fileGrants : permission ? [permission] : [];
    let operations: string[] | null = [];
    let paths: string[] | null = [];
    for (const grant of grants) {
      const scope = (grant.scope ?? {}) as { operations?: unknown; paths?: unknown };
      if (!Array.isArray(scope.operations)) operations = null;
      else if (operations) operations.push(...scope.operations.filter((o): o is string => typeof o === 'string'));
      if (!Array.isArray(scope.paths) || scope.paths.length === 0) paths = null;
      else if (paths) paths.push(...scope.paths.filter((p): p is string => typeof p === 'string'));
    }
    if (grants.length === 0) return { operations: null, paths: null };
    return { operations, paths };
  }

  private policy(permission: LocalPermission | null): ComputerPolicy {
    const { operations, paths } = this.grantScope(permission);
    const narrow: string[][] = [];
    const allowed = this.options.config.allowedPaths ?? [];
    // The default `allowedPaths` is the home folder: only a narrower list narrows the link.
    if (allowed.length > 0 && !(allowed.length === 1 && resolve(allowed[0]!) === resolve(this.computerHome))) narrow.push(allowed);
    if (paths && paths.length > 0) narrow.push(paths);
    // This agent's own program folders run code. One that holds the home folder (the script run from ~) would refuse every write: skipped.
    const home = resolve(this.computerHome);
    const programDirs = [dirname(process.execPath), ...(process.argv[1] ? [dirname(resolve(process.argv[1]))] : [])].filter(
      (dir) => home !== dir && !home.startsWith(`${dir}/`),
    );
    return new ComputerPolicy({
      os: this.os,
      home: this.computerHome,
      tmpDirs: tempRoots(this.os, this.options.tmpDir ?? tmpdir()),
      agentHome: this.home,
      blockedPaths: this.options.config.blockedPaths ?? [],
      readOnly: operations ? !operations.includes('write') : false,
      narrow,
      neverWrite: programDirs,
      env: { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, ZDOTDIR: process.env.ZDOTDIR },
    });
  }

  private answers(policy: ComputerPolicy, target: ComputerLinkOpen, permission: LocalPermission | null): ComputerAnswers {
    const { operations } = this.grantScope(permission);
    return new ComputerAnswers({
      policy,
      os: this.os,
      desktop: this.desktopEnabled(),
      system: this.system,
      log: this.log,
      ...(target.sessionTitle ? { sessionTitle: target.sessionTitle } : {}),
      allowDelete: operations ? operations.includes('delete') : true,
      // `open http://localhost:3000` in the sandbox opens this computer's forward of 3000.
      localPort: (port) => this.entries.get(target.sessionId)?.ports.localFor(port),
      now: this.now,
    });
  }

  private desktopEnabled(): boolean {
    return (this.options.config.enabledCapabilities ?? ['filesystem', 'shell', 'desktop']).includes('desktop');
  }

  private hello(policy: ComputerPolicy) {
    this.identity ??= {
      hostname: this.options.hostname ?? (machineDisplayName() || osHostname()),
      user: this.options.user ?? safeUser(),
    };
    return buildComputerHello({
      os: this.os as ComputerOs,
      hostname: this.identity.hostname,
      user: this.identity.user,
      home: this.computerHome,
      readOnly: policy.readOnly,
      desktop: this.desktopEnabled(),
      agentVersion: agentTunnelVersion(),
    });
  }

  /** `<home>/links.json`, atomic and private. A write failure never stops a link. */
  private save(): void {
    try {
      mkdirSync(this.home, { recursive: true, mode: 0o700 });
      const file = join(this.home, LINKS_FILE);
      const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
      writeFileSync(tmp, `${JSON.stringify({ pid: process.pid, links: this.list() }, null, 2)}\n`, { mode: 0o600 });
      try {
        chmodSync(tmp, 0o600);
      } catch {}
      renameSync(tmp, file);
    } catch {}
  }
}

function safeUser(): string {
  try {
    return userInfo().username;
  } catch {
    return process.env.USER ?? process.env.USERNAME ?? '';
  }
}

/** The live links, for `status --json`. A file left by a process that is gone lists none. */
export function readComputerLinks(home: string = agentTunnelHome()): ComputerLinkSummary[] {
  try {
    const parsed = JSON.parse(readFileSync(join(home, LINKS_FILE), 'utf8')) as { pid?: unknown; links?: unknown };
    if (!isAlive(parsed.pid) || !Array.isArray(parsed.links)) return [];
    return parsed.links.filter(
      (link): link is ComputerLinkSummary =>
        typeof link === 'object' && link !== null && typeof (link as ComputerLinkSummary).sessionId === 'string',
    );
  } catch {
    return [];
  }
}

/** The path of a session sandbox's runtime base (`…/v1/p/<id>/8000`), or null. */
function sandboxRuntimePath(runtimeUrl: string): string | null {
  const path = new URL(runtimeUrl).pathname.replace(/\/+$/, '');
  return /^(?:\/[A-Za-z0-9._-]+)*\/v1\/p\/[A-Za-z0-9._-]+\/8000$/.test(path) ? path : null;
}

function invalidParams(message: string): Error {
  return new Error(`Invalid params: ${message}`);
}

/**
 * `computer.link`: requires the filesystem grant (the agent's guard checked
 * it; this is the second check), a runtime URL on this agent's own API, and
 * answers at once.
 */
export function createComputerLinkHandler(config: TunnelConfig, links: ComputerLinks): RpcHandler {
  return async (params) => {
    const permission = params.__permission as LocalPermission | undefined;
    if (permission?.capability !== 'filesystem') throw new Error('Permission denied: filesystem permission required');
    const { __permission: _permission, permissionId: _id, ...rest } = params;
    const target = parseComputerLinkOpen(rest);
    if (!target) throw invalidParams('computer.link needs sessionId, projectId, runtimeUrl and a ticket');
    // The agent dials only the API it is paired with. The request names the
    // session sandbox; its origin is the API's own view of itself (a tunnel URL
    // on a local stack) and is never dialed.
    const path = sandboxRuntimePath(target.runtimeUrl);
    if (!path) throw invalidParams('the runtime URL must name a session sandbox (…/v1/p/<id>/8000)');
    links.open({ ...target, runtimeUrl: `${new URL(config.apiUrl).origin}${path}` }, permission);
    return { linking: true };
  };
}
