import type { ProjectSecret, ProjectSecretsResponse } from '../api/types.ts';
import {
   emitJson, resolveProjectContext, surfaceApiError ,

  type CtxOpts,
} from '../command-helpers.ts';
import { loadLocalManifest } from '../manifest.ts';
import { C, pad, status, visibleWidth } from '../style.ts';


/** A displayed secret slot: keyed by identifier, with the env key it injects. */
type SecretRow = {
  identifier: string;
  key: string;
  spec: 'required' | 'optional' | 'undeclared';
  configured: boolean;
  available: boolean;
  effectiveSource: 'mine' | 'shared' | 'none';
  /** Can the server decrypt the value this caller's sessions read? Null when
   *  no value reaches them, or the server did not say. */
  status: 'ok' | 'undecryptable' | null;
  /** Why the sandbox environment cannot carry the value this caller's
   *  sessions read, so none receives it. Null when it can. */
  valueIssue: 'contains_nul' | 'too_large' | null;
  strategy: 'runtime' | 'egress' | 'broker' | 'denied';
  consumer: ProjectSecret['consumer'];
  deliveryStatus: 'available' | 'unavailable' | 'disabled';
  requiresRotation: boolean;
  /** False for a declared key the calling agent's grant excludes: a value may
   *  be set, but this session never receives it and the API does not list it. */
  granted: boolean;
  /** Why this session does not receive it, from the server's delivery decision. */
  withheldReason?: string | null;
  /** Audience labels; empty = everyone in the project. */
  sharedWith: string[];
  /** Enabled manifest agents admitted by identifier; unknown on older servers. */
  agents?: string[] | 'all' | null;
  /** False when the value is shared with specific people and not the caller. */
  usable: boolean;
  /** False when only people are in its audience: a schedule or an automation never receives it. */
  reachesScheduledRuns: boolean;
};

/**
 * The WHO CAN USE cell: `everyone` for a value with no audience grant (or a
 * grant to the project), else the audience labels. `(not you)` marks a value
 * the caller lists only because they manage the project's secrets.
 */
function secretAudienceLabel(row: { sharedWith: string[]; usable: boolean; agents?: string[] | 'all' | null; reachesScheduledRuns: boolean }): string {
  const audience = row.sharedWith.length === 0 ? 'everyone' : row.sharedWith.join(', ');
  const people = row.usable ? audience : `${audience} (not you)`;
  // Agent sessions: the agents listed use it only in sessions of the people above, never in a
  // schedule or an automation (Agent Evals on dev: "agents: worker" read as the worker's schedule having it).
  const scope = row.reachesScheduledRuns ? '' : ' (in their own sessions only, never a schedule or automation)';
  if (row.agents == null) return `${people}${scope}`;
  const agents = row.agents === 'all' ? 'all' : row.agents.join(', ') || 'none';
  return `${people}; agents: ${agents}${scope}`;
}

/**
 * The DELIVERY cell: the secret's exposure, or the service that spends it.
 *
 * The words are the model's own: `runtime` reads as
 * "environment" because that is the exposure a reader has to weigh, and
 * `egress` reads as its host list because the hosts ARE the policy. A
 * `broker` row has no sandbox presence at all, so it names its spender.
 *
 * `delivery_status` is the field that says an enforced secret is dead — stored,
 * valid and delivered nowhere. `denied` reports 'disabled' as its own target
 * and is a choice rather than a fault, so only 'unavailable' is flagged. The
 * marker is text, not colour, because the CLI runs unstyled under NO_COLOR and
 * in pipes.
 */
export function deliveryCell(row: {
  strategy: SecretRow['strategy'];
  consumer: SecretRow['consumer'];
  deliveryStatus: SecretRow['deliveryStatus'];
  requiresRotation: boolean;
}): string {
  const target =
    row.strategy === 'runtime'
      ? 'environment'
      : row.strategy === 'denied'
        ? 'disabled'
        : row.strategy === 'broker'
          ? row.consumer === 'browser'
            ? 'website login'
            : (row.consumer ?? 'Kortix service')
          : // Colon, not the ` · ` the markers below use — the exposure and its
            // hosts are one fact, and a second ` · ` would read as a third one.
            'enforced: approved hosts';
  const undeliverable =
    row.deliveryStatus === 'unavailable' ? ` ${C.red}· unavailable${C.reset}` : '';
  const rotation = row.requiresRotation ? ' · rotate' : '';
  return `${target}${undeliverable}${rotation}`;
}

export async function secretsLs(opts: CtxOpts, json = false): Promise<number> {
  const ctx = await resolveProjectContext(opts);
  if (!ctx) return 1;

  let resp: ProjectSecretsResponse;
  try {
    resp = await ctx.client.get<ProjectSecretsResponse>(`/workspaces/${ctx.projectId}/secrets`);
  } catch (err) {
    return surfaceApiError(err);
  }

  // The server's required/optional come from its mirror of kortix.yaml, which
  // is eventually-consistent — right after `kortix ship` it can still be empty
  // ("missing"), which would mislabel freshly-declared secrets as "undeclared".
  // The local kortix.yaml is authoritative + instant, so fall back to it
  // whenever the cloud mirror isn't loaded yet.
  const local = (() => {
    try {
      return loadLocalManifest();
    } catch {
      return null;
    }
  })();
  const usingLocal = resp.manifest_status !== 'loaded' && local !== null;
  const localEnv = usingLocal && local ? local.env : null;
  const required = localEnv?.required ?? resp.required;
  const optional = localEnv?.optional ?? resp.optional;

  // The manifest [env] contract is by env KEY (uppercased names the runtime
  // needs); a secret is addressed by IDENTIFIER and injects one KEY. So we match
  // required/optional against the key, but list rows by identifier — surfacing
  // two identifiers under one key as two distinct rows (the web does the same).
  const requiredSet = new Set(required);
  const optionalSet = new Set(optional);
  const itemState = (secret: ProjectSecret) => {
    const configured = secret.configured ?? true;
    const effectiveSource = secret.effective_source ?? (configured ? 'shared' : 'none');
    // The value sessions read: my active override, else the shared one. One the
    // server cannot decrypt is stored but never arrives (KRTX-1719).
    const status =
      (effectiveSource === 'mine' ? secret.mine?.status : effectiveSource === 'shared' ? secret.status : null) ??
      null;
    // A value with a NUL byte or over the env var limit is stored, but the
    // server withholds it from every sandbox.
    const valueIssue =
      (effectiveSource === 'mine'
        ? secret.mine?.value_issue
        : effectiveSource === 'shared'
          ? secret.value_issue
          : null) ?? null;
    return {
      configured,
      effectiveSource,
      status,
      valueIssue,
      available: effectiveSource !== 'none' && status !== 'undecryptable' && !valueIssue,
      strategy: secret.strategy ?? 'runtime',
      consumer: secret.consumer ?? (secret.strategy === 'denied' ? null : 'sandbox'),
      deliveryStatus:
        secret.delivery_status ?? (secret.strategy === 'denied' ? 'disabled' : 'available'),
      requiresRotation: secret.requires_rotation ?? false,
      agents: secret.agents,
      sharedWith: (secret.shared_with ?? []).some((share) => share.principal_type === 'project')
        ? []
        : (secret.shared_with ?? []).map((share) => share.label),
      usable: secret.usable ?? true,
      // Only people (members, groups) in the audience: no schedule or automation receives the value.
      reachesScheduledRuns: !(secret.shared_with ?? []).length || !(secret.shared_with ?? []).every((share) => ['member', 'group', 'user'].includes(String(share.principal_type))),
    };
  };
  // Inside an agent session the API lists only the identifiers that agent is
  // granted. A declared key it omits is then NOT known to be missing — it may be
  // set and simply withheld from this agent. Reporting it as "missing" is what
  // sent humans to re-enter values that were already saved.
  const agentScope = resp.agent_scope ?? null;
  const scopedGrant =
    agentScope && agentScope.secrets !== 'all'
      ? new Set(agentScope.secrets.map((identifier) => identifier.toUpperCase()))
      : null;
  const isGranted = (identifier: string) =>
    !scopedGrant || scopedGrant.has(identifier.toUpperCase());
  // A value the server cannot decrypt is stored, not missing: it gets its own
  // warning below, and `available: false`.
  const storedKeys = new Set(
    resp.items.filter((secret) => itemState(secret).effectiveSource !== 'none').map((secret) => secret.name),
  );
  const requiredMissing = required.filter((key) => !storedKeys.has(key) && isGranted(key));

  const declaredOrder: string[] = [];
  const seenDeclared = new Set<string>();
  for (const k of [...required, ...optional]) {
    if (!seenDeclared.has(k)) {
      seenDeclared.add(k);
      declaredOrder.push(k);
    }
  }

  const allRows: SecretRow[] = [];
  for (const key of declaredOrder) {
    const spec = requiredSet.has(key) ? 'required' : 'optional';
    const backing = resp.items.filter((s) => s.name === key);
    if (backing.length === 0) {
      allRows.push({
        identifier: key,
        key,
        spec,
        configured: false,
        available: false,
        effectiveSource: 'none',
        status: null,
        valueIssue: null,
        strategy: 'runtime',
        consumer: 'sandbox',
        deliveryStatus: 'available',
        requiresRotation: false,
        granted: isGranted(key),
        sharedWith: [],
        usable: true,
        reachesScheduledRuns: true,
      });
    } else {
      for (const s of backing) {
        const state = itemState(s);
        allRows.push({ identifier: s.identifier, key: s.name, spec, ...state, granted: !s.withheld_reason, withheldReason: s.withheld_reason ?? null });
      }
    }
  }
  for (const s of resp.items) {
    if (!seenDeclared.has(s.name)) {
      const state = itemState(s);
      allRows.push({
        identifier: s.identifier,
        key: s.name,
        spec: 'undeclared',
        ...state,
        granted: !s.withheld_reason,
        withheldReason: s.withheld_reason ?? null,
      });
    }
  }

  if (json) {
    emitJson({
      secrets: allRows.map((r) => ({
        identifier: r.identifier,
        name: r.key,
        configured: r.configured,
        available: r.available,
        effective_source: r.effectiveSource,
        status: r.status,
        value_issue: r.valueIssue,
        strategy: r.strategy,
        consumer: r.consumer,
        delivery_status: r.deliveryStatus,
        requires_rotation: r.requiresRotation,
        granted: r.granted,
        withheld_reason: r.withheldReason ?? null,
        shared_with: r.sharedWith,
        agents: r.agents,
        usable: r.usable,
        reaches_scheduled_runs: r.reachesScheduledRuns,
        // Backward-compatible aliases for older CLI JSON consumers.
        key: r.key,
        has_value: r.available,
        source: r.spec,
      })),
      manifest: {
        status: usingLocal ? 'local' : resp.manifest_status,
        required,
        optional,
      },
      agent_scope: agentScope,
    });
    return 0;
  }

  process.stdout.write('\n');
  if (usingLocal) {
    process.stdout.write(
      `  ${C.dim}Manifest: cloud mirror ${resp.manifest_status} — showing the local kortix.yaml \`env\` list.${C.reset}\n\n`,
    );
  } else if (resp.manifest_status !== 'loaded') {
    process.stdout.write(
      `  ${C.dim}Manifest: ${resp.manifest_status}${
        resp.manifest_error ? ` — ${resp.manifest_error}` : ''
      }${C.reset}\n\n`,
    );
  }

  if (resp.items.length === 0 && required.length === 0 && optional.length === 0) {
    process.stdout.write(`  ${C.dim}No secrets set, no \`env\` list in kortix.yaml.${C.reset}\n\n`);
    return 0;
  }

  const nameW = Math.max(...allRows.map((r) => r.identifier.length), 4);
  // The cell carries an undeliverable marker, so its width is not fixed — size
  // the column from the rows the way IDENTIFIER already is.
  const rendered = allRows.map((r) => ({ row: r, delivery: deliveryCell(r) }));
  const deliveryW = Math.max(
    ...rendered.map((entry) => visibleWidth(entry.delivery)),
    'DELIVERY'.length,
  );
  const statusOf = (r: SecretRow) =>
    !r.granted
      ? 'not granted'
      : r.status === 'undecryptable'
        ? 'undecryptable'
        : r.valueIssue === 'contains_nul'
          ? 'NUL byte'
          : r.valueIssue === 'too_large'
            ? 'too large'
            : r.available
        ? r.effectiveSource === 'mine'
          ? 'personal'
          : 'set'
        : 'missing';
  const statusW = Math.max(
    ...allRows.map((r) => statusOf(r).length),
    'STATUS'.length,
    'personal'.length,
  );
  const accessW = Math.max(
    ...allRows.map((r) => secretAudienceLabel(r).length),
    'WHO CAN USE'.length,
  );
  process.stdout.write(
    `  ${C.dim}${pad('IDENTIFIER', nameW)}   ${pad('STATUS', statusW)}  ${pad('DELIVERY', deliveryW)}  ${pad('WHO CAN USE', accessW)}  SPEC${C.reset}\n`,
  );
  for (const { row: r, delivery } of rendered) {
    // A stored value is not a delivered one. Green-for-configured alone let a
    // secret whose delivery path this deployment cannot run print as healthy,
    // so the dot answers "will this arrive?", not just "is a value set?".
    const undecryptable = r.status === 'undecryptable' || r.valueIssue !== null;
    const marker = undecryptable
      ? `${C.red}● ${C.reset}`
      : !r.available
        ? `${C.yellow}○ ${C.reset}`
        : r.deliveryStatus === 'unavailable'
          ? `${C.red}● ${C.reset}`
          : `${C.green}● ${C.reset}`;
    const statusTxt = undecryptable
      ? `${C.red}${pad(statusOf(r), statusW)}${C.reset}`
      : pad(statusOf(r), statusW);
    const specColor =
      r.spec === 'required' && !r.available ? C.yellow : r.spec === 'undeclared' ? C.faded : C.dim;
    // Show the injected env key only when it differs from the identifier —
    // the second-value-under-same-key case (mirrors the web's "→ key").
    const keyHint = r.key !== r.identifier ? ` ${C.dim}→ ${r.key}${C.reset}` : '';
    process.stdout.write(
      `${marker}${pad(r.identifier, nameW)}   ${statusTxt}  ${pad(delivery, deliveryW)}  ${pad(secretAudienceLabel(r), accessW)}  ${specColor}${r.spec}${C.reset}${keyHint}\n`,
    );
  }

  process.stdout.write('\n');
  if (requiredMissing.length > 0) {
    process.stdout.write(
      `  ${status.warn(
        `${requiredMissing.length} required secret${
          requiredMissing.length === 1 ? '' : 's'
        } missing — sessions will start but may misbehave.`,
      )}\n`,
    );
  }
  const undeliverable = allRows.filter((row) => row.deliveryStatus === 'unavailable');
  if (undeliverable.length > 0) {
    process.stdout.write(
      `  ${status.warn(
        `${undeliverable.length} secret${
          undeliverable.length === 1 ? '' : 's'
        } cannot be delivered — the chosen path is not available on this workspace.`,
      )}\n`,
    );
  }
  const undecryptableRows = allRows.filter((row) => row.status === 'undecryptable');
  if (undecryptableRows.length > 0) {
    const names = undecryptableRows.map((row) => row.identifier).join(', ');
    process.stdout.write(
      `  ${status.warn(
        `${undecryptableRows.length} secret${undecryptableRows.length === 1 ? '' : 's'} cannot be decrypted ` +
          `with this server's encryption key (${names}) — a session start or connector call that needs ` +
          `${undecryptableRows.length === 1 ? 'it' : 'one'} fails.`,
      )}\n` +
        `  ${C.dim}Fix: enter the value again with \`kortix secrets set KEY=VALUE\`, or Re-enter value on the ` +
        `Secrets page. Your own value: Delete my value on the Secrets page.${C.reset}\n`,
    );
  }
  const unfitRows = allRows.filter((row) => row.valueIssue !== null);
  if (unfitRows.length > 0) {
    const names = unfitRows
      .map((row) => `${row.identifier} (${row.valueIssue === 'contains_nul' ? 'NUL byte' : 'over 128 KiB'})`)
      .join(', ');
    process.stdout.write(
      `  ${status.warn(
        `${unfitRows.length} secret${unfitRows.length === 1 ? '' : 's'} cannot be an environment variable ` +
          `(${names}) — no sandbox receives ${unfitRows.length === 1 ? 'it' : 'them'}; the other secrets still arrive.`,
      )}\n` +
        `  ${C.dim}Fix: set a value without NUL bytes and at most 64 KiB with \`kortix secrets set KEY=VALUE\`, ` +
        `or remove it with \`kortix secrets unset KEY\`.${C.reset}\n`,
    );
  }
  // An egress or broker secret reaches only an agent whose grant names it:
  // `secrets: all` withholds it (the server's `agent_grant_unscoped`).
  const unscoped = allRows.filter((row) => row.withheldReason === 'agent_grant_unscoped');
  if (agentScope && unscoped.length > 0) {
    const names = unscoped.map((row) => row.key).join(', ');
    process.stdout.write(
      `  ${status.warn(
        `${unscoped.length === 1 ? 'This egress or broker secret reaches' : 'These egress or broker secrets reach'} only an agent ` +
          `that names ${unscoped.length === 1 ? 'it' : 'them'} (${names}). Agent ${agentScope.agent} has \`secrets: all\`, ` +
          'so this session does not receive ' + (unscoped.length === 1 ? 'it.' : 'them.'),
      )}\n`,
    );
  }
  const notGranted = allRows.filter((row) => !row.granted && row.withheldReason !== 'agent_grant_unscoped');
  if (agentScope && notGranted.length > 0) {
    const names = notGranted.map((row) => row.key).join(', ');
    process.stdout.write(
      `  ${status.warn(
        `${notGranted.length} secret${notGranted.length === 1 ? ' is' : 's are'} not granted to agent ${agentScope.agent} (${names}) — ` +
          'a value may be set, but this session never receives it.',
      )}\n` +
        `  ${C.dim}Fix (a person with workspace access; an agent cannot widen its own grant): ` +
        `Customize → Agents → ${agentScope.agent} → Secrets and enable ${notGranted.length === 1 ? 'it' : 'them'}. ` +
        `Then run \`kortix secrets sync\` to pull ${notGranted.length === 1 ? 'it' : 'them'} into this session.${C.reset}\n`,
    );
  }
  if (scopedGrant && agentScope) {
    process.stdout.write(
      `  ${C.dim}Listed: only the secrets agent ${agentScope.agent} is granted. Others are hidden, not missing.${C.reset}\n`,
    );
  }
  const availableCount = allRows.filter((row) => row.available).length;
  process.stdout.write(
    `  ${C.dim}${availableCount} available · ${required.length} required · ${optional.length} optional${C.reset}\n\n`,
  );
  return 0;
}
