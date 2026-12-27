/** Legacy CLI aliases for scheduled session triggers. The API still calls them reminders. */
import type { SessionReminder } from '@kortix/sdk';
import { splitHelp } from '../command-argv.ts';
import {
  emitJson,
  expandSessionIdPrefix,
  fail,
  missing,
  resolveProjectContext,
  shortId,
  surfaceApiError,
  takeFlagBool,
  takeFlagValue,
} from '../command-helpers.ts';
import { C, formatUtcInstant, help, pad, status } from '../style.ts';
import { settingsWhere } from '../settings-path.ts';
import { warnIfSchedulingPaused } from './triggers-runtime.ts';

const HELP = help`Usage: kortix triggers <subcommand> [options]

Create a scheduled trigger that wakes the current session:
  kortix triggers add "<prompt>" --in 24h
  kortix triggers add "<prompt>" --runtime --every 1h
  kortix triggers add "<prompt>" --at <iso>
  kortix triggers add "<prompt>" --runtime --cron "0 0 9 * * 1-5" --timezone Europe/Berlin

Use --session <id> outside a session. Use --in or --at alone to fire once,
or --every to repeat (min 5m, max 366d). See \`kortix triggers --help\` for
all sources, targets and options. \`kortix triggers ls\` lists workspace triggers;
\`kortix triggers pause|resume|run|rm <id>\` acts on a runtime trigger.

Compatibility: \`kortix loops\` and \`kortix reminders\` still accept
add, ls, pause, resume, run and rm for a single session. \`kortix loop\`
and \`kortix remind\` still create a scheduled trigger on that session.
Use --session <id or prefix>, --name, --workspace, --host or --json as before.
Scheduled session triggers are on by default (flag key \`reminders\`,
${settingsWhere('feature-flags')}).
`;

function describeSchedule(r: SessionReminder): string {
  if (r.cron) return `cron ${r.cron} ${r.timezone}`;
  if (r.every) return `every ${r.every}`;
  return 'once';
}

function writeReminder(r: SessionReminder, heading: string): void {
  // A fired one-shot reminder stays done on resume; do not say it resumed.
  const done = heading === 'Resumed' && r.state === 'done';
  process.stdout.write(`\n${done ? status.warn(`${r.id} already fired and stays done. Create a new trigger to fire again.`) : status.ok(`${heading} ${C.bold}${r.id}${C.reset}`)}\n`);
  process.stdout.write(`  ${C.dim}session ${C.reset}${r.session_id ?? '—'}\n`);
  process.stdout.write(`  ${C.dim}repeat  ${C.reset}${describeSchedule(r)}\n`);
  process.stdout.write(`  ${C.dim}state   ${C.reset}${r.state}\n`);
  process.stdout.write(`  ${C.dim}next    ${C.reset}${formatUtcInstant(r.next_fire_at)}\n`);
  if (r.last_fired_at) process.stdout.write(`  ${C.dim}last    ${C.reset}${formatUtcInstant(r.last_fired_at)}\n`);
  if (r.state !== 'done') {
    const target = r.session_id && r.session_id !== process.env.KORTIX_SESSION_ID ? ` --session ${r.session_id}` : '';
    process.stdout.write(`  ${C.dim}remove  ${C.reset}kortix reminders rm ${r.id}${target}\n`);
  }
  process.stdout.write('\n');
}

export async function runReminders(argv: string[], shortcut = false): Promise<number> {
  const help = splitHelp(argv, HELP);
  if (help !== null) return help;
  const rest = [...argv];

  let flags: Record<string, string | undefined>;
  let json = false;
  try {
    flags = {
      in: takeFlagValue(rest, ['--in']),
      at: takeFlagValue(rest, ['--at']),
      every: takeFlagValue(rest, ['--every']),
      cron: takeFlagValue(rest, ['--cron']),
      timezone: takeFlagValue(rest, ['--timezone', '--tz']),
      name: takeFlagValue(rest, ['--name']),
      session: takeFlagValue(rest, ['--session']),
      project: takeFlagValue(rest, ['--project', '--workspace']),
      host: takeFlagValue(rest, ['--host']),
    };
    json = takeFlagBool(rest, ['--json']);
  } catch (err) {
    return fail((err as Error).message);
  }

  const sub = shortcut ? 'add' : rest.shift();
  const args = rest;
  if (!['add', 'create', 'ls', 'list', 'pause', 'resume', 'run', 'rm', 'stop', 'delete', 'remove'].includes(sub ?? '')) {
    return fail(`Unknown subcommand "${sub}". Run \`kortix triggers --help\`.`);
  }

  const implicitSession = flags.session === undefined;
  let sessionRef = flags.session ?? process.env.KORTIX_SESSION_ID;
  if (!sessionRef) return missing('--session <id>. Inside a session it defaults to $KORTIX_SESSION_ID');

  const ctx = await resolveProjectContext({ projectArg: flags.project, hostArg: flags.host });
  if (!ctx) return 1;
  const { client, projectId } = ctx;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(sessionRef)) {
    const hit = await expandSessionIdPrefix(client, projectId, sessionRef);
    if (hit === 'ambiguous') {
      process.stderr.write(`${status.err(`Several sessions match "${sessionRef}" — use more of the id.`)}\n`);
      return 1;
    }
    if (hit) sessionRef = hit.session_id;
  }
  // Every segment taken from input is encoded: an id with `/` or `?` stays one segment of this route.
  const base = `/workspaces/${encodeURIComponent(projectId)}/sessions/${encodeURIComponent(sessionRef)}/reminders`;

  try {
    if (sub === 'add' || sub === 'create') {
      const prompt = args.join(' ').trim();
      if (!prompt) return missing('the prompt, e.g. kortix triggers add "Did it arrive?" --in 24h');
      const body: Record<string, string> = { prompt };
      for (const key of ['in', 'at', 'every', 'cron', 'timezone', 'name'] as const) {
        if (flags[key] !== undefined) body[key] = flags[key]!;
      }
      const created = await client.post<SessionReminder>(base, body);
      if (json) emitJson(created);
      else writeReminder(created, 'Trigger set');
      warnIfSchedulingPaused(created.scheduling, json);
      return 0;
    }

    if (sub === 'ls' || sub === 'list') {
      const { reminders } = await client.get<{ reminders: SessionReminder[] }>(base);
      if (json) {
        emitJson({ reminders });
        return 0;
      }
      if (reminders.length === 0) {
        process.stdout.write(`  ${C.dim}No triggers on this session.${C.reset}\n`);
        return 0;
      }
      const idW = Math.max(...reminders.map((r) => r.id.length), 2);
      const nameW = Math.max(...reminders.map((r) => (r.name ?? '—').length), 4);
      process.stdout.write(`\n  ${C.dim}${pad('ID', idW)}   STATE    ${pad('REPEAT', 24)}  NEXT                  LAST FIRED            ${pad('NAME', nameW)}  TEXT${C.reset}\n`);
      for (const r of reminders) {
        const text = r.prompt.replace(/\s+/g, ' ');
        process.stdout.write(
          `  ${pad(r.id, idW)}   ${pad(r.state, 7)}  ${pad(describeSchedule(r).slice(0, 24), 24)}  ${pad(formatUtcInstant(r.next_fire_at), 20)}  ${pad(formatUtcInstant(r.last_fired_at), 20)}  ${pad(r.name ?? '—', nameW)}  ${text.length > 60 ? `${text.slice(0, 59)}…` : text}\n`,
        );
        if (r.last_error) process.stdout.write(`  ${' '.repeat(idW)}   ${C.red}${r.last_error}${C.reset}\n`);
      }
      process.stdout.write('\n');
      return 0;
    }

    const id = args[0];
    if (!id) return missing(`a trigger id: kortix triggers ${sub} <id>`);
    const path = `${base}/${encodeURIComponent(id)}`;
    if (sub === 'pause' || sub === 'resume') {
      const updated = await client.patch<SessionReminder>(path, { enabled: sub === 'resume' });
      if (json) emitJson(updated);
      else writeReminder(updated, sub === 'pause' ? 'Paused' : 'Resumed');
      return 0;
    }
    if (sub === 'run') {
      const ran = await client.post<SessionReminder>(`${path}/run`, {});
      if (json) emitJson(ran);
      else writeReminder(ran, 'Sent to the session:');
      return 0;
    }
    await client.delete<{ ok: boolean }>(path);
    if (json) emitJson({ ok: true, id });
    else process.stdout.write(`${status.ok(`Removed ${id}`)}\n`);
    return 0;
  } catch (err) {
    // The env session belongs to the sandbox's own host. Against a linked or
    // --host project elsewhere the API 404s with a bare "Not found" that reads
    // like a platform failure — name the mismatch and the flag instead. A bad
    // loop id 404s too ("Trigger not found"); keep the server's text.
    const body = (err as { body?: { error?: unknown } })?.body;
    if (implicitSession && (err as { status?: unknown })?.status === 404 && body?.error === 'Not found') {
      process.stderr.write(
        `${status.err(`Session ${shortId(sessionRef)} (from $KORTIX_SESSION_ID) not found in this workspace (${ctx.auth.api_base}). Pass --session <id> to target a session on this host.`)}\n`,
      );
      return 1;
    }
    const code = surfaceApiError(err);
    if ((err as { body?: { code?: unknown } })?.body?.code === 'feature_disabled') {
      process.stderr.write(`  ${C.dim}Turn it on: kortix workspaces features enable reminders${C.reset}\n`);
    }
    return code;
  }
}
