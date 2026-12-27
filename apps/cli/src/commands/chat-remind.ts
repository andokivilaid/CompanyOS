/**
 * `kortix board remind` — an agent sets, lists and cancels reminders on its
 * own chat (workspace flags `kortix_v2_ux` and `reminders`).
 *
 * A reminder re-prompts the calling session at its time: the chat session, or
 * a task session of that chat. The reminder is a Loop on that session
 * (`kortix loops`), set through the chat's own routes, which need only the
 * session's own token:
 *
 * - `POST   /workspaces/:id/sessions/:sid/chat-reminders`      → 201 reminder
 * - `GET    /workspaces/:id/sessions/:sid/chat-reminders`      → { reminders }
 * - `DELETE /workspaces/:id/sessions/:sid/chat-reminders/:rid` → { ok }
 */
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
import { C, formatUtcInstant, status } from '../style.ts';
import { terminalName, terminalText } from '../terminal-text.ts';
import { ownSessionId } from './chat.ts';

const FLAG = 'kortix_v2_ux';
/** `REMINDER_PROMPT_MAX_LENGTH` in apps/api/src/projects/lib/session-reminders.ts. */
const TEXT_MAX = 10_000;

/** One reminder as the API serializes it (the fields this command reads). */
export interface ChatReminder {
  id: string;
  prompt?: string;
  state?: string;
  next_fire_at?: string | null;
  every?: string | null;
  cron?: string | null;
  scheduling?: { paused?: boolean; exempt?: boolean };
}

/** When a reminder fires, in words: its next instant, and its period when it repeats. Pure. */
export function reminderWhen(reminder: Pick<ChatReminder, 'next_fire_at' | 'every' | 'cron'>): string {
  const next = reminder.next_fire_at ? formatUtcInstant(reminder.next_fire_at) : 'no time set';
  if (reminder.every) return `every ${reminder.every}, next ${next}`;
  if (reminder.cron) return `cron ${reminder.cron}, next ${next}`;
  return next;
}

/** The lines of `remind ls`. Pure. */
export function renderReminders(reminders: ChatReminder[]): string {
  const active = reminders.filter((reminder) => reminder.state !== 'done');
  if (active.length === 0) return `  ${C.dim}No reminders on this chat.${C.reset}\n`;
  return `${active
    .map((reminder) => `${C.bold}${terminalName(reminder.id)}${C.reset}  ${C.dim}${reminderWhen(reminder)}${C.reset}\n  ${terminalText(reminder.prompt ?? '').split('\n')[0]}`)
    .join('\n')}\n`;
}

/** The answer to a create. A paused workspace is told so first: the reminder is stored and does not fire. Pure. */
export function renderCreated(reminder: ChatReminder): string {
  if (reminder.scheduling?.paused && !reminder.scheduling.exempt) {
    return `${status.warn(
      `Saved (${terminalName(reminder.id)}), but triggers are paused for this workspace: the reminder does not fire until a person resumes them. Tell the person that; do not say it will fire.`,
    )}\n`;
  }
  return `${status.ok(`Reminder set (${terminalName(reminder.id)}): ${reminderWhen(reminder)}.`)}\n`;
}

export async function runBoardRemind(argv: string[]): Promise<number> {
  const rest = [...argv];
  // After `--` every word is text, a leading dash too.
  const separator = rest.indexOf('--');
  const tail = separator < 0 ? [] : rest.splice(separator).slice(1);
  let flags: { in?: string; at?: string; every?: string; cron?: string; timezone?: string; project?: string; host?: string };
  let json = false;
  try {
    flags = {
      in: takeFlagValue(rest, ['--in']),
      at: takeFlagValue(rest, ['--at']),
      every: takeFlagValue(rest, ['--every']),
      cron: takeFlagValue(rest, ['--cron']),
      timezone: takeFlagValue(rest, ['--timezone']),
      project: takeFlagValue(rest, ['--project', '--workspace']),
      host: takeFlagValue(rest, ['--host']),
    };
    json = takeFlagBool(rest, ['--json']);
  } catch (err) {
    return fail((err as Error).message);
  }
  const unknown = rest.find((arg) => /^-[^\s]+$/.test(arg));
  if (unknown) return fail(`Unknown option ${unknown}. Run \`kortix board --help\`. Text that starts with a dash goes after --.`);
  rest.push(...tail);

  const scheduled = flags.in !== undefined || flags.at !== undefined || flags.every !== undefined || flags.cron !== undefined;
  const action = rest[0] === 'ls' || rest[0] === 'list' ? 'list' : rest[0] === 'cancel' || rest[0] === 'rm' ? 'cancel' : 'set';
  // Every input is checked before any request.
  let text = '';
  let reminderId = '';
  if (action === 'list') {
    if (rest.length > 1 || scheduled) return fail('kortix board remind ls takes no text and no schedule.');
  } else if (action === 'cancel') {
    if (rest.length !== 2 || scheduled) return fail('Name one reminder: kortix board remind cancel <id>. kortix board remind ls prints the ids.');
    reminderId = rest[1]!.trim();
  } else {
    if (rest.length === 0) return missing('the text: kortix board remind "<what to do then>" --in 30m');
    if (rest.length > 1) return fail('Pass the text as one quoted argument: kortix board remind "<text>" --in 30m.');
    text = rest[0]!.trim();
    if (!text) return missing('the text: kortix board remind "<what to do then>" --in 30m');
    if (text.length > TEXT_MAX) return fail(`The text has ${text.length} characters; at most ${TEXT_MAX}.`);
    if (!scheduled) return missing('when: --in <duration>, --at <iso>, --every <duration> or --cron "<expr>"');
    if (flags.timezone !== undefined && flags.cron === undefined) return fail('--timezone is for --cron.');
  }

  const own = await ownSessionId(flags.host);
  if (!own) {
    return fail('Only an agent sets a reminder on its chat, from its chat session or a task session (KORTIX_SESSION_ID). For any other session: kortix triggers add "<prompt>" --in <duration> --session <id>.');
  }
  const ctxOpts: CtxOpts = own.projectId
    ? { projectArg: flags.project ?? own.projectId, hostArg: flags.host, envPin: !flags.project && !flags.host }
    : ownSessionContext(own.sessionId, { projectArg: flags.project, hostArg: flags.host });
  const flagArgs = [...(ctxOpts.projectArg ? ['--workspace', ctxOpts.projectArg] : []), ...(flags.host ? ['--host', flags.host] : [])];
  const enabled = await enabledFeatureFlags(flagArgs);
  if (enabled !== null && !featureShown(FLAG, enabled)) {
    process.stderr.write(`${status.err(featureOffMessage('`kortix board remind`', FLAG, enabled))}\n`);
    return 1;
  }

  const ctx = await resolveProjectContext(ctxOpts);
  if (!ctx) return 1;
  const { client, projectId } = ctx;
  const base = `/workspaces/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(own.sessionId)}/chat-reminders`;
  try {
    if (action === 'list') {
      const answer = await client.get<{ reminders: ChatReminder[] }>(base);
      if (json) emitJson(answer);
      else process.stdout.write(renderReminders(answer.reminders ?? []));
      return 0;
    }
    if (action === 'cancel') {
      const answer = await client.delete<{ ok: boolean }>(`${base}/${encodeURIComponent(reminderId)}`);
      if (json) emitJson(answer);
      else process.stdout.write(`${status.ok(`Reminder ${terminalName(reminderId)} cancelled.`)}\n`);
      return 0;
    }
    const body: Record<string, string> = { prompt: text };
    for (const key of ['in', 'at', 'every', 'cron', 'timezone'] as const) {
      const value = flags[key];
      if (value !== undefined) body[key] = value;
    }
    const reminder = await client.post<ChatReminder>(base, body);
    if (json) emitJson(reminder);
    else process.stdout.write(renderCreated(reminder));
    return 0;
  } catch (err) {
    return surfaceApiError(err);
  }
}
