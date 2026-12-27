/** SESS-70: the sandbox's terminal frame joins only its first gateway trace. */
import { flow } from '../core/flow';
import { waitFor } from '../core/poll';
import { withTurnSession } from '../fixtures/turn-end';

flow('SESS-70', {
  domain: 'sessions',
  requires: ['database'],
  routes: ['POST /v1/accounts/tokens', 'POST /v1/workspaces/:projectId/turn-stream'],
}, async (ctx) => {
  const team = await ctx.fixtures.team();
  const project = await team.project();
  await withTurnSession(ctx, { projectId: project.id, accountId: team.id, creator: ctx.P.OWNER }, async (turn, db) => {
    try {
      for (const scenario of ['direct', 'retry', 'legacy', 'unmatched']) {
        const attempts = scenario === 'direct' ? 1 : scenario === 'legacy' ? 0 : 2;
        await ctx.step(`a sandbox terminal frame preserves the ${scenario} trace witness and timing`, async () => {
          const messageId = `msg_timing_${scenario}`;
          const assistantId = `msg_${scenario}`;
          await turn.startTurn(messageId);
          await db.query(
            `INSERT INTO kortix.session_timings (kind, key, project_id, session_id, message_id, started_at, facts)
             VALUES ('prompt', $1, $2, $3, $4, now() - interval '1 minute', '{"client":"cli"}'::jsonb)`,
            [`${turn.sessionId}:${messageId}`, project.id, turn.sessionId, messageId],
          );
          await db.query(
            `INSERT INTO kortix.gateway_request_logs
               (request_id, account_id, project_id, session_id, requested_model, resolved_model, provider, status, ok, attempts, metadata, created_at)
             SELECT gen_random_uuid(), $1::uuid, $2::uuid, $3, 'synthetic', 'same-model', 'synthetic', 200, true, n,
                    jsonb_build_object('turnId', $4::text, 'messageId', m, 'timing', '{"prep_ms":12,"upstream_response_ms":345}'::jsonb),
                    now() + delta * interval '1 millisecond'
             FROM (VALUES (9, 'wrong_message', -1), ($6::int, $5::text, 0), (7, $5::text, 1)) AS traces(n, m, delta)`,
            [team.id, project.id, turn.sessionId, messageId, assistantId, attempts],
          );
          const body = {
            session_id: turn.sessionId, kind: 'end', status: 'idle', runtime_session_id: 'ses_root', turn_message_id: messageId,
            timing: { queue_ms: 3, prep_ms: 50, model_wait_ms: 400, first_output_ms: 100, first_message_id: scenario === 'unmatched' ? 'msg_notrace' : assistantId },
          };
          const response = await turn.sandbox.post('/v1/workspaces/:projectId/turn-stream', body, { params: { projectId: project.id } });
          response.status(200).body().has('$.turn_completion.outcome', 'closed').has('$.queue_promoted', false);
          const timing = await waitFor(async () => (await db.query<{
            steps: Record<string, number>; facts: Record<string, unknown>; emitted_at: string | null;
          }>('SELECT steps, facts, emitted_at FROM kortix.session_timings WHERE key = $1', [`${turn.sessionId}:${messageId}`])).rows[0], {
            until: (row) => scenario === 'unmatched' ? row?.facts.first_message_id === 'msg_notrace' : row?.emitted_at != null, timeoutMs: 5_000, intervalMs: 25, description: 'the completed prompt timing',
          });
          if (!timing) throw new Error('the timing row is missing');
          if (scenario === 'unmatched' ? 'model_first_byte_ms' in timing.steps : timing.steps.gateway_prep_ms !== 12 || timing.steps.model_first_byte_ms !== 345 || timing.steps.box_model_wait_ms !== 400) {
            throw new Error(`the timing changed: ${JSON.stringify(timing.steps)}`);
          }
          if (attempts > 0 && scenario !== 'unmatched' ? timing.facts.gateway_attempt_count !== attempts : 'gateway_attempt_count' in timing.facts) {
            throw new Error(`wrong attempt witness: ${JSON.stringify(timing.facts)}`);
          }
          // Replaying the terminal frame must not select a later call or complete again.
          (await turn.sandbox.post('/v1/workspaces/:projectId/turn-stream', body, { params: { projectId: project.id } }))
            .status(200).body().has('$.turn_completion.outcome', 'already_closed');
        });
      }
    } finally {
      await db.query('DELETE FROM kortix.session_timings WHERE session_id = $1', [turn.sessionId]);
      await db.query('DELETE FROM kortix.gateway_request_logs WHERE session_id = $1', [turn.sessionId]);
    }
  });
});
