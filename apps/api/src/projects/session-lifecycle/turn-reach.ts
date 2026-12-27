/**
 * The reach decision of a delivered turn (drives/session-reach.ts): before
 * the box receives a turn, it marks the session when the turn reaches it for
 * someone other than its creator, and drops the creator's personal folders on
 * a marked session. One decision for both ways a delivery reaches a box: a
 * prompt that starts a turn (`continueSession`) and a steer into the running
 * turn (`deliverSteer`). A folder of the creator that does not leave the box
 * throws `PersonalFoldersStayed`: the delivery is retried.
 */
import { config } from '../../config';
import {
  channelPrompterForOnBehalfOf,
  dropCreatorFoldersOfMarkedSession,
  markSessionReachedByTurn,
} from '../lib/on-behalf-of';

/**
 * Delivery sources whose text a person wrote, delivered with no bind
 * (`bindTurnIdentity` unset) and no author session: the person is the
 * delivery's `userId`. Each one reaches the reach mark with that person as the
 * author (`markSessionReachedByTurn`).
 * - `ui`, `mobile`, `cli`: an answer to a question or an ask, a message
 *   reaction, a colleague-access answer, request-changes feedback on a change
 *   request.
 * - `system:approval-resume`: the decider's note on a held connector call.
 * - `system:secret-submitted`: the names a person saved through a setup link.
 * - `bot`: a Bot's handoff brief, for the Bot's owner.
 * - `system:goal`: a goal prompt. An answer carries the answering person;
 *   every other goal prompt (start, resume, restart, a verifier's first
 *   prompt, a handover, a merged change request) carries the goal's creator,
 *   whose sessions they are, so it marks nothing and drops only on a marked
 *   session. Only the creator answers now (goals/rules.ts `isGoalCreator`);
 *   an answer of another person recorded before that rule, which the goal
 *   reconciler re-queues, still marks the session.
 */
const PERSON_TEXT_SOURCES: ReadonlySet<string> = new Set(['ui', 'mobile', 'cli', 'bot', 'system:approval-resume', 'system:secret-submitted', 'system:goal']);

/**
 * The person a delivery's turn runs for: the person who sent it
 * (`bindTurnIdentity`, set by the prompt route for a person's prompt, and by a
 * trigger fire of a reminder a person set), null for a sender that is no
 * person (a trigger fire, an email, Telegram, Discord or phone, an unlinked
 * Slack or Teams sender), undefined when the turn keeps the session's identity
 * (a notice, the session agent's own reminder, text of another session).
 */
export function deliveryPrompter(delivery: { source: string; userId: string | null; bindTurnIdentity?: boolean }): string | null | undefined {
  if (delivery.bindTurnIdentity) return delivery.userId ?? undefined;
  return channelPrompterForOnBehalfOf({
    source: delivery.source,
    userId: delivery.userId,
    slackRequiresUserIdentity: config.SLACK_REQUIRE_USER_IDENTITY !== false,
    teamsRequiresUserIdentity: config.TEAMS_REQUIRE_USER_IDENTITY !== false,
  });
}

/**
 * Runs the reach decision before the box receives the turn. The turn marks
 * the session (`markSessionReachedByTurn`) when its sender is no person
 * (`prompter` null), when another session wrote its text (`fromSessions`: a
 * peer message, a subagent's report, a notice batch, an agent's prompt), or
 * when a person wrote it with no bind (`PERSON_TEXT_SOURCES`), for that
 * person: the mark lands when that person is not the creator, or a writing
 * session is reached by another person. A person's prompt (`prompter` a
 * string) marks in `bindSessionTurnIdentity` when it starts a turn; a steer
 * runs no bind, so its person marks here. Every other turn (a platform notice
 * with fixed text, the session agent's own reminder) marks nothing, and on a
 * marked session drops the creator's folders first
 * (`dropCreatorFoldersOfMarkedSession`).
 */
export async function reachBeforeTurn(input: {
  sessionId: string;
  source: string;
  userId: string | null;
  prompter: string | null | undefined;
  fromSessions: string[];
  steer: boolean;
}): Promise<void> {
  const { sessionId, prompter, fromSessions } = input;
  const author =
    prompter === null
      ? null
      : fromSessions.length > 0 || (prompter === undefined && PERSON_TEXT_SOURCES.has(input.source))
        ? input.userId
        : input.steer && typeof prompter === 'string'
          ? prompter
          : undefined;
  if (author !== undefined) {
    await markSessionReachedByTurn({ sessionId, author, viaSessionIds: fromSessions });
  } else if (typeof prompter !== 'string') {
    await dropCreatorFoldersOfMarkedSession(sessionId);
  }
}
