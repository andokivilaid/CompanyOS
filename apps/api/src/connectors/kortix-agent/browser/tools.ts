/**
 * `kortix_browser`: the Browser connector, the agent's one way to a Platinum
 * browser. `open` with no account opens the session's own browser: fresh, no
 * saved login (./session.ts openOwnSessionBrowser, the browser agent-browser in
 * the session launches into). `open` with an account opens that account's
 * saved sign-in (./accounts.ts). `create_account` adds an account for the
 * person the agent works for (./accounts.ts createForCaller); `status` and
 * `report_signed_out` act on one account (the account the gateway resolved:
 * `--account`, the session's binding, or the only one). The account and the
 * caller come from the per-call token (./call-token.ts), never from the
 * arguments.
 *
 * Risk: `open` with an account is a write (it acts as the person on the site):
 * in a workspace whose tool rules follow risk it asks a person first, and
 * "allow for this session" covers the rest of the session. With no account the
 * gateway runs it as a read: it reaches no one's identity. The other tools,
 * `create_account` included, manage only Kortix's own accounts, lease and
 * state, never the site, so they run as reads.
 *
 * An account's CDP URL goes back under `caller_only`: `kortix connectors call …
 * --secrets-to <file>` writes it to a 0600 file and the transcript keeps only
 * the path. The session's own browser answers none: agent-browser in the
 * session already drives it.
 */
import { CALLER_ONLY_KEY } from '../../args-preview';
import { type AgentTool, b, i, READ, s, schema, strs, ToolInputError, WRITE } from '../tool';
import {
  BrowserAccountError,
  closeForCaller,
  createForCaller,
  openForCaller,
  reportSignedOut,
  statusForCaller,
  type BrowserCaller,
} from './accounts';
import { CAPTCHA_WAIT_MAX_MS, captchaForAgent } from './captcha';
import {
  BROWSER_UPLOAD_MAX_BYTES,
  type OwnBrowserNetwork,
  SessionBrowserError,
  closeOwnSessionBrowser,
  openOwnSessionBrowser,
  parkOwnSessionBrowser,
  putSessionBrowserFile,
  requestHumanHandoff,
  sessionBrowserDownload,
  sessionBrowserDownloads,
  sessionBrowserForAgent,
  sessionCaptchaState,
  waitSessionCaptcha,
} from './session';


export interface BrowserToolState {
  projectId: string;
  connectionId: string;
  caller: BrowserCaller;
}

/** A refusal the agent can act on, as the tool error text. */
async function run<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof BrowserAccountError || error instanceof SessionBrowserError) {
      const held = typeof error.details.held_until === 'string' ? ` (held until ${error.details.held_until})` : '';
      const retry = typeof error.details.retry_after_seconds === 'number' ? ` (retry after ${error.details.retry_after_seconds} s)` : '';
      throw new ToolInputError(`${error.code}: ${error.message}${held}${retry}`);
    }
    throw error;
  }
}

type Ctx = Parameters<AgentTool['run']>[1];

/** The calling session, for a call that names no account: the session's own browser. `reads`: an operator acting as a customer may read it. */
function ownBrowserCaller(ctx: Ctx, reads = false): { projectId: string; sessionId: string; userId: string | null } | null {
  const state = ctx.state as unknown as { projectId: string; connectionId: string };
  if (state.connectionId) return null;
  const caller = (ctx as Ctx & { caller?: BrowserCaller }).caller;
  if (caller?.actingAs && !reads) {
    throw new ToolInputError('browser_account_acting_as: a browser cannot be opened while acting as a customer.');
  }
  if (!caller?.sessionId) {
    throw new ToolInputError('browser_account_required: with no agent session, name the account with --account "<label>" (kortix connectors accounts kortix-browser).');
  }
  return { projectId: state.projectId, sessionId: caller.sessionId, userId: caller.userId };
}

/** The session that holds the browser a file goes to or comes from: its own, or an account's it opened. */
function fileSession(ctx: Ctx): { projectId: string; sessionId: string } {
  const caller = (ctx as Ctx & { caller?: BrowserCaller }).caller;
  const state = ctx.state as unknown as { projectId: string };
  if (!caller?.sessionId || caller.actingAs) throw new ToolInputError('browser_files_no_session: only an agent session passes files to its browser.');
  return { projectId: state.projectId, sessionId: caller.sessionId };
}

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** `network` of `open` with no account; absent keeps the workspace's default. */
function ownNetwork(value: unknown): OwnBrowserNetwork | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (value === 'direct' || value === 'residential') return value;
  throw new ToolInputError('browser_network_invalid: network is "direct" or "residential".');
}

function target(ctx: Ctx, writes = true): BrowserToolState {
  const state = ctx.state as unknown as { projectId: string; connectionId: string };
  if (!state.connectionId) {
    throw new ToolInputError('browser_account_required: name the account with --account "<label>" (kortix connectors accounts kortix-browser), or add one with create_account.');
  }
  const caller = (ctx as Ctx & { caller?: BrowserCaller }).caller;
  if (!caller || (!caller.sessionId && !caller.userId)) {
    throw new ToolInputError('browser_account_no_caller: call the Browser connector through the Kortix connector gateway (kortix connectors call).');
  }
  if (writes && caller.actingAs) {
    throw new ToolInputError('browser_account_acting_as: Browser accounts cannot be changed while acting as a customer. Only status is available.');
  }
  return { projectId: state.projectId, connectionId: state.connectionId, caller };
}

export const BROWSER_TOOLS: readonly AgentTool[] = [
  {
    name: 'create_account',
    title: 'Add a Browser account',
    description:
      'Add a Browser account for a site that needs the person’s sign-in, private to them; never send them to Settings for it. Reuse an account that fits first (kortix connectors accounts kortix-browser). The answer carries person_url: post it in the chat; the person signs in there and presses Done. Call status with --account until state is "connected", then open --account. A site that needs no sign-in needs no account: call open with no --account.',
    inputSchema: schema({
      site_url: s('The site’s sign-in page, e.g. https://www.example.com/login.'),
      label: s('The account’s name, e.g. "Example (alice)". Default: the site’s host.'),
      country: s('ISO country of the browser and its managed proxy exit (default US).'),
      display: s('"headless" (default) or "headful" (only when a person must watch it live).'),
      os: s('"auto" (default), "linux", "windows" or "mac".'),
      proxy: s('"managed" (default: a stable residential address in country) or "none" (the browser’s own datacenter address).'),
      idle_minutes: i('Pause the browser after this many idle minutes (0: never).'),
      max_minutes: i('The longest one open keeps its browser, in minutes.'),
    }),
    annotations: READ,
    async run(args, ctx) {
      const { projectId } = ctx.state as unknown as { projectId: string };
      const caller = (ctx as Ctx & { caller?: BrowserCaller }).caller;
      if (!caller) throw new ToolInputError('browser_account_no_caller: call the Browser connector through the Kortix connector gateway (kortix connectors call).');
      return run(() => createForCaller({ projectId, caller, args }));
    },
  },
  {
    name: 'open',
    title: 'Open the Agent browser',
    description:
      'Open the Agent browser the person can watch live and take over. No --account: a fresh browser with no saved login, for any site that needs no sign-in; it leaves through the datacenter network (fastest); when status shows network auto, a site that blocks it moves to a residential address by itself. Otherwise network "residential" only for a site that blocks datacenter IPs (a block page, 403 or "unusual traffic" on the direct network): it reopens the fresh browser on a residential address. --account "<label>": that account’s saved sign-in, on its own residential address. Always run it with --secrets-to <file> (an account’s CDP URL is written there; never print it), then drive it with agent-browser open <url>: agent-browser in this session drives this browser. Calling open again returns the same browser. Close it when done.\n\n' +
      'A captcha is never yours to solve: when status shows captcha auto the browser solves it; otherwise call request_human at once. With captcha auto, never click a captcha or its box; before you submit what it guards, run wait_captcha and submit only once it answers captcha_state solved (the box can still look unticked). A submit while it is solving is refused and costs a second solve. Call request_human too for a sign-in code or two-factor prompt and a payment confirmation; never guess codes. Headful does not change captchas.',
    inputSchema: schema({
      minutes: i('With an account: how long to hold it, 5 to 240 minutes. Default 30. Calling open again extends it.'),
      network: s('No account: omit it (the datacenter network, or auto where Platinum picks per site), "direct" to force the datacenter network, or "residential" (only for a site that blocks datacenter IPs).'),
    }),
    annotations: WRITE,
    async run(args, ctx) {
      const own = ownBrowserCaller(ctx);
      if (own) {
        const network = ownNetwork(args.network);
        const opened = await run(() => openOwnSessionBrowser({ ...own, network }));
        return {
          browser: 'fresh',
          headful: opened.headful,
          signed_in: 'no: a fresh browser with no saved login',
          ...captchaForAgent(await sessionCaptchaState(own.projectId, own.sessionId).catch(() => null)),
          next: 'agent-browser open <url>: agent-browser in this session drives this browser',
        };
      }
      const t = target(ctx);
      const opened = await run(() => openForCaller({ ...t, minutes: args.minutes }));
      // agent-browser in the session holds the session's own browser: park it, so its next command launches into the account.
      if (t.caller.sessionId) await parkOwnSessionBrowser(t.caller.sessionId);
      const { cdp_url, cdp_url_expires_at, ...rest } = opened;
      const captcha = t.caller.sessionId ? await sessionCaptchaState(t.projectId, t.caller.sessionId).catch(() => null) : null;
      return {
        ...rest,
        signed_in: rest.state === 'connected' ? 'expected: confirm on the account’s own page, never by loading the login page' : 'no: the account is signed out; call close, then send the person status.person_url to connect it again',
        ...captchaForAgent(captcha),
        next: 'agent-browser open <url>: agent-browser in this session drives this browser',
        [CALLER_ONLY_KEY]: { cdp_url, cdp_url_expires_at },
      };
    },
  },
  {
    name: 'close',
    title: 'Close the browser',
    description:
      'Close the browser when the task is done. No --account: the fresh browser is deleted. --account "<label>": what changed (cookies, site storage) is saved into the account first; save: false skips the save (after the site signed you out).',
    inputSchema: schema({ save: b('With an account, false: close without saving. Default true.') }),
    annotations: READ,
    async run(args, ctx) {
      const own = ownBrowserCaller(ctx);
      if (own) return run(() => closeOwnSessionBrowser(own));
      const t = target(ctx);
      return run(() => closeForCaller({ ...t, save: args.save !== false }));
    },
  },
  {
    name: 'status',
    title: 'Browser or account status',
    description:
      'No --account: the session’s browser now: whether it runs, whether the person has control, the request you are waiting on, and captcha (auto or off) with captcha_state: solving, solved, failed or none (before a submit, wait_captcha waits for it). --account "<label>": the account’s site and country, whether it is signed in (state: connected, signed_out, connecting: poll it after create_account until the person has signed in), whether its browser is open and by whom, and person_url: the Kortix page where a person connects it again.',
    inputSchema: schema({}),
    annotations: READ,
    async run(_args, ctx) {
      const own = ownBrowserCaller(ctx, true);
      if (own) {
        const view = await run(() => sessionBrowserForAgent(own));
        if (!view) return { browser: null, next: 'No browser open in this session. Open one: kortix connectors call kortix-browser open --secrets-to <file>.' };
        const { captcha, request, ...browser } = view;
        return {
          browser,
          ...(request ? { waiting_for_person: { reason: request.reason, until: request.expires_at } } : {}),
          ...captchaForAgent(captcha),
        };
      }
      const t = target(ctx, false);
      const status = await run(() => statusForCaller(t));
      const captcha = t.caller.sessionId ? await sessionCaptchaState(t.projectId, t.caller.sessionId).catch(() => null) : null;
      return { ...status, ...captchaForAgent(captcha) };
    },
  },
  {
    name: 'wait_captcha',
    title: 'Wait for the browser to solve its captcha',
    description:
      `Run before you submit a form or press a button that a captcha on the page guards (captcha auto): it answers once the browser has solved it (captcha_state solved: submit now), at most ${CAPTCHA_WAIT_MAX_MS / 1000} s. A submit while it is solving goes out without the answer: the site refuses it and shows a new captcha, a second billed solve. failed: call request_human. Never click the captcha meanwhile.`,
    inputSchema: schema({ timeout_seconds: i(`The longest wait, 1 to ${CAPTCHA_WAIT_MAX_MS / 1000} seconds. Default ${CAPTCHA_WAIT_MAX_MS / 1000}.`) }),
    annotations: READ,
    async run(args, ctx) {
      const caller = (ctx as Ctx & { caller?: BrowserCaller }).caller;
      const state = ctx.state as unknown as { projectId: string };
      if (!caller?.sessionId) throw new ToolInputError('browser_captcha_no_session: only an agent session waits for its browser’s captcha.');
      const timeout = typeof args.timeout_seconds === 'number' && args.timeout_seconds > 0 ? Math.min(args.timeout_seconds, CAPTCHA_WAIT_MAX_MS / 1000) * 1000 : undefined;
      const waited = await run(() => waitSessionCaptcha(state.projectId, caller.sessionId!, timeout));
      if (waited.state === null) {
        if (!waited.view) return { browser: null, next: 'No browser open in this session: open the page first (agent-browser open <url>).' };
        return { ...captchaForAgent(waited.view) };
      }
      const next =
        waited.state === 'solved'
          ? 'Solved: submit now (the box can still look unticked; never click it).'
          : waited.state === 'failed'
            ? 'The browser could not solve it: call request_human.'
            : waited.state === 'solving'
              ? 'Still solving: run wait_captcha once more, then submit.'
              : 'The browser met no captcha on this page: carry on.';
      return { ...captchaForAgent(waited.view), waited_seconds: Math.round(waited.waitedMs / 100) / 10, next };
    },
  },
  {
    name: 'request_human',
    title: 'Ask the person to take over the browser',
    description:
      'Hand the browser to the person for one step only they can do: a sign-in code or two-factor prompt, a payment or checkout confirmation, a consent only they may give, or a captcha. A captcha is never yours to solve: when status shows captcha auto the browser solves it; otherwise call request_human at once. Never ask for anything else you can do yourself, and never guess codes. reason: one line the person reads, e.g. "Sign in to LinkedIn". The chat shows them a card that opens the browser with control; your clicks and typing are held until they press Done. End your turn right after this call and say only what the person must do; never mention timers, waking or schedules. Set no follow-up or reminder: you continue on the same tab after they press Done, or hear that the request timed out (30 minutes).',
    inputSchema: schema({ reason: s('What the person should do, in one line, e.g. "Sign in to LinkedIn" or "Solve the captcha on example.com". At most 200 characters.') }, ['reason']),
    annotations: READ,
    async run(args, ctx) {
      const own = ownBrowserCaller(ctx);
      const caller = (ctx as Ctx & { caller?: BrowserCaller }).caller;
      const state = ctx.state as unknown as { projectId: string };
      const session = own ?? (caller?.sessionId && !caller.actingAs ? { projectId: state.projectId, sessionId: caller.sessionId } : null);
      if (!session) throw new ToolInputError('browser_request_no_session: only an agent session can hand its browser to a person.');
      const asked = await run(() => requestHumanHandoff({ projectId: session.projectId, sessionId: session.sessionId, reason: args.reason }));
      return {
        ...asked,
        next: 'End your turn now: say only what the person must do; never mention timers, waking or schedules. Run no browser command meanwhile (your input is held until they press Done) and set no follow-up.',
      };
    },
  },
  {
    name: 'upload_file',
    title: 'Put a workspace file into the browser',
    description:
      'Give a page in this session’s browser a file from this computer: the browser runs in the cloud, so agent-browser upload cannot read a local path. A file is attached from /workspace/artifacts (or output, reports, deliverables): `mkdir -p /workspace/artifacts && cp report.csv /workspace/artifacts/ && kortix connectors call kortix-browser upload_file \'{"name":"report.csv"}\' --attach /workspace/artifacts/report.csv`, then `agent-browser upload <file input> <path>` with the path this answers. Up to 25 MB, or the browser’s own limit if lower (its refusal names it).',
    inputSchema: schema(
      {
        name: s('The file name the page sees, e.g. "report.csv".'),
        attachments: strs('The file, one item: --attach <path> fills it (base64).'),
      },
      ['name'],
    ),
    annotations: READ,
    async run(args, ctx) {
      const session = fileSession(ctx);
      const name = typeof args.name === 'string' ? args.name.trim() : '';
      if (!name) throw new ToolInputError('browser_file_name_required: name is the file name the page sees, e.g. "report.csv".');
      const items = Array.isArray(args.attachments) ? args.attachments : [];
      if (items.length !== 1 || typeof items[0] !== 'string' || !BASE64.test(items[0].replace(/\s+/g, ''))) {
        throw new ToolInputError('browser_file_required: attach exactly one file: --attach <path>.');
      }
      const bytes = new Uint8Array(Buffer.from(items[0], 'base64'));
      if (bytes.length > BROWSER_UPLOAD_MAX_BYTES) throw new ToolInputError(`browser_file_too_large: ${bytes.length} bytes; a file goes in up to ${BROWSER_UPLOAD_MAX_BYTES} bytes.`);
      const put = await run(() => putSessionBrowserFile({ ...session, name, bytes }));
      return { ...put, next: `agent-browser upload <file input> ${put.path}` };
    },
  },
  {
    name: 'downloads',
    title: 'Files the browser downloaded',
    description:
      'What pages in this session’s browser downloaded (a click on a download link saves it in the browser, not on this computer). No name: the list, with each file’s size and sha256. name: that file as content_base64, up to 40 MB: `kortix connectors call kortix-browser downloads \'{"name":"invoice.pdf"}\' --out /tmp/dl.json`, then `jq -r .data.result.structuredContent.content_base64 /tmp/dl.json | base64 -d > /workspace/invoice.pdf`. A file that needs no sign-in: fetch it with curl instead.',
    inputSchema: schema({ name: s('A file name from the list. Omit it for the list.') }),
    annotations: READ,
    async run(args, ctx) {
      const session = fileSession(ctx);
      const name = typeof args.name === 'string' ? args.name.trim() : '';
      if (!name) {
        const listed = await run(() => sessionBrowserDownloads(session));
        return {
          ...listed,
          next: listed.downloads.length
            ? 'Bring one here: downloads with {"name":"<name>"} --out /tmp/dl.json, then jq -r .data.result.structuredContent.content_base64 /tmp/dl.json | base64 -d > /workspace/<name>.'
            : 'No download yet. Click the page’s download link (agent-browser click), then list again.',
        };
      }
      const { bytes, ...file } = await run(() => sessionBrowserDownload({ ...session, name }));
      return { ...file, content_base64: Buffer.from(bytes).toString('base64') };
    },
  },
  {
    name: 'report_signed_out',
    title: 'Report that the site signed the account out',
    description:
      'Call when the site shows its sign-in page instead of the account. The account is marked signed out and you get person_url: close the browser with save: false, then tell the person to connect the account again there. Never type a password for the account.',
    inputSchema: schema({ note: s('What you saw, e.g. "redirected to /login". At most 300 characters.') }),
    annotations: READ,
    async run(args, ctx) {
      const t = target(ctx);
      return run(() => reportSignedOut({ ...t, note: args.note }));
    },
  },
];
