/** Session runtime: start (the unified open), restart, stop, and the current turn. */
import { assertRepositoryConnected } from '../lib/git';
import { checkBillingAdmission } from '../../billing/services/billing-gate';
import { loadLifecycleSession, readOnlySessionResponse, resolveSessionBinding } from './lib/route-bindings';
import { auth, errors, json } from '../../openapi';
import { createRoute, z } from '@hono/zod-openapi';
import {
  assertProjectCapability,
  loadProjectForUser,
  agentSessionReadRefusal,
  loadVisibleSession,
  sessionIsTombstoned,
} from '../lib/access';
import { resolveAndAuthorizeAgent } from '../lib/agent-access';
import { isProjectSessionPrincipal } from '../../iam/agent-scope';
import { PROJECT_ACTIONS } from '../../iam';
import { callerKortixSessionId } from '../../middleware/caller-session';
import { SessionStartResultSchema, SessionTurnStatusSchema, projectsApp } from '../lib/app';
import {
  sessionUsesCurrentRepository,
} from '../lib/repository-generation';
import { isUuid } from '../../shared/validate';
import { resizeSession, restartSession, startSession, stopSession } from '../session-lifecycle';
import { START_AWAIT_MAX_MS } from '../session-lifecycle/await-stage';
import { recoverLostSession } from '../session-lifecycle/recover-lost-session';
import { stoppedSubagentNotice } from '../subagent-notice';
import { trackDetached } from '../../shared/drain';
import { readSessionTurnState } from '../lib/session-turn-read';
import { canStopTurns } from '../session-lifecycle/turn-stop-authority';
import { ProvisionTimeline } from '../../platform/services/provision-timeline';
import { capturePersonEvent } from './product-events';
import { workspaceIdParam } from '../../shared/route-params';
import { guardSession } from '../lib/http-session-access';

/** `POST .../resize`: the size the session's computer has or gets, GB for memory and disk. */
const SessionResizeResultSchema = z
  .object({
    size: z.object({ cpu: z.number(), memoryGb: z.number(), diskGb: z.number() }),
    restarting: z.boolean().optional(),
    restarted: z.boolean().optional(),
  })
  .openapi('SessionResizeResult');

export function registerSessionRuntimeRoutes(): void {
  // POST /v1/projects/:projectId/sessions/:sessionId/start
  // THE unified session-open endpoint. One idempotent call that provisions a
  // missing sandbox, resumes a hibernated/idle one, and resolves the runtime session pin
  // once reachable — returning a single readiness payload { stage, sandbox,
  // runtime_session_id, retriable } the client polls until stage='ready'.

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/sessions/{sessionId}/start',
      operationId: 'sessions.start',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_SESSION_START,
      'x-kortix-exposure': 'agent',
      tags: ['sessions'],
      summary: 'Start a session sandbox and its runtime',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string(), sessionId: z.string() }),
        query: z.object({
          wait_ms: z.string().optional(),
          repository_mode: z.enum(['previous']).optional(),
          keep_stopped: z.enum(['1']).optional(),
          intent_age_ms: z.string().optional(),
        }),
      },
      responses: {
        200: json(SessionStartResultSchema, 'Session readiness payload'),
        ...errors(400, 402, 403, 404, 409),
      },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const sessionId = c.req.param('sessionId');
      if (!isUuid(sessionId)) return c.json({ error: 'Invalid session id' }, 400);

      // Floor 'session' (= project.session.start) so the human gate matches
      // restart/stop and a custom role that withholds session.start is denied here
      // (was 'read', which let any project-reader start sessions).
      // Every millisecond here is in front of the provider call, so a resume can
      // never be faster than this prologue. Instrumented for the same reason
      // provisioning is: without per-step marks, "start is slow" is unactionable.
      const stl = new ProvisionTimeline(sessionId, 'session-start');
      // Before the prologue: a user Stop that settles while auth and the gates
      // below run must still win over this request.
      const receivedAt = new Date();
      const loaded = await loadProjectForUser(c, projectId, 'session');
      stl.mark('project-loaded');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      // A session token wakes what it may message, as a message to a stopped session does (`peerRead`).
      const visible = await loadVisibleSession(loaded, sessionId, c.get('sessionId') ?? null, callerKortixSessionId(c), { peerRead: true });
      stl.mark('session-loaded');
      if (!visible) {
        const readOnly = await readOnlySessionResponse(c, loaded, sessionId, 'start');
        if (readOnly) return readOnly;
        const refusal = await agentSessionReadRefusal(loaded, sessionId, callerKortixSessionId(c));
        return refusal ? c.json(refusal, 403) : c.json({ error: 'Not found' }, 404);
      }
      // A deleted session must not answer `stage: "stopped"` — that reads as
      // restartable and the UI offers a Restart that can never work. 404, the
      // same answer the read-by-id gives (see sessionIsTombstoned).
      if (sessionIsTombstoned(visible.row)) return c.json({ error: 'Not found' }, 404);
      // Account-scoped keys have no member identity to sign for the daemon.
      // Reject before provisioning rather than returning a misleading ready/start response.
      if (c.get('authType') === 'apiKey' && c.get('apiKeyType') === 'user') {
        return c.json({ error: 'A user or service-account credential is required to start a session' }, 403);
      }
      const projectMetadata = loaded.row.metadata as Record<string, unknown>;
      const sessionMetadata = visible.row.metadata as Record<string, unknown>;
      const repositoryMode = c.req.query('repository_mode');
      const usesCurrentRepository = sessionUsesCurrentRepository(projectMetadata, sessionMetadata);
      // The agent this session will actually run has to still be one the caller
      // may run — grants change after a session is created, and `/start` is what
      // resumes a hibernated box days later. The session's stored `agent_name`
      // may also be the `default` sentinel, which resolves here to the manifest
      // default rather than being waved through unchecked. A Bot's chat resumes
      // for whoever may use the Bot, as its prompt does (the session id).
      await resolveAndAuthorizeAgent(c, loaded, projectId, null, visible.row.agentName, undefined, visible.row.spaceId, visible.row.sessionId);
      stl.mark('agent-authorized');
      // Booting a box needs the repository; a running box keeps working (its
      // keep-alive polls must not fail because GitHub went away under it).
      if (visible.row.status !== 'running') await assertRepositoryConnected(loaded.row);

      // Same gate as wake/create: resuming or provisioning spends compute.
      const billing = await checkBillingAdmission(loaded.row.accountId);
      stl.mark('billing-checked');
      if (!billing.ok) {
        capturePersonEvent(c, loaded, projectId, 'billing_gate_hit', {
          reason: billing.reason,
          where: 'session_start',
          session_id: sessionId,
        });
        return c.json(
          {
            error: billing.message,
            message: billing.message,
            code: billing.reason,
            balance: billing.balance,
            // Same discrimination the create/start 402 carries — a resume block on
            // a paying-but-drained Team account must not read as "no plan".
            has_subscription: billing.hasSubscription,
            billing_state: billing.billingState,
            account_id: loaded.row.accountId,
          },
          402,
        );
      }

      // Optional server-side long-poll: the web client passes ?wait_ms so the
      // server holds the request until readiness flips (or a bounded deadline),
      // killing the ~800ms client poll-tick latency. Clamped; omitted = one-shot.
      const waitMsRaw = Number(c.req.query('wait_ms'));
      const waitMs = Number.isFinite(waitMsRaw) && waitMsRaw > 0 ? Math.min(waitMsRaw, START_AWAIT_MAX_MS) : 0;
      const result = await startSession({
        source: 'ui',
        loaded,
        visible,
        projectId,
        sessionId,
        waitMs,
        keepStopped: c.req.query('keep_stopped') === '1',
        wakeIntentAt: openIntentAt(receivedAt, c.req.query('intent_age_ms')),
        signal: c.req.raw.signal,
      });
      stl.mark(`open-session:${result.start.stage}`);
      stl.log({
        waitMs,
        repositoryMode: usesCurrentRepository ? 'current' : 'previous',
        compatibilityModeRequested: repositoryMode === 'previous',
      });
      return c.json(
        {
          ...result.start,
          runtime_transport: 'rest' as const,
        },
        200,
      );
    },
  );

  // POST /v1/projects/:projectId/sessions/:sessionId/restart
  // Reboot the existing sandbox in place via the provider SDK (stop+start) — the
  // box and its disk (repo clone, deps, the runtime) are kept, never removed. Only
  // when the session has no sandbox (deleted / never provisioned) do we provision
  // a fresh one to recover it from the preserved git branch.

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/sessions/{sessionId}/restart',
      operationId: 'sessions.restart',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_SESSION_START,
      'x-kortix-exposure': 'agent',
      tags: ['sessions'],
      summary: 'Restart a session sandbox',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string(), sessionId: z.string() }),
      },
      responses: {
        202: json(z.any(), 'OK'),
        ...errors(400, 403, 404, 409, 502, 503),
      },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const sessionId = c.req.param('sessionId');
      const binding = await resolveSessionBinding(c, projectId, sessionId, 'session');
      if (binding.kind === 'error') return binding.response as never;
      const { loaded } = binding;

      // Restart is reserved for the session owner or an account owner/admin.
      // Same tombstone rule as /start: a deleted session's restart used to 202
      // and silently do nothing the UI could see.
      const gate = await loadLifecycleSession(
        c,
        loaded,
        sessionId,
        'Only the session owner or an account owner/admin can restart this session',
        { rejectTombstoned: true, action: 'restart' },
      );
      if (gate.kind === 'error') return gate.response;
      const { visible } = gate;
      // Restart boots a box for the session's stored agent (a session on a
      // removed provider gets a fresh one), so the caller must still be one who
      // may run that agent: the same gate as `/start` (Strix CWE-863 on #13923).
      await resolveAndAuthorizeAgent(c, loaded, projectId, null, visible.row.agentName, undefined, visible.row.spaceId, visible.row.sessionId);
      const result = await restartSession({
        loaded,
        session: visible.row,
        projectId,
        sessionId,
      });
      if (result.status < 300) {
        capturePersonEvent(c, loaded, projectId, 'session_restarted', {
          session_id: sessionId,
          provider: visible.row.sandboxProvider ?? null,
        });
      }
      return c.json(result.body, result.status as any);
    },
  );

  // POST /v1/projects/:projectId/sessions/:sessionId/recover
  // A lost session (the provider removed its box) continues on a new computer:
  // the next /start boots a fresh box from the session branch, and the box
  // restores the saved conversation from the session log (KRTX-2419).

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/sessions/{sessionId}/recover',
      operationId: 'sessions.recover',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_SESSION_START,
      'x-kortix-exposure': 'agent',
      tags: ['sessions'],
      summary: 'Continue a lost session on a new computer',
      description:
        'For a session whose computer the provider lost. Retires the lost sandbox row once the provider confirms the box removed; ' +
        'the next `/start` boots a fresh box from the session branch, which restores the saved conversation. ' +
        '409 `session_not_lost`, `session_transcript_missing` (nothing changed) or `session_sandbox_removal_pending` (retry).',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string(), sessionId: z.string() }),
      },
      responses: {
        200: json(z.object({ ok: z.literal(true) }), 'The next /start boots a new computer'),
        ...errors(403, 404, 409, 503),
      },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const sessionId = c.req.param('sessionId');
      const binding = await resolveSessionBinding(c, projectId, sessionId, 'session');
      if (binding.kind === 'error') return binding.response as never;
      const { loaded } = binding;
      const gate = await loadLifecycleSession(
        c,
        loaded,
        sessionId,
        'Only the session owner or an account owner/admin can continue this session',
        { rejectTombstoned: true, action: 'recover' },
      );
      if (gate.kind === 'error') return gate.response;
      const result = await recoverLostSession({ projectId, sessionId, accountId: loaded.row.accountId });
      if ('ok' in result) return c.json({ ok: true as const }, 200);
      return c.json({ error: result.error, ...(result.code ? { code: result.code } : {}) }, result.status);
    },
  );

  // POST /v1/projects/:projectId/sessions/:sessionId/stop
  // Manual pause: stops the running sandbox in place (disk kept, same contract as
  // an idle auto-stop) without provisioning anything new. Resumable via /start.

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/sessions/{sessionId}/stop',
      operationId: 'sessions.stop',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_SESSION_STOP,
      'x-kortix-exposure': 'agent',
      tags: ['sessions'],
      summary: 'Stop a session (interrupt the running turn)',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string(), sessionId: z.string() }),
      },
      responses: {
        200: json(z.any(), 'OK'),
        ...errors(400, 403, 404, 409, 502),
      },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const sessionId = c.req.param('sessionId');
      const binding = await resolveSessionBinding(c, projectId, sessionId, 'session');
      if (binding.kind === 'error') return binding.response as never;
      const { loaded } = binding;
      // Human gate: stopping has its own leaf (project.session.stop), distinct from
      // start, so a custom role can allow one and withhold the other. Every
      // built-in role holds it, so member/manager are unaffected.
      await assertProjectCapability(
        c,
        loaded.userId,
        loaded.row.accountId,
        projectId,
        PROJECT_ACTIONS.PROJECT_SESSION_STOP,
      );

      // Stop is reserved for the session owner or an account owner/admin, same policy
      // as restart.
      const gate = await loadLifecycleSession(
        c,
        loaded,
        sessionId,
        'Only the session owner or an account owner/admin can stop this session',
        { rejectTombstoned: false, action: 'stop' },
      );
      if (gate.kind === 'error') return gate.response;

      // Read before the stop ends the turn: a background subagent's parent hears it.
      const parentNotice = await stoppedSubagentNotice(sessionId, callerKortixSessionId(c));
      const result = await stopSession({
        projectId,
        sessionId,
        accountId: loaded.row.accountId,
        userId: loaded.userId,
        // The person the stopped turn names; an agent credential names nobody.
        stoppedBy: isProjectSessionPrincipal(c) ? null : loaded.userId,
      });
      if (parentNotice && result.status === 200) trackDetached(parentNotice());
      return c.json(result.body, result.status as any);
    },
  );

  // POST /v1/projects/:projectId/sessions/:sessionId/resize
  // Give the session's computer another size. A box restarts at it (202, then
  // detached: stop, provider resize, start; /workspace kept). No box yet: the
  // size waits for the next one (200). The rules are in
  // session-lifecycle/resize.ts and platform/services/session-box-size.ts.

  projectsApp.openapi(
    createRoute({
      method: 'post',
      path: '/{workspaceId}/sessions/{sessionId}/resize',
      operationId: 'sessions.resize',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_SESSION_START,
      'x-kortix-exposure': 'agent',
      tags: ['sessions'],
      summary: "Resize a session's computer",
      description:
        'Sets CPU (vCPU), memory (GB) and disk (GB); at least one. A running computer restarts at the new size: ' +
        '`202 {size, restarting: true}`, files in /workspace kept, running processes stopped. A session with no computer ' +
        'saves the size for its next one: `200 {size, restarted: false}`. The disk only grows. A person may go up to ' +
        '16 vCPU / 32 GB / 100 GB. The session\'s own token resizes only its own session (403 `session_token_other_session`), ' +
        'up to 8 vCPU / 16 GB / 100 GB or the workspace default environment\'s size when larger (403 `session_size_over_cap`).',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string(), sessionId: z.string() }),
        body: {
          content: {
            'application/json': {
              schema: z.object({
                cpu: z.number().optional().describe('vCPU, a whole number of at least 1'),
                memory: z.number().optional().describe('Memory in GB, a whole number of at least 1'),
                disk: z.number().optional().describe('Disk in GB, a whole number; it only grows'),
              }),
            },
          },
        },
      },
      responses: {
        200: json(SessionResizeResultSchema, 'The size is saved; nothing restarted'),
        202: json(SessionResizeResultSchema, 'The computer restarts at the new size'),
        ...errors(400, 403, 404, 409),
      },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const sessionId = c.req.param('sessionId');
      const binding = await resolveSessionBinding(c, projectId, sessionId, 'session');
      if (binding.kind === 'error') return binding.response as never;
      const { loaded } = binding;
      const caller = isProjectSessionPrincipal(c)
        ? ({ kind: 'agent', sessionId: callerKortixSessionId(c) ?? '' } as const)
        : ({ kind: 'person' } as const);
      // The token rule first: a session token never learns another session's state from this route.
      if (caller.kind === 'agent' && caller.sessionId !== sessionId) {
        return c.json(
          {
            error: "A session's token resizes only its own session. A person can resize this one.",
            code: 'session_token_other_session',
          },
          403,
        );
      }
      // Write access: the owner or a workspace manager, or the session's own token.
      const guard = await guardSession(c, loaded, sessionId, 'lifecycle');
      if (!guard.ok) return c.json({ error: guard.error, ...(guard.code ? { code: guard.code } : {}) }, guard.status);
      const visible = guard.session;
      // The restart boots a box for the session's agent: the caller must still be one who may run it.
      await resolveAndAuthorizeAgent(c, loaded, projectId, null, visible.row.agentName, undefined, visible.row.spaceId, visible.row.sessionId);
      const body = c.req.valid('json');
      const result = await resizeSession({
        loaded,
        projectId,
        sessionId,
        caller,
        request: { cpu: body.cpu, memoryGb: body.memory, diskGb: body.disk },
      });
      return c.json(result.body as never, result.status);
    },
  );

  // GET /v1/projects/:projectId/sessions/:sessionId/turn
  // Server truth about which turns are running right now, and how the last one
  // ended. It reads BOTH stores, because neither can answer alone:
  //
  //  - `session_sandboxes.metadata.activeTurns` is the LIFECYCLE AUTHORITY. It is
  //    written in the same statement that grants the turn and erased in the same
  //    statement that ends it, so it — and only it — answers "is a turn running".
  //    It cannot answer anything about a turn that is over: "cleared" and "never
  //    ran" are the same read there, and it records no end reason.
  //  - `kortix.session_turns` retains the terminal row, which is why `last_ended`
  //    can exist at all. But every ledger write is a best-effort SECOND round trip
  //    whose failure `recordTurnLedger` swallows, so it is not proof of anything
  //    on its own: a running turn can have NO row (a boot prompt has none until
  //    the daemon confirms acceptance, ~19-25s into a session start, and any
  //    swallowed INSERT leaves none for the whole turn), and a finished turn can
  //    keep an OPEN row for ever (a swallowed settle on a box that keeps running
  //    is never reached by settleOrphanedSandboxTurns, which closes rows only once
  //    their sandbox has stopped).
  //
  // So: liveness from the authority, detail and history from the ledger. Reading
  // liveness from the ledger would serve both a false idle and a permanent
  // phantom-busy as truth — the exact failures this endpoint exists to end.

  projectsApp.openapi(
    createRoute({
      method: 'get',
      path: '/{workspaceId}/sessions/{sessionId}/turn',
      operationId: 'sessions.turn.get',
      'x-kortix-action': PROJECT_ACTIONS.PROJECT_SESSION_READ,
      'x-kortix-exposure': 'agent',
      tags: ['sessions'],
      summary: 'Get the current turn state of a session',
      ...auth,
      request: {
        params: z.object({ workspaceId: z.string(), sessionId: z.string() }),
      },
      responses: {
        200: json(SessionTurnStatusSchema, 'Current turn'),
        ...errors(400, 404),
      },
    }),
    async (c) => {
      const projectId = workspaceIdParam(c);
      const sessionId = c.req.param('sessionId');
      if (!isUuid(sessionId)) return c.json({ error: 'Invalid session id' }, 400);

      // A read, not a mutation: the 'read' tier plus the session-content leaf,
      // exactly like GET /sessions/:sessionId. No agent-scope assert and no
      // canManageLifecycle check — an agent may ask whether its own turn is live,
      // and a shared viewer may see that the session is busy.
      const loaded = await loadProjectForUser(c, projectId, 'read');
      if (!loaded) return c.json({ error: 'Not found' }, 404);
      await assertProjectCapability(
        c,
        loaded.userId,
        loaded.row.accountId,
        projectId,
        PROJECT_ACTIONS.PROJECT_SESSION_READ,
      );

      // `callerKortixSessionId`, never the raw `c.get('sessionId')`: under a
      // Supabase JWT that var holds the BROWSER LOGIN's id, and every KaaB
      // isolation guard reads a non-null caller session as "a sandbox acting for
      // one end-user, narrow it". Passing it raw 404s a signed-in human on any
      // sibling `origin='backend'` session — one the same user's GET /sessions
      // list returns, because project-sessions.ts goes through the helper.
      const visible = await loadVisibleSession(loaded, sessionId, callerKortixSessionId(c), callerKortixSessionId(c), { oversight: true });
      if (!visible) return c.json({ error: 'Not found' }, 404);

      // Server truth about the turns running right now. The read lives in
      // `lib/session-turn-read.ts` so the session-open bundle answers from the
      // SAME projection instead of a second copy — two projections of one
      // lifecycle authority is how a client ends up holding two disagreeing
      // answers to "is this session working?".
      //
      // `can_stop`: may THIS caller stop the running turn (its prompter, the
      // session owner or a project manager; true when nothing runs). Clients
      // show Stop from it instead of guessing (`turn-stop-authority.ts`).
      const state = await readSessionTurnState(sessionId);
      const canStop = await canStopTurns(state, {
        sessionId,
        callerUserId: isProjectSessionPrincipal(c) ? null : loaded.userId,
        canManageLifecycle: visible.canManageLifecycle,
      });
      return c.json({ ...state, can_stop: canStop });
    },
  );
}

/** A client's open can be older than its request: the tab may have opened the
 *  session long before this poll (`intent_age_ms`, the client's own elapsed time,
 *  so no clock is compared across machines). Bounded to a day. */
function openIntentAt(receivedAt: Date, intentAgeMs: string | undefined): Date {
  const age = Number(intentAgeMs);
  if (!Number.isFinite(age) || age <= 0) return receivedAt;
  return new Date(receivedAt.getTime() - Math.min(age, 24 * 60 * 60 * 1000));
}
