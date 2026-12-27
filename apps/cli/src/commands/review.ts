import { createHash } from 'node:crypto';
import type { ApiReviewWork, ReviewArtifactInput } from '@kortix/sdk';
import { splitHelp } from '../command-argv.ts';
import {
  emitJson,
  fail,
  missing,
  resolveProjectContext,
  surfaceApiError,
  takeFlagBool,
  takeFlagValue,
  takeFlagValues,
} from '../command-helpers.ts';
import { envWorkspaceId } from '../project-link.ts';
import { ApiError, type ApiClient } from '../api/client.ts';
import type { ChangeRequest, ChangeRequestDiffResponse } from '../api/types.ts';
import { confirm } from '../prompts.ts';
import { C, help, pad, status } from '../style.ts';
import { terminalName, terminalText } from '../terminal-text.ts';
import { resolveCr } from './cr-diff.ts';
import { refuseMergeWithoutRevision, suggestionRevision, surfaceSuggestionRefusal } from './cr-suggestions.ts';

// `kortix review` — the CLI face of the Review Center, the per-project
// human-in-the-loop inbox (apps/web/src/features/review-center).
//
// One queue, three sources, and the id says which:
//   `cr:<id>`    a Change Request, folded in by an adapter. Its verdict routes
//                to the CR flow (merge / close / request-changes) — the native
//                /act endpoint answers 409 "act on this item from its source
//                view" for these ids by design.
//   `call:<id>`  a connector tool call a policy gated as `require_approval`.
//                Its verdict routes to POST /approvals/:executionId.
//   anything else  a native row (output / decision / batch an agent submitted).
//
// The routing is the same rule the web uses (review-actions.ts:
// connectorCallId / crChangeRequestId / planBulkAction). Keep them in step.

const SEGMENTS = ['needs_you', 'waiting', 'done'] as const;
const KINDS = ['change', 'approval', 'output', 'decision', 'batch'] as const;
const SUBMIT_KINDS = ['output', 'decision', 'batch'] as const;
const VERDICTS = ['approve', 'reject', 'changes', 'answer', 'dismiss'] as const;
const WORK_ACTIONS = ['approve', 'reject', 'changes', 'comment', 'ask', 'takeover'] as const;
const RISKS = ['none', 'low', 'medium', 'high'] as const;

type Segment = (typeof SEGMENTS)[number];
type Kind = (typeof KINDS)[number];
type Verdict = (typeof VERDICTS)[number];

const CR_PREFIX = 'cr:';
const CALL_PREFIX = 'call:';

interface ReviewItem {
  metadata?: { work?: ApiReviewWork };
  review_item_id: string;
  project_id: string;
  origin_session_id: string | null;
  kind: Kind;
  status: string;
  risk: (typeof RISKS)[number];
  source: string;
  title: string;
  summary: string;
  detail: Record<string, unknown>;
  agent: string;
  acted_by: string | null;
  acted_at: string | null;
  feedback: string | null;
  created_at: string;
  updated_at: string;
}

const HELP = help`Usage: kortix review <subcommand> [options]

The workspace's review inbox — everything waiting on a human decision: change
requests, connector tool calls a policy gated for approval, and the outputs,
decisions and batches agents submit for sign-off. Mirrors the dashboard's
Review Center. On for every workspace.

Subcommands:
  ls [--segment <s>] [--kind <k>]   List inbox items. Default: every segment.
     [--json]
  show <item-id> [--json]           Show one item in full.
  act <item-id> <verdict>           Decide one item. --message carries the note.
      [--message <text>]            --revision accepts a suggestion at the
      [--revision <r>]              revision you reviewed (cr:<id> approve).
  bulk <verdict> <id> [<id> …]      Decide several NATIVE items in one call.
  submit --title <t> --artifact <id> --next <text>
                                    Submit artifacts for a person to approve.
  submit --kind <k> --title <t>     Submit an output, decision, or batch for
         [options]                  review. Needs project.review.submit.

Verdicts: ${VERDICTS.join(', ')}.
Versioned outputs: ${WORK_ACTIONS.join(', ')}.
  Pass --revision <number> and --key <unique-id> with each work action.
  Reuse that key only when retrying the same action. Use --message for
  feedback. Attach --anchor '{"path":"cut.mp4","ms":8000}' to a note.
  An ask or comment keeps the decision open. Approval accepts that version.
Segments: ${SEGMENTS.join(', ')}.   Kinds: ${KINDS.join(', ')}.

Where a verdict lands, by item id:
  cr:<id>     approve = merge the change, reject = close it, changes = send the
              note back to the agent that opened it (--message required).
              A suggestion (a held config change) in a workspace with path
              access is accepted at a revision you saw: --revision <r> (kortix
              cr diff prints it), or at a terminal the revision this command
              shows with the title and files, once you confirm. Without a
              terminal and without --revision it merges nothing and exits 2.
  call:<id>   approve = let the tool call run, reject = deny it. A connector
              approval takes no other verdict — read its arguments first with
              \`kortix review show\`. --message reaches the agent with the
              decision.
  otherwise   the native act endpoint, which takes every verdict.

\`bulk\` acts on native ids only. A connector approval needs its own parameter
review and a change request needs its diff in view, so both are reported and
skipped — same rule as the dashboard's multi-select.

Submit options:
  --artifact <id>    An artifact to review, at its version now (<id>@<version>
                     pins another). Repeat it to review several together; the
                     first one shows first. Takes --next. The key, the kind and
                     the session fill themselves in.
  --next <text>      What you do once it is approved, in one sentence.
  --replaces <item>  A new version of that review item, until it is decided.
  --reviewer <user>  Who decides, for work that no person asked for (a schedule).
                     Default: the person who asked for the work.
  --reviewer-agent <agent>
                     An agent that checks each version before the person does.
                     It asks for changes or leaves a note. It never approves.
  --kind <k>         ${SUBMIT_KINDS.join(' | ')} (required).
  --title <text>     One-line title (required).
  --summary <text>   The body a reviewer reads.
  --risk <r>         ${RISKS.join(' | ')} (default: none).
  --detail <json>    Structured payload, a JSON object. An output names
                     its files: {"files":[{"path":"/drives/me/cut.mp4",
                     "note":"Final cut"}],"preview":"<text>"}. The inbox
                     plays the first image, video or audio file under
                     /drives and lists the rest.
  --work <json>      Versioned output of repository files. Include key, next and
                     files with paths and full Git commit hashes. Needs a session.
                     Set reviewer_id to assign a person, and
                     reviewer_agent for an agent that checks first. For a replacement, add
                     review_item_id and expected_revision, and use a fresh key.
  --agent <name>     Which agent produced it.
  --session <id>     Originating session; it must be one of this
                     workspace's sessions. Inside a session it defaults to
                     $KORTIX_SESSION_ID when that session is in this workspace.

Global options:
  --workspace <id>   Operate on this workspace id (default: linked).
  --host <name>      Operate against a non-default Kortix host.
  --json             Machine-readable output.
  -h, --help         Show this help.

Reads need project.review.read, verdicts need project.review.act, and
\`submit\` needs project.review.submit.

Examples:
  kortix review ls --segment needs_you
  kortix review show cr:4d5e…
  kortix review act cr:4d5e… changes --message "Rename the flag first"
  kortix review bulk dismiss rv_1 rv_2
  kortix review submit --title "New pricing page" --artifact <id> --next "Publish it"
  kortix review submit --title "New pricing page" --artifact <id> --next "Publish it" --replaces rv_1
  kortix review submit --kind output --title "Review the cut" --work '{"key":"cut-v1","next":"Prepare a draft","files":[{"path":"cut.mp4","ref":"<commit>"}]}'
  kortix review act rv_1 changes --revision 1 --key note-1 --message "Hold the price" --anchor '{"path":"cut.mp4","ms":8000}'
  kortix review submit --kind decision --title "Ship v2 pricing" --risk medium
`;

export async function runReview(argv: string[]): Promise<number> {
  const helpCode = splitHelp(argv, HELP);
  if (helpCode !== null) return helpCode;

  const sub = argv[0];
  const rest = argv.slice(1);
  const f: Record<string, string | undefined> = {};
  let json = false;
  let artifacts: string[] = [];
  try {
    json = takeFlagBool(rest, ['--json']);
    artifacts = takeFlagValues(rest, ['--artifact']);
    f.next = takeFlagValue(rest, ['--next']);
    f.replaces = takeFlagValue(rest, ['--replaces']);
    f.reviewer = takeFlagValue(rest, ['--reviewer']);
    f.reviewerAgent = takeFlagValue(rest, ['--reviewer-agent']);
    f.project = takeFlagValue(rest, ['--project', '--workspace']);
    f.host = takeFlagValue(rest, ['--host']);
    f.segment = takeFlagValue(rest, ['--segment']);
    f.kind = takeFlagValue(rest, ['--kind']);
    f.message = takeFlagValue(rest, ['--message', '--feedback', '-m']);
    f.title = takeFlagValue(rest, ['--title']);
    f.summary = takeFlagValue(rest, ['--summary']);
    f.risk = takeFlagValue(rest, ['--risk']);
    f.detail = takeFlagValue(rest, ['--detail']);
    f.agent = takeFlagValue(rest, ['--agent']);
    f.session = takeFlagValue(rest, ['--session']);
    f.revision = takeFlagValue(rest, ['--revision']);
    f.work = takeFlagValue(rest, ['--work']);
    f.key = takeFlagValue(rest, ['--key']);
    f.anchor = takeFlagValue(rest, ['--anchor']);
  } catch (err) {
    return fail((err as Error).message);
  }
  if (f.work !== undefined && sub !== 'submit' && sub !== 'new') return fail('--work requires submit.');
  if ((artifacts.length || f.next || f.replaces || f.reviewer || f.reviewerAgent) && sub !== 'submit' && sub !== 'new') {
    return fail('--artifact, --next, --replaces, --reviewer and --reviewer-agent require submit.');
  }
  if (sub !== 'act' && (f.key !== undefined || f.anchor !== undefined || f.revision !== undefined)) {
    return fail('--key, --revision and --anchor require act.');
  }
  const positional = rest.filter((a) => !a.startsWith('-'));

  switch (sub) {
    case 'ls':
    case 'list':
      return reviewLs(f, json);
    case 'show':
    case 'info':
      return reviewShow(positional[0], f, json);
    case 'act':
      return reviewAct(positional[0], positional[1], f, json);
    case 'bulk':
      return reviewBulk(positional[0], positional.slice(1), f, json);
    case 'submit':
    case 'new':
      return reviewSubmit(f, artifacts, json);
    default:
      process.stderr.write(`${status.err(`unknown subcommand "${sub}"`)}\n\n${HELP}`);
      return 2;
  }
}

// ── subcommands ────────────────────────────────────────────────────────────

async function reviewLs(f: Record<string, string | undefined>, json: boolean): Promise<number> {
  if (f.segment && !(SEGMENTS as readonly string[]).includes(f.segment)) {
    return fail(`--segment must be one of ${SEGMENTS.join(', ')}`);
  }
  if (f.kind && !(KINDS as readonly string[]).includes(f.kind)) {
    return fail(`--kind must be one of ${KINDS.join(', ')}`);
  }
  const ctx = await resolveProjectContext({ projectArg: f.project, hostArg: f.host });
  if (!ctx) return 1;

  // The inbox is paged (KRTX-2316): follow `next_cursor`, 200 a page after the
  // first. The first request sends no `limit`, so an older API, which returned
  // the whole inbox, still answers in full. The walk is not a snapshot: an item
  // decided between two pages moves to a later segment and comes back, so the
  // later copy (the newer status) replaces the earlier one.
  const byId = new Map<string, ReviewItem>();
  try {
    let cursor: string | null | undefined;
    do {
      const query = new URLSearchParams();
      if (f.segment) query.set('segment', f.segment);
      if (f.kind) query.set('kind', f.kind);
      if (cursor) {
        query.set('limit', '200');
        query.set('cursor', cursor);
      }
      const qs = query.toString();
      const page = await ctx.client.get<{ review_items: ReviewItem[]; next_cursor?: string | null }>(
        `/workspaces/${ctx.projectId}/review/items${qs ? `?${qs}` : ''}`,
      );
      for (const item of page.review_items) {
        byId.delete(item.review_item_id);
        byId.set(item.review_item_id, item);
      }
      cursor = page.next_cursor;
    } while (cursor);
  } catch (err) {
    return surfaceApiError(err);
  }
  const items = [...byId.values()];

  if (json) {
    emitJson({ review_items: items });
    return 0;
  }
  if (items.length === 0) {
    process.stdout.write(
      `  ${C.dim}Nothing in the inbox${f.segment ? ` for ${f.segment}` : ''}${f.kind ? ` (kind ${f.kind})` : ''}.${C.reset}\n`,
    );
    return 0;
  }
  const idW = Math.max(...items.map((i) => i.review_item_id.length), 2);
  const kindW = Math.max(...items.map((i) => i.kind.length), 4);
  const statusW = Math.max(...items.map((i) => i.status.length), 6);
  process.stdout.write('\n');
  process.stdout.write(
    `  ${C.dim}${pad('ID', idW)}   ${pad('KIND', kindW)}   ${pad('STATUS', statusW)}   ${pad('RISK', 6)}   TITLE${C.reset}\n`,
  );
  for (const item of items) {
    process.stdout.write(
      `  ${C.faded}${pad(item.review_item_id, idW)}${C.reset}   ${pad(item.kind, kindW)}   ${pad(item.status, statusW)}   ${pad(riskCell(item.risk), 6)}   ${item.title}\n`,
    );
  }
  process.stdout.write(
    `\n  ${C.dim}${items.length} item${items.length === 1 ? '' : 's'}${C.reset}\n\n`,
  );
  return 0;
}

async function reviewShow(
  id: string | undefined,
  f: Record<string, string | undefined>,
  json: boolean,
): Promise<number> {
  if (!id) return missing('a review item id');
  const ctx = await resolveProjectContext({ projectArg: f.project, hostArg: f.host });
  if (!ctx) return 1;

  let item: ReviewItem | null = null;
  try {
    // The per-item GET reads `cr:` and `call:` rows too (KRTX-2316), so an
    // item is found off every page of the inbox.
    const resp = await ctx.client.get<{ review_item: ReviewItem }>(
      `/workspaces/${ctx.projectId}/review/items/${encodeURIComponent(id)}`,
    );
    item = resp.review_item;
  } catch (err) {
    if (!adaptedSource(id)) return surfaceApiError(err);
    // An older API reads only native rows by id: the list is where its
    // adapters fold the others in, and it returned the whole inbox.
    try {
      const { review_items } = await ctx.client.get<{ review_items: ReviewItem[] }>(
        `/workspaces/${ctx.projectId}/review/items`,
      );
      item = review_items.find((row) => row.review_item_id === id) ?? null;
    } catch (listErr) {
      return surfaceApiError(listErr);
    }
    if (!item) {
      process.stderr.write(`${status.err(`No review item "${id}" in the inbox.`)}\n`);
      return 1;
    }
  }

  if (json) {
    emitJson(item);
    return 0;
  }
  const rows: Array<[string, string]> = [
    ['id', item.review_item_id],
    ['kind', item.kind],
    ['status', item.status],
    ['risk', riskCell(item.risk)],
    ['source', item.source],
    ['agent', item.agent || '—'],
    ['session', item.origin_session_id ?? '—'],
    ['created', item.created_at],
  ];
  if (item.acted_at)
    rows.push(['acted', `${item.acted_at}${item.acted_by ? ` by ${item.acted_by}` : ''}`]);
  if (item.feedback) rows.push(['feedback', item.feedback]);
  // A decided connector call says what the agent does next: read the run
  // outcome, or repeat the call when the gate held no input.
  if (typeof item.detail?.next_step === 'string') rows.push(['next', item.detail.next_step]);
  const work = item.metadata?.work;
  if (work) {
    rows.push(['revision', String(work.revision)], ['next', terminalName(work.next)], ['reviewer', terminalName(work.reviewer_id)]);
    for (const file of work.files) rows.push(['file', terminalName(file.path) + ' @ ' + terminalName(file.ref)]);
    for (const event of work.events) {
      const note = [event.at, 'v' + event.revision, event.agent_name ?? event.actor_id, event.kind, event.delivery,
        event.anchor && JSON.stringify(event.anchor), event.feedback].filter(Boolean).join(' ');
      rows.push(['event', terminalName(note)]);
    }
  }
  const labelW = Math.max(...rows.map(([label]) => label.length)) + 1;

  process.stdout.write(`\n  ${C.bold}${item.title}${C.reset}\n`);
  if (item.summary) process.stdout.write(`  ${item.summary.replace(/\n/g, '\n  ')}\n`);
  process.stdout.write('\n');
  for (const [label, value] of rows) {
    process.stdout.write(`  ${C.dim}${pad(label, labelW)} ${C.reset}${value}\n`);
  }
  if (Object.keys(item.detail ?? {}).length > 0) {
    process.stdout.write(`\n  ${C.dim}detail${C.reset}\n`);
    process.stdout.write(
      `${JSON.stringify(item.detail, null, 2)
        .split('\n')
        .map((line) => `    ${line}`)
        .join('\n')}\n`,
    );
  }
  if (work && !work.can_act) return 0;
  const version = work ? ` --revision ${work.revision} --key ${crypto.randomUUID()}` : '';
  process.stdout.write(
    `\n  ${C.dim}Decide it: ${C.reset}${C.cyan}kortix review act ${item.review_item_id} approve${version}${C.reset}\n\n`,
  );
  return 0;
}

async function reviewAct(
  id: string | undefined,
  verdictArg: string | undefined,
  f: Record<string, string | undefined>,
  json: boolean,
): Promise<number> {
  if (!id) return missing('a review item id');
  if (!verdictArg) return missing(`a verdict: ${VERDICTS.join(' | ')}`);
  const verdict = verdictArg;
  const versioned = !adaptedSource(id) && (
    f.revision !== undefined || f.key !== undefined || f.anchor !== undefined ||
    verdict === 'ask' || verdict === 'comment' || verdict === 'takeover'
  );
  let workAction: Record<string, unknown> | undefined;
  if (versioned) {
    if (!(WORK_ACTIONS as readonly string[]).includes(verdict)) return fail(`Work takes ${WORK_ACTIONS.join(', ')}.`);
    if (!f.key?.trim() || !f.revision || !/^[1-9]\d*$/.test(f.revision) || !Number.isSafeInteger(Number(f.revision))) {
      return fail('Use --revision <positive number> and --key <unique-id> for versioned work.');
    }
    if (['changes', 'ask', 'comment'].includes(verdict) && !f.message?.trim()) return missing('--message "<text>"');
    workAction = { revision: Number(f.revision), key: f.key };
    if (f.anchor !== undefined) {
      try {
        const anchor = JSON.parse(f.anchor);
        if (typeof anchor?.path !== 'string' || !anchor.path.trim()) return fail('--anchor requires a file path.');
        workAction.anchor = anchor;
      } catch {
        return fail('--anchor must be valid JSON.');
      }
    }
  } else {
    if (f.key !== undefined || f.anchor !== undefined) return fail('--key and --anchor apply only to versioned outputs.');
    if (!(VERDICTS as readonly string[]).includes(verdict)) return fail(`verdict must be one of ${VERDICTS.join(', ')}`);
    if (f.revision !== undefined && !(strip(id, CR_PREFIX) && verdict === 'approve')) {
      return fail('--revision requires a versioned output or cr:<id> approve.');
    }
  }
  const ctx = await resolveProjectContext({ projectArg: f.project, hostArg: f.host });
  if (!ctx) return 1;
  const base = `/workspaces/${ctx.projectId}`;

  try {
    // ── A connector approval: one live question to the agent. Approve lets the
    //    call run, reject denies it. Nothing else is a decision on that call.
    const executionId = strip(id, CALL_PREFIX);
    if (executionId) {
      if (verdict !== 'approve' && verdict !== 'reject') {
        process.stderr.write(
          `${status.err(`A connector approval takes approve or reject — not "${verdict}".`)}\n` +
            `  ${C.dim}Read its arguments first: ${C.reset}${C.cyan}kortix review show ${id}${C.reset}\n`,
        );
        return 2;
      }
      const decision = verdict === 'approve' ? 'approve' : 'deny';
      // `note` rides into the agent's resume prompt, so a deny can steer.
      const note = f.message?.trim();
      const resp = await ctx.client.post<Record<string, unknown>>(
        `${base}/approvals/${encodeURIComponent(executionId)}`,
        { decision, ...(note ? { note } : {}) },
      );
      if (json) {
        emitJson({ id, decision, ...resp });
        return 0;
      }
      process.stdout.write(
        decision === 'approve'
          ? `${status.ok(`Approved ${C.bold}${id}${C.reset} — the agent continues`)}\n`
          : `${status.ok(`Denied ${C.bold}${id}${C.reset}`)}\n`,
      );
      return 0;
    }

    // ── A change request: merge / close / request-changes on its own flow. The
    //    native act endpoint 409s on a `cr:` id by design.
    const crId = strip(id, CR_PREFIX);
    if (crId) {
      if (verdict === 'approve') return await approveChangeRequest(ctx, id, crId, f.revision, json);
      if (verdict === 'reject') {
        const resp = await ctx.client.post<Record<string, unknown>>(
          `${base}/change-requests/${encodeURIComponent(crId)}/close`,
          {},
        );
        if (json) {
          emitJson(resp);
          return 0;
        }
        process.stdout.write(`${status.ok(`Closed ${C.bold}${id}${C.reset}`)}\n`);
        return 0;
      }
      if (verdict === 'changes') {
        const note = (f.message ?? '').trim();
        if (!note) return missing('--message "<what to change>"');
        const resp = await ctx.client.post<{ delivering: boolean }>(
          `${base}/change-requests/${encodeURIComponent(crId)}/request-changes`,
          { feedback: note },
        );
        if (json) {
          emitJson(resp);
          return 0;
        }
        process.stdout.write(
          resp.delivering
            ? `${status.ok(`Sent to the agent — it will revise ${C.bold}${id}${C.reset}`)}\n`
            : `${status.ok(`Saved on ${C.bold}${id}${C.reset}`)} ${C.dim}(not sent: no originating session you may prompt)${C.reset}\n`,
        );
        return 0;
      }
      return fail(`A change request takes approve, reject, or changes — not "${verdict}".`);
    }

    // ── A native row.
    const item = await ctx.client.post<ReviewItem>(
      `${base}/review/items/${encodeURIComponent(id)}/act`,
      { verdict, ...workAction, ...(f.message ? { feedback: f.message } : {}) },
    );
    if (json) {
      emitJson(item);
      return 0;
    }
    process.stdout.write(
      `${status.ok(`${C.bold}${item.review_item_id}${C.reset} → ${item.status}`)}\n`,
    );
    return 0;
  } catch (err) {
    return surfaceApiError(err);
  }
}

/** What the merge route answers. */
interface MergeResponse {
  merge: { merge_commit_sha: string; fast_forward: boolean };
}

/**
 * `approve` of a change request: merge it (Drive-style Access Plan A6.10).
 * A suggestion, a held config change with a revision, is accepted at a
 * revision the person saw (A6.9): `--revision`, the one `kortix cr diff`
 * printed, or at a terminal the revision {@link acceptShownRevision} shows
 * with the title and files, once the person confirms. A merge without a
 * revision is sent first, as before: only a workspace with path access
 * answers it with 400 `expected_revision_required`.
 */
async function approveChangeRequest(
  ctx: { client: ApiClient; projectId: string },
  id: string,
  crId: string,
  revisionFlag: string | undefined,
  json: boolean,
): Promise<number> {
  const path = `/workspaces/${ctx.projectId}/change-requests/${encodeURIComponent(crId)}/merge`;
  if (revisionFlag !== undefined) {
    if (!/^[1-9][0-9]{0,8}$/.test(revisionFlag)) return fail('--revision takes the revision number kortix cr diff prints.');
    const cr = await resolveCr(ctx, crId);
    if (!cr) return 1;
    if (suggestionRevision(cr) === undefined) return fail(`#${cr.number} has no revision: approve it without --revision.`);
    return mergeAt(ctx, id, cr, Number(revisionFlag), json);
  }
  let resp: MergeResponse;
  try {
    resp = await ctx.client.post<MergeResponse>(path, {});
  } catch (err) {
    if (revisionRequired(err)) return acceptShownRevision(ctx, id, crId, json);
    return surfaceApiError(err);
  }
  return shipped(id, resp, json);
}

/** The merge route's 400 `expected_revision_required`: a suggestion in a workspace with path access, nothing merged. */
function revisionRequired(err: unknown): boolean {
  if (!(err instanceof ApiError) || err.status !== 400) return false;
  const body = err.body && typeof err.body === 'object' ? (err.body as { code?: unknown }) : {};
  return body.code === 'expected_revision_required';
}

/**
 * A suggestion the merge refused for naming no revision. At a terminal (no
 * `--json`): its title, the revision read before the files, and the files;
 * the person confirms, and the merge names that revision. A write its author
 * adds after the read is a new revision, so the merge is refused
 * (`suggestion_changed`) and nothing unseen is accepted. Elsewhere: one
 * sentence, exit 2.
 */
async function acceptShownRevision(ctx: { client: ApiClient; projectId: string }, id: string, crId: string, json: boolean): Promise<number> {
  const cr = await resolveCr(ctx, crId);
  if (!cr) return 1;
  const revision = suggestionRevision(cr);
  if (revision === undefined || json || process.stdin.isTTY !== true || process.stdout.isTTY !== true) {
    return refuseMergeWithoutRevision(cr.number);
  }
  let diff: ChangeRequestDiffResponse;
  try {
    diff = await ctx.client.get<ChangeRequestDiffResponse>(`/workspaces/${ctx.projectId}/change-requests/${cr.cr_id}/diff`);
  } catch (err) {
    return surfaceApiError(err);
  }
  process.stdout.write(`\n  ${C.bold}#${cr.number}${C.reset}  ${terminalText(cr.title)}\n`);
  process.stdout.write(`  ${C.dim}A suggestion at revision ${C.reset}${revision}\n\n`);
  for (const file of diff.files) {
    const tag = file.status === 'added' ? `${C.green}+${C.reset}` : file.status === 'deleted' ? `${C.red}-${C.reset}` : `${C.cyan}~${C.reset}`;
    process.stdout.write(`  ${tag}  ${pad(terminalName(file.path), 50)}  ${C.green}+${file.additions}${C.reset} ${C.red}-${file.deletions}${C.reset}\n`);
  }
  process.stdout.write(
    `\n  ${C.dim}${diff.files_changed} file${diff.files_changed === 1 ? '' : 's'}. The whole change: kortix cr diff ${cr.number}${C.reset}\n\n`,
  );
  const ok = await confirm(`  Accept revision ${revision} of #${cr.number}?`, false, { onEndOfInput: false });
  if (!ok) {
    process.stdout.write(`${C.dim}Cancelled. #${cr.number} stays open.${C.reset}\n`);
    return 0;
  }
  return mergeAt(ctx, id, cr, revision, json);
}

/** Merge `cr` at `revision`; a refused accept prints one sentence (`surfaceSuggestionRefusal`). */
async function mergeAt(ctx: { client: ApiClient; projectId: string }, id: string, cr: ChangeRequest, revision: number, json: boolean): Promise<number> {
  let resp: MergeResponse;
  try {
    resp = await ctx.client.post<MergeResponse>(`/workspaces/${ctx.projectId}/change-requests/${cr.cr_id}/merge`, { expected_revision: revision });
  } catch (err) {
    return surfaceSuggestionRefusal(err, cr) ?? surfaceApiError(err);
  }
  return shipped(id, resp, json);
}

function shipped(id: string, resp: MergeResponse, json: boolean): number {
  if (json) {
    emitJson(resp);
    return 0;
  }
  process.stdout.write(
    `${status.ok(`Shipped ${C.bold}${id}${C.reset} ${C.dim}(${resp.merge.fast_forward ? 'fast-forward' : '3-way merge'})${C.reset}  ${C.faded}${resp.merge.merge_commit_sha.slice(0, 7)}${C.reset}`)}\n`,
  );
  return 0;
}

async function reviewBulk(
  verdictArg: string | undefined,
  ids: string[],
  f: Record<string, string | undefined>,
  json: boolean,
): Promise<number> {
  if (!verdictArg) return missing(`a verdict: ${VERDICTS.join(' | ')}`);
  const verdict = verdictArg as Verdict;
  if (!(VERDICTS as readonly string[]).includes(verdict)) {
    return fail(`verdict must be one of ${VERDICTS.join(', ')}`);
  }
  if (ids.length === 0) return missing('at least one review item id');

  const plan = planBulk(ids);
  const ctx = await resolveProjectContext({ projectArg: f.project, hostArg: f.host });
  if (!ctx) return 1;

  let updated = 0;
  let items: ReviewItem[] = [];
  if (plan.native.length > 0) {
    try {
      const resp = await ctx.client.post<{ updated: number; review_items: ReviewItem[] }>(
        `/workspaces/${ctx.projectId}/review/bulk`,
        { ids: plan.native, verdict },
      );
      updated = resp.updated;
      items = resp.review_items;
    } catch (err) {
      return surfaceApiError(err);
    }
  }

  if (json) {
    emitJson({
      verdict,
      updated,
      review_items: items,
      skipped_approvals: plan.resolvable,
      skipped_changes: plan.unsupported,
    });
    return plan.native.length === 0 ? 1 : 0;
  }
  if (updated > 0) {
    process.stdout.write(
      `${status.ok(`${updated} item${updated === 1 ? '' : 's'} → ${verdict}`)}\n`,
    );
  }
  for (const id of plan.resolvable) {
    process.stdout.write(
      `${status.warn(`${id} needs its own parameter review`)} ${C.dim}— ${C.reset}${C.cyan}kortix review show ${id}${C.reset}\n`,
    );
  }
  for (const id of plan.unsupported) {
    process.stdout.write(
      `${status.warn(`${id} has no bulk path — ship it with its diff in view`)} ${C.dim}— ${C.reset}${C.cyan}kortix review act ${id} ${verdict}${C.reset}\n`,
    );
  }
  // Nothing was decided: the caller asked for an action that did not happen.
  return plan.native.length === 0 ? 1 : 0;
}

/**
 * The versioned submission of `--artifact`. The key is a hash of what is sent
 * and of each artifact's files now: running the same command again returns the
 * same item, and a changed file makes a new submission. With `--replaces` the
 * second run is refused: the first one already raised the version it answers.
 */
async function artifactWork(
  ctx: { client: ApiClient; projectId: string },
  refs: string[],
  f: Record<string, string | undefined>,
): Promise<Record<string, unknown>> {
  const files: ReviewArtifactInput[] = refs.map((ref) => {
    const [artifact_id = '', version] = ref.split('@');
    return version ? { artifact_id, version } : { artifact_id };
  });
  const base = `/workspaces/${ctx.projectId}`;
  const [versions, replaced] = await Promise.all([
    Promise.all(
      files.map((file) =>
        ctx.client.get<{ updated_at: string; entry_version: string | null; files?: { path: string; revision?: string }[] }>(`${base}/artifacts/${encodeURIComponent(file.artifact_id)}`),
      ),
    ),
    f.replaces ? ctx.client.get<{ review_item: ReviewItem }>(`${base}/review/items/${encodeURIComponent(f.replaces)}`) : null,
  ]);
  const work = {
    next: f.next,
    files,
    ...(f.reviewer ? { reviewer_id: f.reviewer } : {}),
    ...(f.reviewerAgent ? { reviewer_agent: f.reviewerAgent } : {}),
    ...(replaced ? { review_item_id: replaced.review_item.review_item_id, expected_revision: replaced.review_item.metadata?.work?.revision } : {}),
  };
  const seen = versions.map((version) => [version.updated_at, version.entry_version, version.files?.map((file) => [file.path, file.revision])]);
  const key = createHash('sha256').update(JSON.stringify([f.title, f.summary, work, seen])).digest('hex').slice(0, 32);
  return { key: `submit-${key}`, ...work };
}

async function reviewSubmit(f: Record<string, string | undefined>, artifacts: string[], json: boolean): Promise<number> {
  if (artifacts.length > 0) {
    f.kind ??= 'output';
    if (f.kind !== 'output') return fail('--artifact requires --kind output.');
    if (f.work !== undefined) return fail('Pass --artifact or --work, not both.');
    if (!f.next) return missing('--next "<what you do once it is approved>"');
  } else if (f.next || f.replaces || f.reviewer || f.reviewerAgent) {
    return fail('--next, --replaces, --reviewer and --reviewer-agent go with --artifact.');
  }
  if (!f.kind) return missing(`--kind ${SUBMIT_KINDS.join('|')}`);
  if (!(SUBMIT_KINDS as readonly string[]).includes(f.kind)) {
    return fail(`--kind must be one of ${SUBMIT_KINDS.join(', ')}`);
  }
  if (!f.title) return missing('--title "<text>"');
  if (f.risk && !(RISKS as readonly string[]).includes(f.risk)) {
    return fail(`--risk must be one of ${RISKS.join(', ')}`);
  }
  let work: Record<string, unknown> | undefined;
  if (f.work !== undefined) {
    if (f.kind !== 'output') return fail('--work requires --kind output.');
    try {
      const parsed = JSON.parse(f.work);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return fail('--work must be a JSON object.');
      work = parsed;
    } catch {
      return fail('--work must be valid JSON.');
    }
  }
  let detail: Record<string, unknown> | undefined;
  if (f.detail !== undefined) {
    try {
      const parsed: unknown = JSON.parse(f.detail);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return fail('--detail must be a JSON object');
      }
      detail = parsed as Record<string, unknown>;
    } catch {
      return fail('--detail must be valid JSON');
    }
  }

  const ctx = await resolveProjectContext({ projectArg: f.project, hostArg: f.host });
  if (!ctx) return 1;

  // Inside a sandbox the agent already knows which session it runs in. That
  // session belongs to the sandbox's own project: for an item in another
  // project (another host, or --project) it is not an origin the API can
  // find, so it is dropped with a notice instead of failing the submit
  // with "Session not found" (KRTX-2864).
  let sessionId = f.session;
  const ambientSession = process.env.KORTIX_SESSION_ID;
  if (!sessionId && ambientSession) {
    const ambientProject = envWorkspaceId();
    if (!ambientProject || ambientProject === ctx.projectId) sessionId = ambientSession;
    else
      process.stderr.write(
        `  ${C.dim}$KORTIX_SESSION_ID is a session of another workspace; submitting without an origin session. Pass --session <id> to link one.${C.reset}\n`,
      );
  }

  if ((work || artifacts.length > 0) && !sessionId) return missing('--session <id> for versioned work');
  let item: ReviewItem;
  try {
    if (artifacts.length > 0) work = await artifactWork(ctx, artifacts, f);
    item = await ctx.client.post<ReviewItem>(`/workspaces/${ctx.projectId}/review/items`, {
      kind: f.kind,
      title: f.title,
      ...(f.summary ? { summary: f.summary } : {}),
      ...(f.risk ? { risk: f.risk } : {}),
      ...(detail ? { detail } : {}),
      ...(work ? { work } : {}),
      ...(f.agent ? { agent: f.agent } : {}),
      ...(sessionId ? { session_id: sessionId } : {}),
    });
  } catch (err) {
    return surfaceApiError(err);
  }

  if (json) {
    emitJson(item);
    return 0;
  }
  process.stdout.write(
    `${status.ok(`Submitted ${C.bold}${item.title}${C.reset} for review`)}\n` +
      `  ${C.faded}${item.review_item_id}${C.reset} ${C.dim}— ${item.status}${C.reset}\n`,
  );
  return 0;
}

// ── id routing (mirrors packages/ui/src/workspace/review/review-actions.ts) ─

/** Strip a namespace prefix, or null when `id` does not carry it. */
function strip(id: string, prefix: string): string | null {
  return id.startsWith(prefix) ? id.slice(prefix.length) : null;
}

function adaptedSource(id: string): 'cr' | 'call' | null {
  if (id.startsWith(CR_PREFIX)) return 'cr';
  if (id.startsWith(CALL_PREFIX)) return 'call';
  return null;
}

interface BulkPlan {
  /** Ids the bulk endpoint can act on. */
  native: string[];
  /** Connector approvals — each needs its own parameter review. */
  resolvable: string[];
  /** Change requests — merging needs the diff in view, so there is no bulk path. */
  unsupported: string[];
}

function planBulk(ids: Iterable<string>): BulkPlan {
  const native: string[] = [];
  const resolvable: string[] = [];
  const unsupported: string[] = [];
  for (const id of ids) {
    const source = adaptedSource(id);
    if (source === 'call') resolvable.push(id);
    else if (source === 'cr') unsupported.push(id);
    else native.push(id);
  }
  return { native, resolvable, unsupported };
}

// ── helpers ────────────────────────────────────────────────────────────────

function riskCell(risk: string): string {
  if (risk === 'high') return `${C.red}high${C.reset}`;
  if (risk === 'medium') return `${C.yellow}medium${C.reset}`;
  if (risk === 'low') return `${C.faded}low${C.reset}`;
  return `${C.faded}none${C.reset}`;
}
