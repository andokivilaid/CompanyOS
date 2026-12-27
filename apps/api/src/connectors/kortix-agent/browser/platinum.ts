/**
 * Platinum Browsers, the part the Browser connector uses (Platinum docs:
 * browsers.md, browsers-profiles.md, browsers-identity.md, browsers-manage.md).
 *
 * An account's web identity lives in Platinum: a SEALED saved profile
 * (`exportable: false`: no key, Kortix's included, can download its cookies)
 * and the machine drawn from it. Every browser Kortix opens is restricted CDP
 * (`cdp_access: restricted`: its CDP clients drive pages but cannot read
 * cookies or stored data) and leaves through the managed residential proxy in
 * the account's country.
 *
 * The org is the sandbox org (PLATINUM_API_URL / PLATINUM_API_KEY): a browser is
 * a sandbox there, so its proxy charges arrive in the same billing feed as every
 * sandbox's (billing/services/residential-proxy-charges.ts).
 */
import { config } from '../../../config';
import { awaitPlatinumWriteSlot } from '../../../shared/platinum-write-lane';

/** A refusal or failure from Platinum, with its `code` when the body named one. */
export class BrowserPlatformError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | null = null,
    /** `state` and the retry hint (`Retry-After`, `retry_after_s`) when the answer carried them. */
    readonly details: { state?: string; retryAfterS?: number } = {},
  ) {
    super(message);
    this.name = 'BrowserPlatformError';
  }
}

/** What Platinum reports a browser has used (GET /v1/browsers/:id `usage`, an estimate). */
export interface BrowserUsage {
  running_seconds: number;
  residential_bytes: number;
}

export interface PlatinumBrowser {
  id: string;
  status: string;
  created_at?: string;
  /** From the create to the browser's hand-out (its ready mark); null until then. */
  started_in_ms?: number | null;
  /** The browser's sandbox: the id Platinum's billing events name. */
  sandbox_id?: string | null;
  cdp_url?: string;
  cdp_url_expires_at?: string;
  usage?: BrowserUsage | null;
  headful?: boolean;
  /** `{type: 'managed', country}` or a custom proxy's public part; null without one. */
  proxy?: Record<string, unknown> | null;
  /** `auto`: Platinum picks the network per site (a session's own browser). */
  mode?: string | null;
  metadata?: Record<string, string>;
  /** The active handoff, or the last one to end (GET only). */
  handoff?: Handoff | null;
  /** CAPTCHA solving as created (`solve: auto | manual | off`). Absent on a Platinum older than the field. */
  captcha?: { solve?: string; max_solves?: number } | null;
}

/** A Platinum handoff: a person holds the browser while the agent's input waits (browsers-manage.md "Hand off to a person"). */
export interface Handoff {
  id: string;
  status: 'active' | 'done' | 'failed' | 'timeout';
  block: 'input' | 'all';
  instructions: string | null;
  started_at: string;
  expires_at: string;
  ended_at: string | null;
}

export interface LiveLink {
  id: string;
  url: string;
  expires_at: string;
}

export interface SavedProfile {
  cookie_count: number;
  origins: string[];
}

export interface CreateBrowserInput {
  /** The saved profile to start from. Null: a fresh browser (a session's own browser, ./session.ts). */
  profileId: string | null;
  /** The account's settings as create fields (./settings.ts browserCreateFields): proxy, fingerprint, display, region, idle timeout. */
  fields: Record<string, unknown>;
  maxDurationMinutes: number;
  metadata: Record<string, string>;
  /** Sent again on a retry, it answers the same browser: `409 in_progress` while it starts. */
  idempotencyKey: string;
  /** How long this call waits. A cold start can take a minute; the create goes on in Platinum. */
  waitMs: number;
  /**
   * How long this call keeps asking while Platinum copies the browser template to the region
   * (its first create there, {@link replicating}). 0: answer at once; the caller asks again later.
   */
  replicatingBudgetMs?: number;
}

/** A create's total wait for a template copy: about a minute, then the caller falls back. */
export const REPLICATING_BUDGET_MS = 60_000;
/** One wait between two asks: Platinum's Retry-After, kept to 1..15 s. */
const REPLICATING_STEP_MAX_MS = 15_000;

let sleepImpl = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** Tests skip the waits between asks; never called in production. */
export function setPlatinumSleepForTests(fn: ((ms: number) => Promise<void>) | null): void {
  sleepImpl = fn ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
}

/** A wait between two asks to Platinum (the test seam above replaces it). */
export function sleep(ms: number): Promise<void> {
  return sleepImpl(ms);
}

/**
 * Platinum is copying the browser template to the browser's region (the first create there,
 * `409 template_not_resident` with `state: replicating` and a retry hint). The same create
 * succeeds once the copy lands; `state: failed` is a real failure.
 */
export function replicating(error: unknown): error is BrowserPlatformError {
  if (!(error instanceof BrowserPlatformError) || error.code !== 'template_not_resident') return false;
  // POST /v1/browsers passes the sandbox create's 409 on; a Platinum that drops its `state` still says what it does.
  return error.details.state === 'replicating' || (error.details.state === undefined && /being copied/.test(error.message));
}

/**
 * Platinum asks for a retry: a create refused while its browser image is set up after a release
 * (`503 browser_template_unavailable`, "try again in a minute"), or another 503 that names when to
 * retry. Nothing was made; the same create succeeds later.
 */
export function retryLater(error: unknown): error is BrowserPlatformError {
  return error instanceof BrowserPlatformError && error.status === 503 && (error.code === 'browser_template_unavailable' || error.details.retryAfterS !== undefined);
}

const DEFAULT_TIMEOUT_MS = 20_000;

/** Statuses of a browser that still exists and may run again. */
export const LIVE_BROWSER_STATUSES: ReadonlySet<string> = new Set(['starting', 'running', 'unresponsive', 'resuming']);

/** True when this deployment has a Platinum org: browsers are created there. */
export function browsersConfigured(): boolean {
  return Boolean(config.PLATINUM_API_URL && config.PLATINUM_API_KEY);
}

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;
let fetchImpl: Fetch = (input, init) => fetch(input, init);
/** Set while a test replaced the transport: its CDP URLs lead nowhere, so {@link warmCdp} does not dial them. */
let fakeTransport = false;
/** Tests replace the transport; never called in production. */
export function setPlatinumBrowsersFetchForTests(fn: Fetch | null): void {
  fetchImpl = fn ?? ((input, init) => fetch(input, init));
  fakeTransport = fn !== null;
}

// ── a browser's own region ───────────────────────────────────────────────────
//
// PLATINUM_API_URL is Platinum's global API. It forwards a call about a browser in another region to
// that region's control plane: one more hop (from us-east, about 0.2 to 0.7 s a call). A browser's
// calls (`/v1/browsers/<id>...`: its CDP URL, status, captcha, handoff, live link, files, delete) go
// to `https://<region>.<global host>` instead, the same key, once an answer named its region and that
// region has an API host of its own (REGIONAL_API_REGIONS); the global API serves the others. Creates
// stay on the global API: one call per browser, and a create retried elsewhere could make two.

/** The region of each browser an answer named, newest last. */
// replica-local: a replica that has not seen a browser's answer sends its calls to the global API,
// which forwards them: the same result, one hop slower.
const browserRegions = new Map<string, string>();
const BROWSER_REGIONS_MAX = 10_000;
/** A region whose host did not answer: its browsers use the global API until then. */
// replica-local: each replica finds an unreachable regional API on its own first call and falls back.
const regionDownUntil = new Map<string, number>();
const REGION_DOWN_MS = 10 * 60_000;
const REGION_LABEL = /^[a-z]{2,10}(?:-[a-z0-9]{1,20}){1,3}$/;
/**
 * The regions that have an API host of their own, `https://<region>.<global host>`. The global API
 * serves every other region itself (eu-west has no host of its own), so a browser there stays on it.
 */
const REGIONAL_API_REGIONS: ReadonlySet<string> = new Set(['us-east']);

function rememberRegion(id: unknown, region: unknown): void {
  if (typeof id !== 'string' || !id.startsWith('brw_') || typeof region !== 'string' || !REGION_LABEL.test(region)) return;
  browserRegions.delete(id);
  browserRegions.set(id, region);
  if (browserRegions.size > BROWSER_REGIONS_MAX) browserRegions.delete(browserRegions.keys().next().value!);
}

/** A browser answer, or a list of them: remember each one's region. */
function rememberRegions(parsed: unknown): void {
  if (!parsed || typeof parsed !== 'object') return;
  const record = parsed as { id?: unknown; region?: unknown; rows?: unknown };
  rememberRegion(record.id, record.region);
  if (Array.isArray(record.rows)) for (const row of record.rows) if (row && typeof row === 'object') rememberRegion((row as { id?: unknown }).id, (row as { region?: unknown }).region);
}

/** The regional API for a browser's calls, or null for the global one. */
function regionalBase(global: string, path: string): { base: string; region: string; browserId: string } | null {
  const browserId = /^\/v1\/browsers\/(brw_[A-Za-z0-9]+)/.exec(path)?.[1];
  const region = browserId ? browserRegions.get(browserId) : undefined;
  if (!browserId || !region || !REGIONAL_API_REGIONS.has(region) || (regionDownUntil.get(region) ?? 0) > Date.now()) return null;
  const url = new URL(global);
  if (url.hostname.startsWith(`${region}.`)) return null;
  return { base: `${url.protocol}//${region}.${url.host}${url.pathname.replace(/\/+$/, '')}`, region, browserId };
}

/** Tests start with no region remembered. */
export function resetBrowserRegionsForTests(): void {
  browserRegions.clear();
  regionDownUntil.clear();
}

async function call<T>(
  method: string,
  path: string,
  body?: unknown,
  opts: { timeoutMs?: number; idempotencyKey?: string; okStatuses?: number[]; raw?: Uint8Array<ArrayBuffer>; bytes?: boolean } = {},
): Promise<{ status: number; body: T }> {
  const global = (config.PLATINUM_API_URL || '').replace(/\/+$/, '');
  const key = config.PLATINUM_API_KEY || '';
  if (!global || !key) throw new BrowserPlatformError('Platinum is not configured', 503, 'browsers_not_configured');
  await awaitPlatinumWriteSlot(method);
  const regional = method === 'POST' && path === '/v1/browsers' ? null : regionalBase(global, path);
  if (regional) {
    try {
      return await send<T>(regional.base, method, path, body, key, opts);
    } catch (error) {
      // Not reached at all (DNS, connect): the call never ran there, so the global API takes it.
      if (error instanceof BrowserPlatformError && error.code === 'platinum_unreachable') regionDownUntil.set(regional.region, Date.now() + REGION_DOWN_MS);
      // Not there: the region was wrong or the browser moved; the global API finds it.
      else if (error instanceof BrowserPlatformError && error.status === 404) browserRegions.delete(regional.browserId);
      else throw error;
    }
  }
  return send<T>(global, method, path, body, key, opts);
}

async function send<T>(
  base: string,
  method: string,
  path: string,
  body: unknown,
  key: string,
  opts: { timeoutMs?: number; idempotencyKey?: string; okStatuses?: number[]; raw?: Uint8Array<ArrayBuffer>; bytes?: boolean },
): Promise<{ status: number; body: T }> {
  const headers: Record<string, string> = { Authorization: `Bearer ${key}`, 'User-Agent': 'kortix-api/browser-connector' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (opts.raw) headers['Content-Type'] = 'application/octet-stream';
  if (opts.idempotencyKey) headers['Idempotency-Key'] = opts.idempotencyKey;
  let res: Response;
  try {
    res = await fetchImpl(`${base}${path}`, {
      method,
      headers,
      body: opts.raw ?? (body === undefined ? undefined : JSON.stringify(body)),
      signal: AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    });
  } catch (error) {
    const timedOut = error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    throw new BrowserPlatformError(
      timedOut ? `Platinum did not answer ${method} ${pathLabel(path)} in time` : 'Platinum is unreachable',
      timedOut ? 504 : 502,
      timedOut ? 'platinum_timeout' : 'platinum_unreachable',
    );
  }
  if (opts.bytes && res.ok) return { status: res.status, body: new Uint8Array(await res.arrayBuffer()) as T };
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  if (!res.ok && !(opts.okStatuses ?? []).includes(res.status)) {
    const record = (parsed && typeof parsed === 'object' ? parsed : {}) as { error?: unknown; code?: unknown; state?: unknown; retry_after_s?: unknown };
    const message = typeof record.error === 'string' ? record.error : `HTTP ${res.status}`;
    const header = Number(res.headers.get('retry-after'));
    const retryAfterS = Number.isFinite(header) && header > 0 ? header : typeof record.retry_after_s === 'number' ? record.retry_after_s : undefined;
    throw new BrowserPlatformError(`Platinum ${method} ${pathLabel(path)}: ${message}`, res.status, typeof record.code === 'string' ? record.code : null, {
      ...(typeof record.state === 'string' ? { state: record.state } : {}),
      ...(retryAfterS !== undefined ? { retryAfterS } : {}),
    });
  }
  rememberRegions(parsed);
  return { status: res.status, body: parsed as T };
}

/** A path for messages and logs: Platinum ids become their kind, query strings go. */
function pathLabel(path: string): string {
  return (path.split('?')[0] ?? path).replace(/\/(brw|bpf|sbx|lvl)_[A-Za-z0-9]+/g, '/$1_…');
}

/** A sealed profile for one Browser account. */
export async function createProfile(input: { name: string; metadata: Record<string, string> }): Promise<{ id: string }> {
  const res = await call<{ id: string }>('POST', '/v1/browsers/profiles', { name: input.name, exportable: false, metadata: input.metadata });
  return { id: res.body.id };
}

/** Delete a saved profile. A profile already gone counts as deleted. */
export async function deleteProfile(profileId: string): Promise<void> {
  await call('DELETE', `/v1/browsers/profiles/${encodeURIComponent(profileId)}`, undefined, { okStatuses: [404] });
}

/**
 * A restricted-CDP browser from the account's profile, set up by the account's
 * settings (network, fingerprint, display, region, idle timeout). Platinum
 * deletes it at `max_duration_minutes` if Kortix never does (a crashed API, a
 * lost answer).
 */
export async function createBrowser(input: CreateBrowserInput): Promise<PlatinumBrowser> {
  const post = async (fields: Record<string, unknown>): Promise<PlatinumBrowser> => {
    const body = {
      ...fields,
      ...(input.profileId ? { profile_id: input.profileId } : {}),
      cdp_access: 'restricted',
      max_duration_minutes: input.maxDurationMinutes,
      on_expire: 'delete',
      metadata: input.metadata,
    };
    const budgetMs = input.replicatingBudgetMs ?? REPLICATING_BUDGET_MS;
    const started = Date.now();
    let slept = 0;
    for (;;) {
      try {
        // A refused create leaves no browser behind in Platinum, so the same key creates afresh.
        return (await call<PlatinumBrowser>('POST', '/v1/browsers', body, { timeoutMs: input.waitMs, idempotencyKey: input.idempotencyKey })).body;
      } catch (error) {
        if (!replicating(error)) throw error;
        const stepMs = Math.min(REPLICATING_STEP_MAX_MS, Math.max(1_000, (error.details.retryAfterS ?? 15) * 1_000));
        if (Math.max(Date.now() - started, slept) + stepMs > budgetMs) throw error;
        await sleepImpl(stepMs);
        slept += stepMs;
      }
    }
  };
  // Optional create fields a Platinum may refuse: `captcha` (not granted to the org, no solver set up,
  // or older than the field) and `mode: "auto"` (not granted, or older). The create is retried without
  // the refused field. A refusal Platinum repeats is remembered for a while, so later creates do not ask
  // first; an answer that shows the field granted forgets it. A refusal comes before Platinum makes
  // anything, so the same Idempotency-Key is free for the retry.
  let fields = input.fields;
  for (const field of OPTIONAL_FIELDS) if (field.asked(fields) && field.refusedUntil > Date.now()) fields = field.strip(fields);
  for (;;) {
    try {
      const browser = await post(fields);
      for (const field of OPTIONAL_FIELDS) if (field.granted?.(browser)) field.refusedUntil = 0;
      return browser;
    } catch (error) {
      const field = OPTIONAL_FIELDS.find((f) => f.asked(fields) && f.refused(error));
      if (!field) throw error;
      const memoMs = field.memoMs(error);
      if (memoMs > 0) field.refusedUntil = Date.now() + memoMs;
      fields = field.strip(fields);
    }
  }
}

/**
 * Platinum refused `captcha`: the org is not granted it (`403 captcha_solving_not_enabled`), the
 * installation has no solver (`503 captcha_solving_unavailable`), or the Platinum is older than
 * the field (`400 … Unrecognized key: "captcha"`).
 */
export function captchaRefused(error: unknown): boolean {
  if (!(error instanceof BrowserPlatformError)) return false;
  return captchaNotGranted(error) || (error.status === 503 && error.code === 'captcha_solving_unavailable');
}

/** A Platinum older than the request field `key` refuses the whole request (`400 … Unrecognized key: "<key>"`), before it does anything. */
function unknownKey(error: BrowserPlatformError, key: 'captcha' | 'mode'): boolean {
  return error.status === 400 && new RegExp(`unrecognized key[^"]*"${key}"`, 'i').test(error.message);
}

/** The captcha refusals Platinum repeats until an operator changes something: not granted, or an older Platinum. */
function captchaNotGranted(error: BrowserPlatformError): boolean {
  return (error.status === 403 && error.code === 'captcha_solving_not_enabled') || unknownKey(error, 'captcha');
}
function withoutCaptcha(fields: Record<string, unknown>): Record<string, unknown> {
  const { captcha: _captcha, ...rest } = fields;
  return rest;
}

/** A browser's CAPTCHA report (GET /v1/browsers/:id/captcha): its totals and the latest challenge. */
export interface CaptchaReport {
  solved: number;
  /** The latest challenge: its type, `solved`, `passed` (by waiting), `pending` or `failed` (with its code). */
  last: { type: string; status: string; code: string | null; host: string | null; at: string | null } | null;
}

/** What a browser solved and met last. Null when Platinum has no report (no CAPTCHA solving, or an older Platinum). */
export async function captchaReport(browserId: string): Promise<CaptchaReport | null> {
  try {
    const res = await call<{ totals?: { solved?: unknown }; solves?: unknown }>(
      'GET',
      `/v1/browsers/${encodeURIComponent(browserId)}/captcha?limit=1`,
      undefined,
      { okStatuses: [404, 409], timeoutMs: 5_000 },
    );
    const totals = res.status === 200 ? res.body?.totals : undefined;
    if (!totals) return null;
    const first = Array.isArray(res.body?.solves) ? (res.body.solves[0] as Record<string, unknown> | undefined) : undefined;
    const text = (v: unknown) => (typeof v === 'string' && v ? v.slice(0, 200) : null);
    return {
      solved: Math.max(0, Number(totals.solved) || 0),
      last: first && typeof first.type === 'string' && typeof first.status === 'string'
        ? { type: first.type, status: first.status, code: text(first.code), host: text(first.host), at: text(first.settled_at) ?? text(first.created_at) }
        : null,
    };
  } catch {
    return null;
  }
}

/**
 * Platinum refused mode "auto": the org is not granted it (`403 auto_mode_not_enabled`), or the
 * Platinum is older than the field (`400 … Unrecognized key: "mode"`).
 */
export function autoRefused(error: unknown): boolean {
  if (!(error instanceof BrowserPlatformError)) return false;
  return (error.status === 403 && error.code === 'auto_mode_not_enabled') || unknownKey(error, 'mode');
}
/** Without "auto": the datacenter network, as a session browser opens when no network is asked for. */
function withoutAuto(fields: Record<string, unknown>): Record<string, unknown> {
  const { mode: _mode, ...rest } = fields;
  return rest;
}

/** How long a refusal of `mode: "auto"` is remembered, so every create does not ask again first. */
const REFUSAL_MEMO_MS = 10 * 60_000;
/**
 * A captcha refusal is remembered for a minute at most, and only one Platinum repeats (not granted,
 * or an older Platinum): an org's grant can come at any moment, and solving must not stay off for
 * 10 minutes after it, nor after one passing refusal (no solver this instant: only that create goes without).
 */
export const CAPTCHA_REFUSAL_MEMO_MS = 60_000;
/** The create fields Platinum may refuse, and until when a refusal of each is remembered. */
const OPTIONAL_FIELDS: Array<{
  asked: (fields: Record<string, unknown>) => boolean;
  refused: (error: unknown) => boolean;
  strip: (fields: Record<string, unknown>) => Record<string, unknown>;
  /** How long this refusal is remembered; 0: only this create goes without the field. */
  memoMs: (error: unknown) => number;
  /** A create answer that shows the field granted: the refusal is forgotten. */
  granted?: (browser: PlatinumBrowser) => boolean;
  refusedUntil: number;
}> = [
  {
    asked: (f) => f.captcha !== undefined,
    refused: captchaRefused,
    strip: withoutCaptcha,
    memoMs: (error) => (error instanceof BrowserPlatformError && captchaNotGranted(error) ? CAPTCHA_REFUSAL_MEMO_MS : 0),
    granted: (browser) => browser.captcha?.solve === 'auto',
    refusedUntil: 0,
  },
  { asked: (f) => f.mode === 'auto', refused: autoRefused, strip: withoutAuto, memoMs: () => REFUSAL_MEMO_MS, refusedUntil: 0 },
];
/** Tests start with no refusal remembered. */
export function resetCreateRefusalsForTests(): void {
  for (const field of OPTIONAL_FIELDS) field.refusedUntil = 0;
}

/**
 * A create that is still starting: Platinum is still on it (`409 in_progress`), this call stopped
 * waiting, or Platinum is still copying the template to the region ({@link replicating}).
 */
export function stillStarting(error: unknown): boolean {
  return error instanceof BrowserPlatformError && (error.code === 'in_progress' || error.code === 'platinum_timeout' || replicating(error));
}

/**
 * A browser that exists but cannot take a link yet: Chromium restarting
 * (`503 browser_not_ready`, it comes back within a minute) or still starting or
 * resuming (`409 browser_not_running`). Retry; never tear it down for this.
 */
export function notReadyYet(error: unknown): boolean {
  return (
    error instanceof BrowserPlatformError &&
    (error.code === 'browser_not_ready' || error.code === 'browser_not_running' || error.code === 'platinum_timeout')
  );
}

/** Every browser tagged with these metadata pairs (deleted ones included), newest first. */
export async function listBrowsers(metadata: Record<string, string>): Promise<PlatinumBrowser[]> {
  const query = new URLSearchParams({ limit: '50' });
  for (const [k, v] of Object.entries(metadata)) query.set(`metadata[${k}]`, v);
  const res = await call<{ rows?: PlatinumBrowser[] }>('GET', `/v1/browsers?${query}`);
  return Array.isArray(res.body?.rows) ? res.body.rows : [];
}

/** The browser, or null when Platinum no longer has it. */
export async function getBrowser(browserId: string): Promise<PlatinumBrowser | null> {
  const res = await call<PlatinumBrowser>('GET', `/v1/browsers/${encodeURIComponent(browserId)}`, undefined, { okStatuses: [404] });
  return res.status === 404 ? null : res.body;
}

/** Delete a browser. One already gone counts as deleted. */
export async function deleteBrowser(browserId: string): Promise<void> {
  await call('DELETE', `/v1/browsers/${encodeURIComponent(browserId)}`, undefined, { okStatuses: [404], timeoutMs: 60_000 });
}

/**
 * Save the running browser into the profile; the answer names counts and origins, never values.
 * TODO(platinum ask: guarded save, `save-profile {require_origins}`): a save replaces the
 * profile even when the browser holds no sign-in; callers check `cookie_count` after.
 */
export async function saveProfile(browserId: string, profileId: string): Promise<SavedProfile> {
  const res = await call<Partial<SavedProfile>>(
    'POST',
    `/v1/browsers/${encodeURIComponent(browserId)}/save-profile`,
    { profile_id: profileId },
    { timeoutMs: 60_000 },
  );
  return {
    cookie_count: Number(res.body?.cookie_count ?? 0),
    origins: Array.isArray(res.body?.origins) ? res.body.origins.map(String) : [],
  };
}

/**
 * Resume a paused browser (an idle timeout paused it) and wait up to `timeoutMs`
 * for Chromium. A browser already running answers as it is.
 */
/** A file in a browser, as Platinum's files API lists it (GET /v1/browsers/:id/downloads, POST /uploads). */
export interface BrowserFile {
  name: string;
  size: number;
  sha256: string;
  mime: string;
  created_at: string;
}

/** A file's bytes take longer than an API call: up to 25 MB each way. */
const FILE_TIMEOUT_MS = 120_000;

/**
 * Put a file in for a page to upload (POST /v1/browsers/:id/uploads?name=). Platinum answers with
 * its path in the browser: give that to DOM.setFileInputFiles (`agent-browser upload <selector>
 * <path>`), the one path a restricted browser's clients may name there.
 */
export async function putBrowserUpload(browserId: string, name: string, bytes: Uint8Array<ArrayBuffer>): Promise<BrowserFile & { path: string }> {
  const { body } = await call<BrowserFile & { path: string }>('POST', `/v1/browsers/${browserId}/uploads?name=${encodeURIComponent(name)}`, undefined, {
    raw: bytes,
    timeoutMs: FILE_TIMEOUT_MS,
  });
  return body;
}

/** What the browser's pages downloaded (GET /v1/browsers/:id/downloads), and the downloads still running. */
export async function listBrowserDownloads(
  browserId: string,
): Promise<{ downloads: BrowserFile[]; running: Array<{ name: string; received_bytes: number; total_bytes: number }> }> {
  const { body } = await call<{ downloads?: BrowserFile[]; running?: Array<{ name: string; received_bytes: number; total_bytes: number }> }>(
    'GET',
    `/v1/browsers/${browserId}/downloads`,
    undefined,
    { timeoutMs: FILE_TIMEOUT_MS },
  );
  return { downloads: body?.downloads ?? [], running: body?.running ?? [] };
}

/** One download, whole (GET /v1/browsers/:id/downloads/:name). */
export async function readBrowserDownload(browserId: string, name: string): Promise<Uint8Array> {
  const { body } = await call<Uint8Array>('GET', `/v1/browsers/${browserId}/downloads/${encodeURIComponent(name)}`, undefined, {
    bytes: true,
    timeoutMs: FILE_TIMEOUT_MS,
  });
  return body;
}

export async function resumeBrowser(browserId: string, timeoutMs = 60_000): Promise<PlatinumBrowser> {
  const res = await call<PlatinumBrowser>('POST', `/v1/browsers/${encodeURIComponent(browserId)}/resume`, {}, { timeoutMs, okStatuses: [409] });
  return res.body;
}

/**
 * When Platinum starts billing a new browser: its hand-out, the create's ready mark
 * (`created_at + started_in_ms`). Platinum bills nothing of a create that never handed its browser out,
 * so a browser without `started_in_ms` is not billed (null). `sandboxStart`: a Platinum older than
 * `started_in_ms` bills from its sandbox's start.
 */
export function billedFrom(browser: Pick<PlatinumBrowser, 'created_at' | 'started_in_ms'>, sandboxStart: Date | null): Date | null {
  if (typeof browser.started_in_ms === 'number' && browser.created_at) {
    const at = Date.parse(browser.created_at) + browser.started_in_ms;
    if (Number.isFinite(at)) return new Date(at);
  }
  return browser.started_in_ms === null ? null : sandboxStart;
}

/** When a browser's sandbox last started and stopped, as Platinum bills it (GET /v1/sandboxes/:id). */
export interface SandboxTimes {
  state: string | null;
  startedAt: Date | null;
  stoppedAt: Date | null;
}

/**
 * The browser's sandbox times: Platinum bills compute from `startedAt` until
 * `stoppedAt` (a pause) or the delete. Null when Platinum did not answer or no
 * longer has the sandbox: a caller falls back to its own clock.
 */
export async function getSandboxTimes(sandboxId: string): Promise<SandboxTimes | null> {
  try {
    const res = await call<Record<string, unknown> | null>('GET', `/v1/sandboxes/${encodeURIComponent(sandboxId)}`, undefined, {
      okStatuses: [404],
      timeoutMs: 5_000,
    });
    if (res.status === 404 || !res.body) return null;
    const at = (value: unknown): Date | null => {
      if (typeof value !== 'string' && typeof value !== 'number') return null;
      const date = new Date(value);
      return Number.isFinite(date.getTime()) ? date : null;
    };
    const body = res.body;
    return {
      state: typeof body.state === 'string' ? body.state : null,
      startedAt: at(body.startedAt ?? body.started_at),
      stoppedAt: at(body.stoppedAt ?? body.stopped_at),
    };
  } catch {
    return null;
  }
}

export interface PlatinumRegion {
  region: string;
  label: string;
}

// replica-local: the org's regions, read at most once a minute per process.
const regionsCache = new Map<string, { at: number; regions: PlatinumRegion[] }>();

/**
 * The regions the org can create in now (GET /v1/regions). Null when Platinum
 * did not answer: a caller that needs them refuses instead of guessing.
 */
export async function listRegions(): Promise<PlatinumRegion[] | null> {
  const cached = regionsCache.get('org');
  if (cached && Date.now() - cached.at < 60_000) return cached.regions;
  try {
    const res = await call<unknown>('GET', '/v1/regions', undefined, { timeoutMs: 5_000 });
    const rows = Array.isArray(res.body) ? res.body : Array.isArray((res.body as { rows?: unknown })?.rows) ? (res.body as { rows: unknown[] }).rows : [];
    const regions = rows
      .map((r) => r as { region?: unknown; label?: unknown })
      .filter((r): r is { region: string; label?: unknown } => typeof r.region === 'string' && r.region.length > 0)
      .map((r) => ({ region: r.region, label: typeof r.label === 'string' && r.label ? r.label : r.region }));
    regionsCache.set('org', { at: Date.now(), regions });
    return regions;
  } catch {
    return null;
  }
}

/** Tests start each case with no cached regions. */
export function clearRegionsCacheForTests(): void {
  regionsCache.clear();
}

/** A fresh CDP URL for the lease holder. Minting wakes nothing; connecting does. */
export async function mintCdpUrl(browserId: string, ttlSeconds: number): Promise<{ cdp_url: string; expires_at: string }> {
  const res = await call<{ cdp_url: string; expires_at: string }>('POST', `/v1/browsers/${encodeURIComponent(browserId)}/cdp-url`, {
    ttl_seconds: ttlSeconds,
  });
  return res.body;
}

/** Paused by its idle timeout (or pausing): a connect does not always wake it (see {@link wakeForUse}). */
export const isPausedStatus = (status: string | null | undefined): boolean => status === 'paused' || status === 'pausing';

/**
 * Wake a browser the caller is about to hand out, when it is paused. A restricted browser paused under
 * an older CDP filter (Platinum raises the filter generation with a release, #4281) is not woken by a
 * connect: its cdp-url answers `409 browser_not_running` and its old URLs are refused until the
 * browser's own `POST /resume`, which brings it up to date (Chromium restarts once). `status`: the read
 * that decides it (null or unreadable: not resumed). `admit` runs right before the resume, on that same
 * read: a resume runs the browser again, so it passes the billing admission (402) every time. Answers
 * whether it resumed.
 */
export async function wakeForUse(browserId: string, status: string | null | undefined, admit: () => Promise<void>): Promise<boolean> {
  if (!isPausedStatus(status)) return false;
  await admit();
  await resumeBrowser(browserId);
  return true;
}

/**
 * {@link mintCdpUrl} for a browser the caller is about to use: one paused on `status` (the caller's read)
 * is resumed first; a `409 browser_not_running` on one that paused since then is read again and, paused,
 * resumed once and minted again. Every resume passes `admit` first. A browser still not ready (or whose
 * status cannot be read) answers as before ({@link notReadyYet}: retry).
 */
export async function mintCdpUrlForUse(
  browserId: string,
  ttlSeconds: number,
  opts: { status: string | null; admit: () => Promise<void> },
): Promise<{ cdp_url: string; expires_at: string }> {
  const resumed = await wakeForUse(browserId, opts.status, opts.admit);
  try {
    return await mintCdpUrl(browserId, ttlSeconds);
  } catch (error) {
    if (resumed || !(error instanceof BrowserPlatformError && error.code === 'browser_not_running')) throw error;
    const now = (await getBrowser(browserId).catch(() => null))?.status ?? null;
    if (!(await wakeForUse(browserId, now, opts.admit))) throw error;
    return mintCdpUrl(browserId, ttlSeconds);
  }
}

/**
 * Cut every client of a running browser off: Platinum rotates its CDP URL, so
 * every earlier URL and every open CDP connection ends (close 1008 within
 * ~60 ms, measured on Platinum Dev 2026-12-05). The browser and its pages keep
 * running; a URL minted afterwards connects again. The minted URL is dropped.
 */
export async function dropCdpClients(browserId: string): Promise<void> {
  await call('POST', `/v1/browsers/${encodeURIComponent(browserId)}/cdp-url`, { ttl_seconds: 60, rotate: true });
}

/**
 * A `control` live link for the person signing in: the page's screen, their
 * mouse and keyboard once they press "Take control", no address bar (a `drive`
 * link has one: the person here only signs in), no script, no cookies.
 * TODO(platinum ask: `allowed_origins` on live links): a link the person
 * follows on the site still leaves it, until the link or the lease ends.
 */
export async function mintControlLink(browserId: string, ttlSeconds: number): Promise<LiveLink> {
  const res = await call<LiveLink>('POST', `/v1/browsers/${encodeURIComponent(browserId)}/live-url`, { mode: 'control', ttl_seconds: ttlSeconds });
  return res.body;
}

/**
 * Open `url` in the browser's first page over its CDP URL (restricted CDP
 * allows navigation). Used before a person gets the live link, so the view
 * opens on the sign-in page instead of a blank tab.
 * TODO(platinum ask: `start_url` on create): drop this CDP round trip when create opens the page.
 */
export async function openPage(cdpUrl: string, url: string, timeoutMs = 15_000, opts: { onlyIfBlank?: boolean } = {}): Promise<void> {
  return openPageImpl(cdpUrl, url, timeoutMs, opts);
}

type OpenPage = (cdpUrl: string, url: string, timeoutMs: number, opts: { onlyIfBlank?: boolean }) => Promise<void>;
let openPageImpl: OpenPage = openPageOverCdp;
/** Tests replace the CDP navigation; never called in production. */
export function setOpenPageForTests(fn: OpenPage | null): void {
  openPageImpl = fn ?? openPageOverCdp;
}

/** One scoped socket owns request ids, response dispatch, deadline and teardown. */
class CdpFailure extends Error {
  constructor(readonly kind: 'refused' | 'closed' | 'deadline' | 'rpc', message: string) { super(message); }
}

async function withCdp<T>(cdpUrl: string, timeoutMs: number, work: (send: (method: string, params?: Record<string, unknown>, sessionId?: string) => Promise<Record<string, unknown>>) => Promise<T>): Promise<T> {
  const ws = new WebSocket(cdpUrl);
  let nextId = 1;
  const pending = new Map<number, { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void }>();
  const send = (method: string, params: Record<string, unknown> = {}, sessionId?: string) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  ws.onmessage = (event) => {
    let message: { id?: number; result?: Record<string, unknown>; error?: { message?: string } };
    try {
      message = JSON.parse(String(event.data));
    } catch {
      return;
    }
    if (typeof message.id !== 'number') return;
    const waiter = pending.get(message.id);
    // The id comes from the remote end: call only a callback this socket stored.
    if (!waiter) return;
    pending.delete(message.id);
    if (message.error) waiter.reject(new CdpFailure('rpc', message.error.message ?? 'CDP error'));
    else waiter.resolve(message.result ?? {});
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stopped = new Promise<never>((_, reject) => {
    ws.onerror = () => reject(new CdpFailure('refused', 'the browser did not accept the CDP connection'));
    ws.onclose = () => reject(new CdpFailure('closed', 'closed'));
    timer = setTimeout(() => reject(new CdpFailure('deadline', 'the browser did not open the page in time')), timeoutMs);
  });
  const opened = new Promise<void>((resolve) => { ws.onopen = () => resolve(); });
  try {
    return await Promise.race([opened.then(() => work(send)), stopped]);
  } finally {
    if (timer) clearTimeout(timer);
    for (const waiter of pending.values()) waiter.reject(new Error('closed'));
    pending.clear();
    try {
      ws.close();
    } catch {
      // already closed
    }
  }
}

async function openPageOverCdp(cdpUrl: string, url: string, timeoutMs: number, opts: { onlyIfBlank?: boolean }): Promise<void> {
  return withCdp(cdpUrl, timeoutMs, async (send) => {
    const { targetInfos } = (await send('Target.getTargets')) as { targetInfos?: Array<{ targetId: string; type: string; url?: string }> };
    const first = targetInfos?.find((t) => t.type === 'page');
    // A person may be half-way through a sign-in: only a blank tab is navigated again.
    if (opts.onlyIfBlank && first && first.url && !/^(about:blank|chrome:\/\/newtab)/.test(first.url)) return;
    let targetId = first?.targetId;
    if (!targetId) targetId = String(((await send('Target.createTarget', { url: 'about:blank' })) as { targetId?: string }).targetId ?? '');
    const { sessionId } = (await send('Target.attachToTarget', { targetId, flatten: true })) as { sessionId?: string };
    await send('Page.navigate', { url }, sessionId);
  }).catch((error: unknown) => {
    if (error instanceof CdpFailure && error.kind === 'closed') throw new Error('the browser did not open the page in time');
    throw error;
  });
}

/**
 * Answer a CDP client the way agent-browser attaches, until one full round
 * answers within `roundMs` or `budgetMs` runs out: open the socket, list the
 * targets, attach to the first page and evaluate `1`. agent-browser gives up on
 * a connect after about 5 s (two sockets, a dozen commands); a browser fresh
 * from its create can answer slower than that for its first seconds (measured
 * on Platinum Dev: 1.6–6.5 s for the first upgrade, then about 0.5 s). The
 * session browser runs this before it hands the CDP URL to agent-browser.
 * Never throws: false means the browser was still slow when the budget ran out.
 */
export async function warmCdp(cdpUrl: string, opts: { budgetMs: number; roundMs?: number } = { budgetMs: 8_000 }): Promise<boolean> {
  if (fakeTransport) return true;
  const roundMs = opts.roundMs ?? 2_000;
  const deadline = Date.now() + opts.budgetMs;
  while (Date.now() < deadline) {
    const started = Date.now();
    const answered = await cdpRound(cdpUrl, Math.min(roundMs * 3, Math.max(250, deadline - Date.now()))).catch(() => false);
    if (answered && Date.now() - started <= roundMs) return true;
  }
  return false;
}

/** One attach round over a fresh socket; true once it answered. */
async function cdpRound(cdpUrl: string, timeoutMs: number): Promise<boolean> {
  return withCdp(cdpUrl, timeoutMs, async (send) => {
    const targets = (await send('Target.getTargets')) as { targetInfos?: Array<{ targetId: string; type: string }> } | null;
    const page = targets?.targetInfos?.find((t) => t.type === 'page');
    if (!page) return targets !== null;
    const attached = (await send('Target.attachToTarget', { targetId: page.targetId, flatten: true })) as { sessionId?: string } | null;
    if (!attached?.sessionId) return false;
    return (await send('Runtime.evaluate', { expression: '1', returnByValue: true }, attached.sessionId)) !== null;
  }).catch(() => false);
}

/** The page a browser showed when it was read: its address and title. */
export interface BrowserPage {
  url: string;
  title: string;
  read_at: string;
}

/** A page-read URL lives this long; it is used until a minute before it ends. */
const PAGE_READ_URL_TTL_S = 600;
// replica-local: one CDP URL per running browser for reading its page, minted at most once per URL lifetime.
const pageReadUrls = new Map<string, { cdpUrl: string; until: number }>();

/**
 * The page a running browser shows (CDP `Target.getTargets`): the http(s) page a client is
 * attached to (the agent's agent-browser), else the first http(s) page. Platinum's REST API does
 * not report the page. One CDP URL per browser is minted and kept (a write, once per 9 minutes);
 * each read is one socket and one call (70–90 ms against Platinum Dev, 2026-12-05). Never call it on
 * a paused browser: a connection wakes it. Null when it has no such page or did not answer in time.
 */
export async function currentPage(browserId: string, timeoutMs = 2_000): Promise<BrowserPage | null> {
  if (fakeTransport) return null;
  const now = Date.now();
  let held = pageReadUrls.get(browserId);
  if (!held || held.until <= now) {
    for (const [id, entry] of pageReadUrls) if (entry.until <= now) pageReadUrls.delete(id);
    const minted = await mintCdpUrl(browserId, PAGE_READ_URL_TTL_S).catch(() => null);
    if (!minted) return null;
    held = { cdpUrl: minted.cdp_url, until: now + (PAGE_READ_URL_TTL_S - 60) * 1_000 };
    pageReadUrls.set(browserId, held);
  }
  const answer = await cdpCall(held.cdpUrl, 'Target.getTargets', timeoutMs).catch(() => 'refused' as const);
  // A rotated URL (a Browser account closed, ./session.ts) is refused: the next read mints again. A late
  // answer keeps the URL, so a slow browser costs no write per poll.
  if (answer === 'refused') pageReadUrls.delete(browserId);
  const targets = answer === 'refused' ? null : answer;
  const pages = ((targets?.targetInfos ?? []) as Array<{ type?: string; url?: string; title?: string; attached?: boolean }>).filter(
    (t) => t.type === 'page' && /^https?:/i.test(t.url ?? ''),
  );
  const page = pages.find((t) => t.attached) ?? pages[0];
  return page ? { url: page.url ?? '', title: page.title ?? '', read_at: new Date().toISOString() } : null;
}

/** One browser-level CDP call over a fresh socket: its result; `refused` when the socket closed first; null when late or an error. */
async function cdpCall(cdpUrl: string, method: string, timeoutMs: number): Promise<Record<string, unknown> | 'refused' | null> {
  return withCdp(cdpUrl, timeoutMs, (send) => send(method)).catch((error: unknown) =>
    error instanceof CdpFailure && (error.kind === 'closed' || error.kind === 'refused') ? 'refused' : null,
  );
}

// ─── live view and handoff (the session browser, ./session.ts) ──────────────

/** What a live link lets its viewer do (browsers-manage.md "Share a live view"). */
export type LiveMode = 'view' | 'control' | 'drive';
export const LIVE_MODES: readonly LiveMode[] = ['view', 'control', 'drive'];

/**
 * A live link of any mode, for one viewer. Never stored or logged: whoever holds the URL holds the link.
 * With `handoffId` (the browser's active handoff) the link is the handoff's own: its page says the viewer
 * has control and offers Done. A Platinum older than that field refuses it: the same link without it.
 */
export async function mintLiveLink(browserId: string, mode: LiveMode, ttlSeconds: number, opts: { handoffId?: string | null } = {}): Promise<LiveLink> {
  const path = `/v1/browsers/${encodeURIComponent(browserId)}/live-url`;
  if (opts.handoffId) {
    try {
      return (await call<LiveLink>('POST', path, { mode, ttl_seconds: ttlSeconds, handoff_id: opts.handoffId })).body;
    } catch (error) {
      if (!(error instanceof BrowserPlatformError && error.status === 400 && /handoff_id/.test(error.message))) throw error;
    }
  }
  return (await call<LiveLink>('POST', path, { mode, ttl_seconds: ttlSeconds })).body;
}

/**
 * Start a handoff: the browser's CDP connections (the agent's) are held back
 * (`block: input` refuses input, navigation and tab changes; `all` refuses
 * nearly everything) until it is completed or times out. Live links still act.
 * The person's link is a `drive` link: an address bar, tabs to open and close; it shows nothing of a tab
 * a page sent to a private address. A Platinum older than `mode` refuses the field: the same handoff
 * without it, on a `control` link.
 */
export async function startHandoff(
  browserId: string,
  input: { instructions: string; timeoutSeconds: number; block: 'input' | 'all' },
): Promise<{ handoff_id: string | null; url: string; expires_at: string }> {
  const start = (link: { mode?: 'drive' }) =>
    call<{ handoff?: { id?: string }; url: string; expires_at: string }>('POST', `/v1/browsers/${encodeURIComponent(browserId)}/handoff`, {
      instructions: input.instructions,
      timeout_seconds: input.timeoutSeconds,
      block: input.block,
      ...link,
    });
  const res = await start({ mode: 'drive' }).catch((error: unknown) => {
    if (error instanceof BrowserPlatformError && unknownKey(error, 'mode')) return start({});
    throw error;
  });
  return { handoff_id: res.body.handoff?.id ?? null, url: res.body.url, expires_at: res.body.expires_at };
}

/** End the handoff (only `handoffId` when given): the agent's input flows again. */
export async function completeHandoff(browserId: string, input: { handoffId: string | null; result: 'done' | 'failed' }): Promise<void> {
  await call('POST', `/v1/browsers/${encodeURIComponent(browserId)}/handoff/complete`, {
    result: input.result,
    ...(input.handoffId ? { handoff_id: input.handoffId } : {}),
  });
}
