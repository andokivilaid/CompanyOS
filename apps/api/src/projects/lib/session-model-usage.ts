import { llmValueFields } from '../../shared/llm-value';
/**
 * Which model answered a session's requests, and what Kortix billed for them.
 * The runtime transcript does not know: a harness records the model it asked
 * for, and prices a turn from that. When the gateway answers from a fallback
 * model, only its request ledger (`gateway_request_logs`) holds the model that
 * answered and the cost that was debited.
 */
import { gatewayRequestLogs, sessionTurns } from '@kortix/db';
import { and, desc, eq, sql } from 'drizzle-orm';
import { db } from '../../shared/db';
import { kortixBilledSpendSql, providerBilledSpendSql, totalSpendSql } from '../../shared/llm-spend';
import { servedModelSql } from '../../shared/served-model';

export interface ServedModel {
  /** Route id recorded for the request — the model that answered it, or on an
   *  unanswered request the model it was being served by. */
  served_model: string;
  /** The model the request was rerouted to after a failed attempt, whether or
   *  not the fallback answered. */
  fallback_from: string | null;
  at: string;
  /** How the request ended: `answered` (a model answered it), `client_aborted`
   *  (the caller canceled it) or `error` (it failed outright). A cancel is not
   *  a model failure — the UI must not present one as such (KRTX-2572). */
  outcome: 'answered' | 'client_aborted' | 'error';
}

export interface TurnModelUsage {
  /** Route ids of the models that answered in this turn, most requests first. */
  served_models: string[];
  fallback_from: string | null;
  /** Successful fallback requests in chronological order. No raw provider errors. */
  fallbacks?: { requested_model: string; served_model: string; error_code: string }[];
  /** What Kortix debited for this turn's model calls, in USD. */
  billed_cost: number;
}

export interface SessionModelUsage {
  /** The newest request and how it ended. Null before the first request. */
  latest: ServedModel | null;
  billed_cost: number;
  /** Keyed by the runtime message id of the prompt that started the turn. */
  turns: Record<string, TurnModelUsage>;
}

const logs = gatewayRequestLogs;

// The served model ("which model answered") is shared/served-model.ts — one
// definition, used here and by the cross-session usage query.
const fallbackFromSql = sql<string | null>`case
  when ${logs.metadata} ? 'servedModel' then ${logs.metadata}->>'fallbackFrom'
  when ${logs.provider} = 'kortix'
    and ${logs.resolvedModel} <> ${logs.requestedModel}
    and jsonb_array_length(coalesce(${logs.metadata}->'attemptFailures', '[]'::jsonb)) > 0
    then ${logs.requestedModel}
end`;

// Provider codes are untrusted too: only known public categories may leave the ledger.
function publicFailureCode(failures: unknown, requested: string): string {
  const failure = Array.isArray(failures)
    ? failures.find((value) => value && typeof value === 'object' && value.routeModel === requested)
    : undefined;
  const code: unknown = failure?.code;
  if (code === 429) return 'rate_limit_exceeded';
  if (code === 401 || code === 403) return 'authentication_error';
  switch (code) {
    case 'provider_pool_rate_limited':
    case 'provider_reauth_required':
    case 'provider_not_connected':
    case 'model_busy':
    case 'model_unavailable':
    case 'rate_limit_exceeded':
    case 'context_length_exceeded':
    case 'upstream_timeout':
    case 'upstream_inactivity_timeout':
    case 'upstream_incomplete_stream':
    case 'upstream_stream_error':
      return code;
    default:
      return 'upstream_error';
  }
}

export async function sessionModelUsage(session: {
  sessionId: string;
  projectId: string;
}): Promise<SessionModelUsage> {
  const ofSession = and(eq(logs.projectId, session.projectId), eq(logs.sessionId, session.sessionId));
  // Attribute by half-open turn intervals once, rather than looking up a turn
  // for every request in a ledger that can contain hundreds of thousands of rows.
  const turnIntervals = sql`turns as not materialized (
    select ${sessionTurns.messageId} as message_id, ${sessionTurns.startedAt} as started_at,
           lead(${sessionTurns.startedAt}) over (order by ${sessionTurns.startedAt}) as next_start
    from ${sessionTurns}
    where ${sessionTurns.sessionId} = ${session.sessionId} and ${sessionTurns.messageId} is not null
  )`;
  const inTurn = sql`${logs.createdAt} >= turn.started_at
    and ${logs.createdAt} < coalesce(turn.next_start, 'infinity'::timestamptz)`;
  const [[latest], [total], perTurn, fallbackRequests] = await Promise.all([
    // Include canceled requests so latest cannot stay pinned to an older answer.
    db
      .select({ served: servedModelSql, fallbackFrom: fallbackFromSql, at: logs.createdAt, ok: logs.ok, errorCode: logs.errorCode })
      .from(logs)
      .where(ofSession)
      .orderBy(desc(logs.createdAt))
      .limit(1),
    db.select({ cost: kortixBilledSpendSql }).from(logs).where(ofSession),
    // A request belongs to the last turn that started before it was logged. A
    // trace is written when its request ends, which can be after the turn's own
    // end was recorded, so the turn's end time is not a bound.
    db.execute<{ message_id: string; served: string; fallback_from: string | null; answered: number; cost: number }>(sql`
      with ${turnIntervals}
      select turn.message_id, usage.served, min(usage.fallback_from) as fallback_from,
             sum(usage.answered)::int as answered, sum(usage.cost)::float8 as cost
      from turns turn
      cross join lateral (
        select ${servedModelSql} as served,
               min(${fallbackFromSql}) as fallback_from,
               count(*) filter (where ${logs.ok})::int as answered,
               ${kortixBilledSpendSql} as cost
        from ${logs}
        where ${ofSession} and ${inTurn}
        group by served
      ) usage
      group by turn.message_id, usage.served
      order by answered desc
    `),
    // Keep route pairs on the same successful request, not on independent
    // aggregates. Use the same turn attribution as spend, including late logs.
    db.execute<{ message_id: string; requested: string; served: string; failures: unknown }>(sql`
      with ${turnIntervals}
      select turn.message_id, usage.requested, usage.served, usage.failures
      from turns turn
      cross join lateral (
        select ${fallbackFromSql} as requested, ${servedModelSql} as served,
               ${logs.metadata}->'attemptFailures' as failures,
               ${logs.createdAt} as at, ${logs.requestId} as request_id
        from ${logs}
        where ${ofSession} and ${inTurn} and ${logs.ok}
          and ${fallbackFromSql} is not null
        offset 0
      ) usage
      order by usage.at, usage.request_id
    `),
  ]);

  const turns: Record<string, TurnModelUsage> = {};
  for (const row of perTurn) {
    const turn = (turns[row.message_id] ??= { served_models: [], fallback_from: null, billed_cost: 0 });
    // A served model with no answered request is a failed attempt, not an answer.
    if (row.answered > 0) turn.served_models.push(row.served);
    turn.fallback_from ??= row.fallback_from;
    turn.billed_cost = Number((turn.billed_cost + Number(row.cost)).toFixed(10));
  }
  for (const row of fallbackRequests) {
    const turn = turns[row.message_id];
    if (!turn) continue;
    (turn.fallbacks ??= []).push({
      requested_model: row.requested,
      served_model: row.served,
      error_code: publicFailureCode(row.failures, row.requested),
    });
  }
  return {
    latest: latest
      ? {
          served_model: latest.served,
          fallback_from: latest.fallbackFrom ?? null,
          at: latest.at.toISOString(),
          outcome: latest.ok ? 'answered' : latest.errorCode === 'client_aborted' ? 'client_aborted' : 'error',
        }
      : null,
    billed_cost: Number(total?.cost ?? 0),
    turns,
  };
}

/**
 * A project's model spend in the last `days`, grouped by the model that
 * answered. Grouped by the requested model, a fallback's Kortix charges read as
 * spend on the ChatGPT plan or own key that did not answer.
 */
export async function projectSpendByModel(projectId: string, days: number) {
  const rows = await db
    .select({
      ...llmValueFields,
      model: servedModelSql,
      provider: logs.provider,
      requests: sql<number>`count(*)::int`,
      errors: sql<number>`count(*) filter (where not ${logs.ok})::int`,
      cost: totalSpendSql,
      kortixCost: kortixBilledSpendSql,
      providerCost: providerBilledSpendSql,
      tokens: sql<string>`coalesce(sum(${logs.inputTokens} + ${logs.outputTokens}), 0)`,
    })
    .from(logs)
    .where(and(eq(logs.projectId, projectId), sql`${logs.createdAt} >= now() - make_interval(days => ${days})`))
    .groupBy(servedModelSql, logs.provider)
    .orderBy(desc(sql`count(*)`))
    .limit(12);
  return rows.map((row) => ({
    estimated_usage_value: row.estimated_usage_value,
    priced_requests: row.priced_requests,
    unpriced_requests: row.unpriced_requests,
    model: row.model,
    provider: row.provider,
    requests: row.requests,
    errors: row.errors,
    cost: row.cost,
    kortix_cost: row.kortixCost,
    provider_cost: row.providerCost,
    tokens: Number(row.tokens),
  }));
}
