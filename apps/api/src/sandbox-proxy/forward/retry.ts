import { HTTPException } from 'hono/http-exception';
import { logger } from '../../lib/logger';
import { setContextField } from '../../lib/request-context';
import { PlatinumHttpError } from '../../shared/platinum';
import { ingressTargetUrl } from '../../platform/providers/ingress-url';
import { DEAD_CREDENTIAL_BURST_SUPPRESSED } from '../../shared/dead-credential-log';
import { logWindowDecision, logWindowWarnDecision } from '../../shared/log-window';
import { isPlatinumNotRunningVerdict } from '../../shared/platinum-not-running';
import {
  buildSandboxUpstreamHeaders,
  invalidatePreviewLink,
  markSandboxUsed,
  resolveSandboxIngress,
  wakeSandbox,
} from '../backend';
import { jsonProxyError } from '../pre-prompt-env-sync';
import {
  clientResponseHeaders,
  isBrowserNavigation,
  isConnectionRefusedError,
  longTurnTimeoutResponse,
  portUnreachableResponse,
  sanitizeRedirectLocation,
} from '../preview-response';
import { PROXY_HOP_HEADER, PROXY_UPSTREAM_STATUS_HEADER } from '../proxy-hop';
import {
  PROXY_RETRY_BUDGET_MS,
  PROXY_RETRY_DELAYS_MS,
  isEnvRpcRequest,
  isFileImportRequest,
  isLongTurnCompletionRequest,
  isUploadRequest,
} from '../preview-retry-budget';
import { releasePromptDelivery } from '../prompt-dedupe';
import { portFailureHop } from '../proxy-hop';
import { shouldBypassIngressCache } from '../sse-stall';
import type { ForwardRequest, ForwardState } from './context';
import { clearDialDead, dialDeadKey, DIAL_LIVENESS_PATH, isDialDeadCandidate, maybeProbeDialDeadCandidate, recordDialTimeout, shouldFailFast } from './dial-dead';
import { placePromptWireId, syncEnvBeforeTurnStart } from './turn-start';
import {
  buildUpstreamRequestHeaders,
  PROXY_CONNECT_TIMEOUT_MESSAGE,
  respondFromUpstream,
  sendUpstreamAttempt,
} from './upstream';
import { isDaemonRuntimeNotReady } from './wake';
import { countProxyResponseBytes, proxyByteClass } from '../proxy-bytes';

// The retry loop around the upstream hop: per-attempt budget, auto-wake of a
// stopped box, re-resolving a stale ingress link, and the give-up response.

const RETRY_DELAYS_MS = PROXY_RETRY_DELAYS_MS;
const MAX_RETRIES = RETRY_DELAYS_MS.length;

/** The request-scoped values the attempts share but never change. */
interface RetryPlan {
  nonReplayableWrite: boolean;
  sseStallKey: string;
}

// 2. Forward with auto-wake retry.
export async function forwardWithRetry(
  req: ForwardRequest,
  requestBody: ArrayBuffer | undefined,
): Promise<Response> {
  const { sandboxId, port, method, remainingPath, upstreamPort, promptDelivery } = req;
  const state: ForwardState = {
    requestBody,
    // The wire id the runtime will actually see, once the placement check has
    // run — the client's, or the proxy's re-mint. Echoed on the response so the
    // sender can correlate, and written into `turnIdentity` so the ledger and the
    // daemon's exact-message probe match the message that exists.
    effectiveMessageId: null,
    wakeTriggered: false,
    // False until this request reaches the non-idempotent upstream fetch, and
    // again once that attempt PROVED the box never saw the body: a later
    // attempt that fails before its own fetch is then no ambiguous failure.
    // Failures before the fetch, such as env synchronization, are safe to retry.
    promptDeliveryMayHaveReachedUpstream: false,
    // A blocking session-turn (`POST /session/:id/message`) whose single attempt
    // (it gets ~the whole remaining budget, see proxyAttemptTimeoutMs) still hit
    // the connect-timer. That's a legitimately long-running, healthy turn, not a
    // stalled connection — see the giveup branch below for why it gets its own
    // response instead of the generic "sandbox unreachable" one.
    sawLongTurnTimeout: false,
    // A prompt delivery whose failure is AMBIGUOUS — a timeout/abort/reset where
    // the runtime may already hold the message. When true we must NOT release the
    // dedupe claim on the unreachable path below (a retry could double-enqueue).
    // It stays false only when every attempt PROVED nothing was delivered
    // (connection refused), which is the one case a retry may safely re-deliver.
    promptDeliveryMaybeAccepted: false,
    // Which hop the LAST attempt got as far as, for the give-up response below.
    // An attempt that never resolved an ingress address failed at the provider
    // edge; once it has one, everything after it is the box itself. Never dialling
    // at all (out of budget on the first pass) is the provider-edge case too — we
    // have no evidence about the box.
    lastAttemptHop: 'provider_ingress',
  };
  // A file upload is non-replayable for the same reason a prompt delivery is,
  // and the consequence is worse. The daemon NEVER overwrites: it writes with
  // O_CREAT|O_EXCL and, on collision, suffixes the name. So re-sending a body it
  // already wrote does not get absorbed — it lands a SECOND file. With this loop
  // retrying up to 4 times and the SDK retrying up to 3 on top, one user action
  // could deposit up to 12 copies and still report failure.
  // An attachment import is the same class: the daemon downloads the file and
  // does not observe a disconnect, so a replay downloads it a second time. Only
  // on the daemon port — `/file/import` elsewhere is the user's own route.
  const uploadDelivery =
    isUploadRequest({ method, path: remainingPath }) ||
    isFileImportRequest({ method, path: remainingPath, port: upstreamPort }) ||
    isEnvRpcRequest({ method, path: remainingPath, port: upstreamPort });
  // Requests whose body must never be sent twice.
  const nonReplayableWrite = promptDelivery || uploadDelivery;

  // Wall-clock budget so a cold/dead sandbox returns our friendly page BEFORE
  // the 60s ALB idle timeout severs the connection (→ Cloudflare's bare 502).
  const proxyStartedAt = Date.now();
  setContextField('proxy_attempts', '0');

  // `isSseEventStreamRequest` is computed earlier now (see the R2 comment
  // above `prefetchedIngress`) — its streams still get a byte-counting
  // passthrough (below), and a previous stream that answered 200 without EVER
  // writing a byte — the stale-cached-ingress signature, which produces no
  // error status and therefore never invalidated anything — still costs the
  // next connect its cache entry, so it re-resolves instead of re-dialling the
  // same dead address for the rest of the 5-minute TTL. See `sse-stall.ts`.
  const sseStallKey = `${sandboxId}:${port}`;
  const plan: RetryPlan = { nonReplayableWrite, sseStallKey };

  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    const budgetRemainingMs = PROXY_RETRY_BUDGET_MS - (Date.now() - proxyStartedAt);
    if (budgetRemainingMs <= 500) break; // out of budget → friendly page below
    try {
      const outcome = await forwardAttempt(req, state, plan, attempt, budgetRemainingMs);
      if (outcome === 'retry') continue;
      return outcome;
    } catch (err) {
      // Re-throw our own HTTP exceptions (400, 403, etc.) — don't retry those.
      if (err instanceof HTTPException) throw err;
      if ((await recoverFromAttemptError(req, state, plan, attempt, err)) === 'stop') break;
    }
  }

  return giveUpForward(req, state);
}

/**
 * Ship the give-up line of an exhausted forward (every attempt answered
 * 502/503) through the shared log-noise throttle
 * (shared/log-window.ts); the client response is never throttled —
 * every exhausted request still gets the port-unreachable page or the
 * passthrough 502, and lands in the request-completion logs. The line fired
 * once per failed request, and the failed-request rate IS the caller's poll
 * rate: one browser preview pane polling a stopped dev server emitted 49
 * warns in 15 min from ONE sandbox (KRTX-4695). First line per (sandbox,
 * port) window ships; the next window's line carries `suppressed`; severity
 * follows the window's volume (KRTX-4454) so a one-off dead port ships info
 * and a hammered one stays warn. Keyed per sandbox and port — not on the
 * message — so one dead port cannot mask another's first line.
 */
export function reportPortNotAnswering(
  message: string,
  sandboxId: string,
  port: number,
  now = Date.now(),
): void {
  reportPortOutcome(message, 'still-not-answering', sandboxId, port, now);
}

/**
 * Ship the fast-fail line of a dial-dead box through the same throttle: the
 * request never dialled (the box's last two dials timed out), and its rate is
 * the caller's poll rate — the same burst cadence the give-up line throttles.
 * Keyed per (sandbox, port) window, so the two settled outcomes (a request
 * that dialled and exhausted, one that was skipped) each ship their own first
 * line.
 */
export function reportDialDeadFastFail(sandboxId: string, port: number, now = Date.now()): void {
  reportPortOutcome(
    `[PREVIEW] Sandbox ${sandboxId}:${port} not dialled — marked dial-dead after repeated connect timeouts, failing this request fast`,
    'dial-dead-fast-fail',
    sandboxId,
    port,
    now,
  );
}

/** Ship the ladder-stop line of an UNCONFIRMED candidate through the same
 *  throttle: the box timed out twice, the HTTP probe has not settled yet, so
 *  this request stops dialling without fast-failing later ones. Its own
 *  message keeps the sweep's `marked dial-dead` line exclusive to confirmed
 *  marks. */
export function reportDialDeadLadderStop(sandboxId: string, port: number, now = Date.now()): void {
  reportPortOutcome(
    `[PREVIEW] Sandbox ${sandboxId}:${port} stopped dialling after repeated connect timeouts — HTTP probe settling the dial-dead mark`,
    'dial-dead-stop',
    sandboxId,
    port,
    now,
  );
}

/** The shared log-noise throttle behind both settled-outcome lines. */
function reportPortOutcome(
  message: string,
  kind: string,
  sandboxId: string,
  port: number,
  now: number,
): void {
  const key = `preview port ${kind} ${sandboxId}:${port}`;
  const { log, suppressed } = logWindowDecision(key, now);
  if (!log) return;
  const fields = { sandboxId, port, suppressed };
  // The escalation shares the hourly warn cap of the other burst-band sites
  // (logWindowWarnDecision): a grind hour cannot ship every window's line at
  // warn and re-trip the infra-sweep's 10/h new-warn-pattern bar (KRTX-4674).
  if (suppressed >= DEAD_CREDENTIAL_BURST_SUPPRESSED && logWindowWarnDecision(key, now)) logger.warn(message, fields);
  else logger.info(message, fields);
}

/** One attempt: resolve ingress, prepare the turn, send, and classify the answer. */
async function forwardAttempt(
  req: ForwardRequest,
  state: ForwardState,
  plan: RetryPlan,
  attempt: number,
  budgetRemainingMs: number,
): Promise<Response | 'retry'> {
  const { sandboxId, port, method, remainingPath, queryString, upstreamPort, record, ingressRequest, ptl, userId, serviceKey } = req;
  const dialKey = dialDeadKey(sandboxId, port);

  // A confirmed dial-dead box (two connect timeouts AND an HTTP probe through
  // the ingress that got no answer) gets no dial at all — the ladder's
  // remaining attempts would each hang the full connect timer against a path
  // that answers no request (KRTX-4459). Reads fail fast to the same give-up
  // response they would have reached ~45 s later; writes keep the ladder and
  // its ambiguity guards. Once per probe window one request dials again
  // (shouldFailFast renews the slot), so a revived box is served again.
  if (!plan.nonReplayableWrite && shouldFailFast(dialKey)) {
    state.lastAttemptHop = portFailureHop(upstreamPort);
    setContextField('proxy_last_failure', 'dial_dead');
    reportDialDeadFastFail(sandboxId, port);
    return giveUpForward(req, state);
  }
  setContextField('proxy_attempts', String(attempt + 1));
  state.lastAttemptHop = 'provider_ingress';
  if (req.isSseEventStreamRequest && attempt === 0 && shouldBypassIngressCache(plan.sseStallKey)) {
    console.warn(
      `[PREVIEW] previous /global/event stream for ${sandboxId}:${port} delivered 0 bytes — re-resolving ingress`,
    );
    invalidatePreviewLink(sandboxId, port);
  }
  // `prefetchedIngress` is null on this exact path — it is never started
  // for `isSseEventStreamRequest` (see the R2 comment above it), which is
  // what lets the invalidation just above always win against a stale
  // resolve instead of racing it.
  const ingress =
    attempt === 0 && req.prefetchedIngress
      ? await req.prefetchedIngress
      : await resolveSandboxIngress(record, ingressRequest);
  ptl.mark('ingress');
  state.lastAttemptHop = portFailureHop(upstreamPort);
  const previewUrl = ingress.url;
  const targetUrl = ingressTargetUrl(ingress, remainingPath + queryString);

  // A candidate streak (two connect timeouts, not yet confirmed) asks the
  // box's HTTP layer directly — the one observable the HTTPS provider edge
  // passes through from the box (a TCP connect proves only the edge, and the
  // streak only ever forms on header timeouts, so TCP is reachable for exactly
  // the cases it holds). The probe dials the LIVENESS path, never the request's
  // route: the connect timer bounds the header phase, so a probe of a hung
  // route would hang with it and confirm the mark against a box whose other
  // routes are healthy — an unknown path is the one request every real server
  // answers from its own layer (typically a fast 404). The probe is detached:
  // the request keeps today's ladder, and the probe's verdict fast-fails the
  // requests after it. Writes skip it; the probe is shared per key, so a
  // concurrent burst spawns one probe.
  if (!plan.nonReplayableWrite) {
    void maybeProbeDialDeadCandidate(dialKey, {
      url: ingressTargetUrl(ingress, DIAL_LIVENESS_PATH),
      headers: ingress.headers,
    });
    // The ladder also stops on the unconfirmed candidate: a third dial against
    // a box that timed out twice buys another 15 s hang, and the probe settles
    // the mark for the requests that follow.
    if (attempt > 0 && isDialDeadCandidate(dialKey)) {
      reportDialDeadLadderStop(sandboxId, port);
      return giveUpForward(req, state);
    }
  }

  if (req.turnStartEnvSync) {
    const refusal = await syncEnvBeforeTurnStart(req, state, previewUrl, ingress.headers);
    if (refusal) return refusal;
  }

  // Build forwarding headers: copy the client's (minus stripped), force
  // identity encoding, regenerate trace headers, then apply the sandbox
  // auth/identity headers (service key, preview token, signed user-context)
  // last so they always win.
  ptl.mark('env-sync');
  const authHeaders = await buildSandboxUpstreamHeaders({
    sandboxId,
    userId,
    serviceKey,
    providerHeaders: ingress.headers,
    adminMfaVerified: req.access.kind === 'principal' ? req.access.adminMfaVerified : undefined,
  });

  await placePromptWireId(req, state, previewUrl, authHeaders);

  const headers = buildUpstreamRequestHeaders(req, previewUrl, authHeaders);

  // Only log retries — the happy path is already covered by the
  // per-request "Request completed" INFO line, and logging every proxied
  // asset (e.g. each _next/static chunk) floods the console.
  if (attempt > 0) {
    console.log(
      `[PREVIEW] ${method} ${sandboxId}:${port}${remainingPath} -> ${targetUrl} (retry ${attempt})`,
    );
  }

  const sent = await sendUpstreamAttempt(
    req,
    state,
    targetUrl,
    headers,
    budgetRemainingMs,
    plan.nonReplayableWrite,
  );
  if ('refusal' in sent) return sent.refusal;
  const upstream = sent.upstream;
  // The dial reached the box — any answer, even an error status, proves the
  // path and drops a dial-dead mark (a revived box is served again).
  clearDialDead(plan.sseStallKey);

  const failure = await handleUpstreamFailureStatus(req, state, plan, upstream, previewUrl, attempt);
  if (failure) return failure;

  return countProxyResponseBytes(
    await respondFromUpstream(req, state, upstream, plan.sseStallKey),
    proxyByteClass(req.upstreamPort, req.remainingPath),
  );
}

/**
 * The upstream statuses this proxy acts on instead of passing through: a
 * redirect, a rejected signed context, the daemon's not-ready 503, a
 * port-not-ready 502/503, and a definitive 400.
 * Returns the response to send, `'retry'` for another attempt, or null to
 * pass the upstream response through.
 */
async function handleUpstreamFailureStatus(
  req: ForwardRequest,
  state: ForwardState,
  plan: RetryPlan,
  upstream: Response,
  previewUrl: string,
  attempt: number,
): Promise<Response | 'retry' | null> {
  const { sandboxId, port, method, remainingPath, origin, redirectPrefix, record, userId, serviceKey, promptDedupeKey, incomingHeaders, upstreamPort, ptl, turn } = req;
  const { nonReplayableWrite } = plan;

  if (upstream.status >= 300 && upstream.status < 400) {
    await turn.abandon();
    if (promptDedupeKey) releasePromptDelivery(promptDedupeKey);
    const respHeaders = clientResponseHeaders(upstream.headers, origin);
    const safeLocation = sanitizeRedirectLocation(
      previewUrl,
      upstream.headers.get('location'),
      redirectPrefix,
    );
    if (safeLocation) respHeaders.set('Location', safeLocation);
    return new Response(null, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: respHeaders,
    });
  }

  if (upstream.status === 401 && serviceKey && userId) {
    await turn.abandon();
    // Refused before the daemon ran the prompt: the retry must deliver.
    if (promptDedupeKey) releasePromptDelivery(promptDedupeKey);
    console.warn(`[PREVIEW] Sandbox ${sandboxId}:${port} rejected signed user context`);
    return jsonProxyError({ error: 'sandbox proxy authentication rejected' }, 502, origin);
  }

  // A sandbox that isn't ready answers 503 (the daemon's not-ready answer, or
  // the service temporarily unavailable) or 502 (the box runs but the port
  // isn't listening yet). Retry so users don't see errors during the boot window.
  if (upstream.status === 503) {
    const bodyText = await upstream
      .clone()
      .text()
      .catch(() => '');
    if (isDaemonRuntimeNotReady(upstream.headers, bodyText)) {
      void markSandboxUsed(sandboxId);
      // The daemon rejected the request as not-ready, so the runtime did NOT
      // enqueue the prompt. Release the dedupe claim so the client's retry
      // (once the runtime is up) actually delivers instead of short-circuiting
      // to a bogus 200 "duplicate" that would drop the message.
      if (promptDedupeKey) releasePromptDelivery(promptDedupeKey);
      await turn.abandon();
      const notReadyHeaders = clientResponseHeaders(upstream.headers, origin);
      // Attribute the designed answer (proxy-hop.ts). The hop is the PORT's
      // hop, not a hardcoded `daemon`: a user app on an ordinary port that
      // mimics the daemon's not-ready shape (the match is header/body text)
      // must not borrow the daemon's identity — as `upstream_port` its GET
      // 503 stays logged (request-log-suppression.ts suppresses only the
      // daemon-attributed shapes) and
      // the probe counts it, while the real boot-window answer on the
      // session-data ports (8000/4096/4097 — /lsp/diagnostics, /permission,
      // /vcs/diff, …) is suppressed instead of paging a route 5xx rise.
      notReadyHeaders.set(PROXY_HOP_HEADER, portFailureHop(upstreamPort));
      notReadyHeaders.set(PROXY_UPSTREAM_STATUS_HEADER, String(upstream.status));
      if (notReadyHeaders.get('Access-Control-Allow-Origin')) {
        notReadyHeaders.set(
          'Access-Control-Expose-Headers',
          `${PROXY_HOP_HEADER}, ${PROXY_UPSTREAM_STATUS_HEADER}`,
        );
      }
      // The answer is built from the clone; release the original, or its
      // unread body pins the upstream connection until GC (KRTX-2803).
      await upstream.body?.cancel().catch(() => {});
      return new Response(bodyText, {
        status: upstream.status,
        statusText: upstream.statusText,
        headers: notReadyHeaders,
      });
    }
  }

  // A port exposed a moment ago (`resolveIngress` exposes on first use): the
  // Platinum control plane caches a sandbox's route for 1 s and the edge for
  // 200 ms, so a request in that window gets the edge's own
  // `404 port-not-exposed`. A desktop panel opened right after the session
  // started framed that page and kept it. The edge answered itself, so even a
  // write is safe to send again; past the retry budget the 404 passes through.
  if (
    upstream.status === 404 &&
    upstream.headers.get('x-pt-edge-verdict') === 'port-not-exposed' &&
    attempt < MAX_RETRIES
  ) {
    logger.warn('[PREVIEW] edge has no route for the port yet', {
      sandboxId,
      port,
      attempt: attempt + 1,
    });
    state.promptDeliveryMayHaveReachedUpstream = false;
    invalidatePreviewLink(sandboxId, port);
    await upstream.body?.cancel().catch(() => {});
    await new Promise((r) => setTimeout(r, RETRY_DELAYS_MS[attempt]));
    return 'retry';
  }

  if (upstream.status === 502 || upstream.status === 503) {
    setContextField('proxy_last_failure', `upstream_${upstream.status}`);
    // A prompt-delivery or upload POST is NEVER retried on a 5xx: an upstream
    // 502 can mean the sandbox already accepted the body (the gateway just
    // dropped the response), so re-POSTing would enqueue the message twice or
    // write the file twice. Pass the upstream response straight through to the
    // passthrough below. GET/idempotent requests retry as before. The one
    // exception: the Platinum edge marks every answer it gives itself with
    // `x-pt-edge-verdict` — it did not proxy the request, so the box never
    // saw the body and a replay cannot deliver it twice (CFG-12).
    const edgeRefused = upstream.headers.has('x-pt-edge-verdict');
    // The edge answered for a refused daemon port: the daemon is dead on a
    // running box. Start its relaunch now; waiting for the next `/start` or
    // reaper tick left uploads 502ing for minutes (KRTX-4438). Dynamic import:
    // the repair wiring must stay out of this module's static graph
    // (module-graph.test.ts).
    if (edgeRefused && upstream.status === 502 && portFailureHop(upstreamPort) === 'daemon') {
      void import('../../projects/surface')
        .then(({ repairDeadDaemonOnEdgeRefusal }) => repairDeadDaemonOnEdgeRefusal(req.record.sandboxId))
        .catch((err) =>
          logger.warn('[PREVIEW] dead-daemon repair request failed', {
            sandboxId,
            error: err instanceof Error ? err.message : String(err),
          }),
        );
    }
    if ((!nonReplayableWrite || edgeRefused) && attempt < MAX_RETRIES) {
      // Port not ready yet — sandbox is booting (container running, port down).
      // Always `info`: the loop is actively recovering from this attempt, so a
      // settled request must not page. A per-attempt `warn` makes the log rate
      // polls x attempts during a transient — a half-hour provider blip turned
      // every daemon-port poll into warns and paged the sweep at 186x baseline
      // (KRTX-4673; same amplification class as KRTX-4365's user-port warns).
      // The give-up line below is the one a failed request leaves, throttled
      // (KRTX-4695).
      logger.info(
        `[PREVIEW] Sandbox ${sandboxId}:${port} returned ${upstream.status} (port not ready, attempt ${attempt + 1}/${MAX_RETRIES + 1})`,
      );
      state.promptDeliveryMayHaveReachedUpstream = false;
      invalidatePreviewLink(sandboxId, port);
      await upstream.body?.cancel().catch(() => {});
      await new Promise((r) => setTimeout(r, RETRY_DELAYS_MS[attempt]));
      return 'retry';
    }
    // The port never answered within the retry budget. Only a genuinely failed
    // request (every attempt answered 502/503) reaches the emit below; through
    // the throttle its rate tracks hammered (sandbox, port) pairs, not polls.
    if (attempt >= MAX_RETRIES) {
      reportPortNotAnswering(
        `[PREVIEW] Sandbox ${sandboxId}:${port} still not answering after ${MAX_RETRIES + 1} attempts (status ${upstream.status})`,
        sandboxId,
        port,
      );
    }
    // Retries exhausted and the port still isn't answering. Show the friendly
    // "port unreachable" page to browsers instead of the upstream's bare 5xx;
    // programmatic clients still get the real status + JSON via passthrough.
    if (!nonReplayableWrite && isBrowserNavigation(incomingHeaders)) {
      void markSandboxUsed(sandboxId);
      ptl.log({ path: remainingPath, port, upstream_status: upstream.status });
      await upstream.body?.cancel().catch(() => {});
      return portUnreachableResponse({
        port,
        status: upstream.status,
        origin,
        incomingHeaders,
        reason: 'sandbox port unreachable',
        // The provider edge answered — it reached the box and found the
        // port shut. So the hop is whatever lives on that port: the runtime
        // (8000/4096/4097) or the user's own process.
        hop: portFailureHop(upstreamPort),
        upstreamStatus: upstream.status,
      });
    }
  }

  if (upstream.status === 400) {
    const bodyText = await upstream.text();
    // A definitive 400, never enqueued. Pass it through and let a same-key
    // retry deliver.
    await turn.abandon();
    if (promptDedupeKey) releasePromptDelivery(promptDedupeKey);
    const errHeaders = clientResponseHeaders(upstream.headers, origin);
    return new Response(bodyText, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: errHeaders,
    });
  }

  return null;
}

/**
 * An attempt threw (refused, reset, connect timeout). Returns `'stop'` to end
 * the loop now, or `'next'` after waking the box and backing off.
 */
async function recoverFromAttemptError(
  req: ForwardRequest,
  state: ForwardState,
  plan: RetryPlan,
  attempt: number,
  err: unknown,
): Promise<'stop' | 'next'> {
  const { sandboxId, port, method, remainingPath } = req;
  // The completion line must distinguish a provider refusal, a dial timeout,
  // and a skipped dial without retaining arbitrary provider/error content.
  const failure = err instanceof PlatinumHttpError ? `provider_http_${err.status}`
    : err instanceof DOMException && err.message === PROXY_CONNECT_TIMEOUT_MESSAGE ? 'connect_timeout'
    : isConnectionRefusedError(err) ? 'connection_refused'
    : err instanceof Error && err.name === 'TimeoutError' ? 'timeout'
    : 'other';
  setContextField('proxy_last_failure', failure);
  console.warn(
    `[PREVIEW] Attempt ${attempt + 1}/${MAX_RETRIES + 1} failed for ${sandboxId}:${port}: ${(err as Error).message || err}`,
  );

  // A connect-timer abort on a long-turn completion request means the
  // upstream was still actively computing when its (near-full-budget)
  // attempt ran out of room — not that it's stalled or dead. Waking an
  // already-healthy sandbox is a no-op-but-wasted provider call, and
  // retrying would resubmit the user's message a second time (this
  // endpoint isn't idempotent). Stop here and report it honestly instead.
  if (
    err instanceof DOMException &&
    err.name === 'TimeoutError' &&
    isLongTurnCompletionRequest({ method, path: remainingPath })
  ) {
    state.sawLongTurnTimeout = true;
    return 'stop';
  }

  // A prompt-delivery or upload POST must NOT be blindly retried on an
  // ambiguous failure: a timeout / abort / connection reset can mean the
  // sandbox already received and accepted the body, so re-POSTing would
  // enqueue the message twice or write the file twice. Only retry when the
  // error PROVES nothing reached the box (the upstream refused the
  // connection). Any other error stops here and returns the friendly
  // unreachable response below.
  if (
    state.promptDeliveryMayHaveReachedUpstream &&
    plan.nonReplayableWrite &&
    !isConnectionRefusedError(err)
  ) {
    // Ambiguous: the box may already hold the message. Keep the dedupe
    // claim so a client retry can't double-enqueue.
    state.promptDeliveryMaybeAccepted = true;
    return 'stop';
  }
  // Refused, or never dialled: the box does not hold the body.
  state.promptDeliveryMayHaveReachedUpstream = false;

  // The proxy's own connect timer fired: the dial never reached the box.
  // A stale cached ingress times out exactly once and the retry below
  // re-resolves and recovers, so the FIRST timeout must not mark — the
  // dial-dead mark needs a second consecutive timeout (dial-dead.ts).
  if (err instanceof DOMException && err.message === PROXY_CONNECT_TIMEOUT_MESSAGE) {
    recordDialTimeout(plan.sseStallKey);
  }

  // A Platinum not-running verdict (the typed 409 `sandbox_not_running` the
  // expose throws) is its routine answer for a STOPPED box, not a dead one;
  // the box keeps its workspace volume and wakes again. Never flip the row to
  // 'error' from a proxy request: liveness belongs to the reaper and the
  // session-open path.

  // One wake per request — EXCEPT a not-running verdict, which is the one
  // error that changes the box's world: the provider itself just refused
  // the box. It justifies a (re)start even after an earlier wake's status
  // read came back stale — the provider can answer its GET `running` for a
  // box its own expose/exec refuse (observed in prod for over an hour).
  if (!state.wakeTriggered || isPlatinumNotRunningVerdict(err)) {
    await wakeSandbox(sandboxId, err);
    state.wakeTriggered = true;
  }
  if (attempt < MAX_RETRIES) {
    invalidatePreviewLink(sandboxId, port);
    await new Promise((r) => setTimeout(r, RETRY_DELAYS_MS[attempt]));
  }
  return 'next';
}

/** Every attempt failed or the budget ran out: settle the claim and the turn, then answer. */
async function giveUpForward(req: ForwardRequest, state: ForwardState): Promise<Response> {
  const { sandboxId, port, remainingPath, origin, incomingHeaders, promptDedupeKey, ptl, turn } = req;
  if (state.sawLongTurnTimeout) {
    await turn.accept();
    return longTurnTimeoutResponse(origin);
  }

  // All retries exhausted. The proxy never errors the row: a transient
  // unreachable / RX stall would flip a health-green box to 'error' (the
  // chat-failed + session-list-lag bug, 2026-06-14), and a provider not-running
  // verdict is a stopped box, not a dead one. Fail just this request; the
  // health-check loop and reaper own liveness and the open path resumes it.
  // The sandbox was never reachable. For a prompt delivery this path is only
  // taken after every attempt PROVED nothing was delivered (connection refused,
  // or out of budget before a second try) — an ambiguous 5xx/timeout/reset would
  // have returned above with the claim intact. So release the dedupe claim to let
  // the client's retry actually deliver, instead of losing the message to a
  // bogus 200 "duplicate".
  if (promptDedupeKey && !state.promptDeliveryMaybeAccepted) {
    releasePromptDelivery(promptDedupeKey);
  }
  if (state.promptDeliveryMaybeAccepted) await turn.accept();
  else await turn.abandon();
  // A give-up says the box was unreachable, not where the wall time went. The
  // stage deltas are the attribution; a prompt delivery already logs this
  // summary (KRTX-471).
  ptl.log({ path: remainingPath, port, hop: state.lastAttemptHop });
  return portUnreachableResponse({
    port,
    status: 502,
    origin,
    incomingHeaders,
    reason: 'sandbox upstream unreachable',
    // No upstream STATUS exists here — every attempt threw (refused, reset,
    // connect timeout), so there is nothing to report but which hop we got to.
    hop: state.lastAttemptHop,
  });
}
