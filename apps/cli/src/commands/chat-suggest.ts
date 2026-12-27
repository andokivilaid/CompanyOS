/**
 * `kortix board suggest` — an agent suggests a task to the person of its chat
 * (workspace flag `kortix_v2_ux`).
 *
 * The suggestion shows in the person's tasks. Nothing runs until the person
 * starts it; they can also dismiss it. The caller is the chat session, or a
 * task session of that chat, with its own token:
 *
 * - `POST /workspaces/:id/sessions/:sid/chat-suggestions` → `{ task, created }`
 *   (`201` new, `200` when the chat already holds this task).
 */
import { randomUUID } from 'node:crypto';
import {
  type CtxOpts,
  emitJson,
  fail,
  missing,
  ownSessionContext,
  resolveProjectContext,
  surfaceApiError,
  takeFlagBool,
  takeFlagValue,
} from '../command-helpers.ts';
import { enabledFeatureFlags, featureOffMessage, featureShown } from '../feature-flags.ts';
import { status } from '../style.ts';
import { terminalText } from '../terminal-text.ts';
import { ownSessionId } from './chat.ts';

const FLAG = 'kortix_v2_ux';
/** `BOT_TASK_LIMITS` in packages/api-contract/src/bots.ts. */
const TITLE_MAX = 200;
const DETAIL_MAX = 8000;
/** Words an agent types by analogy with `remind ls` and `remind cancel`: never a task title. */
const NOT_A_TITLE = new Set(['ls', 'list', 'rm', 'cancel', 'delete', 'help']);

/** The answer of the suggest route (the fields this command reads). */
export interface SuggestAnswer {
  task: { task_id: string; title: string };
  /** False when the chat already held this task: the same id, or an open task with the same title. */
  created: boolean;
}

/** What the agent reads after a suggest. Pure. */
export function renderSuggested(answer: SuggestAnswer): string {
  const title = terminalText(answer.task.title).split('\n')[0];
  if (!answer.created) return `${status.ok(`Already listed: ${title}. Nothing was added.`)}\n`;
  return `${status.ok(`Suggested: ${title}. The person starts it. Do not start the work yourself.`)}\n`;
}

export async function runBoardSuggest(argv: string[]): Promise<number> {
  const rest = [...argv];
  // After `--` every word is the title, a leading dash too.
  const separator = rest.indexOf('--');
  const tail = separator < 0 ? [] : rest.splice(separator).slice(1);
  let flags: { detail?: string; project?: string; host?: string };
  let json = false;
  try {
    flags = {
      detail: takeFlagValue(rest, ['--detail']),
      project: takeFlagValue(rest, ['--project', '--workspace']),
      host: takeFlagValue(rest, ['--host']),
    };
    json = takeFlagBool(rest, ['--json']);
  } catch (err) {
    return fail((err as Error).message);
  }
  const unknown = rest.find((arg) => /^-[^\s]+$/.test(arg));
  if (unknown) return fail(`Unknown option ${unknown}. Run \`kortix board --help\`. A title that starts with a dash goes after --.`);
  rest.push(...tail);

  // Every input is checked before any request.
  const example = 'kortix board suggest "<verb-first title>" --detail "<one line>"';
  if (rest.length === 0) return missing(`the title: ${example}`);
  if (rest.length > 1) return fail(`Pass the title as one quoted argument: ${example}.`);
  const title = rest[0]!.trim();
  if (!title) return missing(`the title: ${example}`);
  if (NOT_A_TITLE.has(title.toLowerCase())) {
    return fail(`kortix board suggest has no "${title}": it takes one task title. ${example}. It never adds a task this chat already holds, so there is nothing to list first.`);
  }
  if (title.length > TITLE_MAX) return fail(`The title has ${title.length} characters; at most ${TITLE_MAX}. Put the rest in --detail.`);
  const detail = flags.detail?.trim() ?? '';
  if (detail.length > DETAIL_MAX) return fail(`The detail has ${detail.length} characters; at most ${DETAIL_MAX}.`);

  const own = await ownSessionId(flags.host);
  if (!own) return fail('Only an agent suggests a task, from its chat session or a task session (KORTIX_SESSION_ID).');
  const ctxOpts: CtxOpts = own.projectId
    ? { projectArg: flags.project ?? own.projectId, hostArg: flags.host, envPin: !flags.project && !flags.host }
    : ownSessionContext(own.sessionId, { projectArg: flags.project, hostArg: flags.host });
  const flagArgs = [...(ctxOpts.projectArg ? ['--workspace', ctxOpts.projectArg] : []), ...(flags.host ? ['--host', flags.host] : [])];
  const enabled = await enabledFeatureFlags(flagArgs);
  if (enabled !== null && !featureShown(FLAG, enabled)) {
    process.stderr.write(`${status.err(featureOffMessage('`kortix board suggest`', FLAG, enabled))}\n`);
    return 1;
  }

  const ctx = await resolveProjectContext(ctxOpts);
  if (!ctx) return 1;
  const { client, projectId } = ctx;
  try {
    // A new id for each call: the API returns the task the chat already holds when the title is the same.
    const answer = await client.post<SuggestAnswer>(
      `/workspaces/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(own.sessionId)}/chat-suggestions`,
      { suggestion_id: randomUUID(), title, ...(detail ? { brief: detail } : {}) },
    );
    if (json) emitJson(answer);
    else process.stdout.write(renderSuggested(answer));
    return 0;
  } catch (err) {
    return surfaceApiError(err);
  }
}
