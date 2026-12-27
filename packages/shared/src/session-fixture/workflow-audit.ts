/**
 * The Kortix workflow and platform-tool turns of the UI audit transcript: the
 * `workflow` run card in every run state (approval asked, declined, done,
 * failed, stopped, paused, resumed, saved, background, large), and every My
 * Kortix platform tool card (`kortix_*`) in each card status. Pure data.
 */

type Json = Record<string, unknown>;

/** The builder `audit.ts` passes in: message and part constructors over one clock. */
export interface WorkflowAuditBuilder {
  textUser: (body: string) => { info: { id: string }; parts: unknown[] };
  assistant: (parentID: string, build: (messageID: string) => Json[], options?: { finish?: string }) => { info: { id: string }; parts: unknown[] };
  text: (messageID: string, body: string) => Json;
  reasoning: (messageID: string, body: string) => Json;
  stepStart: (messageID: string) => Json;
  stepFinish: (messageID: string, reason?: string) => Json;
  tool: (messageID: string, name: string, input: Json, result: { output: string; title?: string; metadata?: Json } | { error: string }, durationMs?: number) => Json;
  now: () => number;
}

type AgentStatus = 'starting' | 'running' | 'done' | 'failed' | 'stopped';
type AgentSpec = [label: string, phase: string, status: AgentStatus, extra?: Json];

const MODELS = ['codex/gpt-6.1-sol', 'anthropic/claude-sonnet-5-5', 'codex/gpt-6.1-mini'];

function agents(specs: AgentSpec[], t0: number, agentName?: string): Json[] {
  return specs.map(([label, phase, status, extra], i) => {
    const startedAt = t0 + i * 4_000;
    const ended = status === 'done' || status === 'failed' || status === 'stopped';
    return {
      id: `a${i + 1}`,
      label,
      ...(agentName ? { agent: agentName } : {}),
      phase,
      status,
      model: MODELS[i % MODELS.length],
      startedAt,
      ...(ended ? { endedAt: startedAt + 40_000 + (i % 5) * 17_000 } : {}),
      ...extra,
    };
  });
}

const SCRIPT = (title: string, phases: string[]) =>
  [
    `export const meta = { title: ${JSON.stringify(title)}, phases: ${JSON.stringify(phases)} };`,
    '',
    `phase(${JSON.stringify(phases[0])});`,
    'const pages = await sh("ls site/pages");',
    'const audits = await parallel(pages.map((page) => agent(`Audit ${page}`, { label: page })));',
    phases[1] ? `phase(${JSON.stringify(phases[1])});` : '',
    'const fixes = await agent("Merge the findings into one fix list", { structured: true });',
    'log(`Found ${fixes.length} fixes`);',
    'return fixes;',
  ].join('\n');

function run(meta: Json, t0: number): Json {
  return { runId: `wfr_${String(meta.title).toLowerCase().replace(/[^a-z]+/g, '_').slice(0, 24)}`, startedAt: t0, ...meta };
}

const PAGES = ['Home', 'Pricing', 'Enterprise', 'Docs index', 'Changelog', 'Careers', 'Security', 'Customers', 'Integrations', 'Blog index', 'About', 'Contact'];

// ─── Workflow runs ───────────────────────────────────────────────────────────

export function workflowTurns(b: WorkflowAuditBuilder): Array<{ info: { id: string }; parts: unknown[] }> {
  const out: Array<{ info: { id: string }; parts: unknown[] }> = [];
  const phases3 = ['Audit pages', 'Merge findings', 'Open the fix PR'];

  // 1. Approval asked, then declined: answer in chat.
  {
    const u = b.textUser('Run a workflow that rewrites every help article.');
    out.push(u, b.assistant(u.info.id, (id) => [
      b.stepStart(id),
      b.tool(id, 'workflow', { code: SCRIPT('Rewrite 84 help articles', ['Rewrite', 'Review']) }, {
        output: 'The person declined the workflow and asked to discuss it in chat.',
        title: 'Rewrite 84 help articles',
        metadata: run({ title: 'Rewrite 84 help articles', status: 'stopped', phases: [{ title: 'Rewrite', status: 'pending' }, { title: 'Review', status: 'pending' }], agents: [], declined: 'chat', approvalWaitMs: 48_000, maxAgents: 84 }, b.now()),
      }, 48_000),
      b.text(id, 'You chose to talk it through first. 84 agents is a lot: I suggest a pilot on the 10 most-read articles.'),
      b.stepFinish(id),
    ]));
  }

  // 2. Done: 12 agents over three phases, with summaries, logs, a structured merge.
  {
    const u = b.textUser('Audit all 12 marketing pages for broken links, slow images and copy errors, then open one PR with the fixes.');
    const t0 = b.now();
    const specs: AgentSpec[] = [
      ...PAGES.map((p, i): AgentSpec => [p, 'Audit pages', 'done', { summary: `${(i * 7) % 5} broken links, ${(i * 3) % 4} images over 300 KB, ${(i + 1) % 3} copy errors.` }]),
      ['Merge the findings into one fix list', 'Merge findings', 'done', { structured: true, summary: '31 fixes across 12 pages, sorted by traffic.' }],
      ['Open the fix PR', 'Open the fix PR', 'done', { agent: 'engineer', summary: 'Opened PR #482: 31 fixes, 12 files.' }],
    ];
    out.push(u, b.assistant(u.info.id, (id) => [
      b.stepStart(id),
      b.reasoning(id, '**Fanning out.** One agent per page in parallel, then a single merge so the PR has one fix list.'),
      b.tool(id, 'workflow', { code: SCRIPT('Audit 12 marketing pages', phases3) }, {
        output: JSON.stringify({ fixes: 31, pr: 482 }),
        title: 'Audit 12 marketing pages',
        metadata: run({
          title: 'Audit 12 marketing pages', status: 'done', endedAt: t0 + 412_000, maxAgents: 20,
          phases: phases3.map((title) => ({ title, status: 'done' })),
          agents: agents(specs, t0),
          logs: ['Found 12 pages', 'Audits done: 12 of 12', 'Found 31 fixes', 'Opened PR #482'],
        }, t0),
      }, 412_000),
      b.text(id, 'Done. **31 fixes** across 12 pages are in PR #482. Pricing and Enterprise had the most broken links.'),
      b.stepFinish(id),
    ]));
  }

  // 3. Failed: a phase failed, two agents failed (one on its second attempt).
  {
    const u = b.textUser('Translate the docs into German, French and Japanese.');
    const t0 = b.now();
    const ph = ['Translate', 'Check terminology', 'Publish'];
    const specs: AgentSpec[] = [
      ['German', 'Translate', 'done', { summary: '214 pages translated.' }],
      ['French', 'Translate', 'failed', { attempt: 2, summary: 'The model returned invalid Markdown twice on api-reference.md.' }],
      ['Japanese', 'Translate', 'done', { summary: '214 pages translated.' }],
      ['Check German terminology', 'Check terminology', 'done', { summary: '12 terms aligned with the glossary.' }],
      ['Check Japanese terminology', 'Check terminology', 'failed', { summary: 'The glossary file is missing for ja.' }],
    ];
    out.push(u, b.assistant(u.info.id, (id) => [
      b.stepStart(id),
      b.tool(id, 'workflow', { code: SCRIPT('Translate the docs', ph) }, {
        output: 'Workflow failed: 2 agents failed.',
        title: 'Translate the docs',
        metadata: run({
          title: 'Translate the docs', status: 'failed', endedAt: t0 + 655_000, error: 'Check terminology failed: 2 agents failed.',
          phases: [{ title: 'Translate', status: 'done' }, { title: 'Check terminology', status: 'failed' }, { title: 'Publish', status: 'pending' }],
          agents: agents(specs, t0, 'translator'),
          logs: ['Translating 214 pages into 3 languages', 'French failed: retrying', 'French failed again', 'Japanese glossary missing'],
        }, t0),
      }, 655_000),
      b.text(id, 'German and Japanese are translated. **French failed twice** on `api-reference.md`, and the Japanese glossary is missing, so nothing was published.'),
      b.stepFinish(id),
    ]));
  }

  // 4. Stopped by the person mid-run.
  {
    const u = b.textUser('Find leads in the 40 conference attendee lists.');
    const t0 = b.now();
    const specs: AgentSpec[] = Array.from({ length: 9 }, (_, i): AgentSpec => [
      `Attendee list ${i + 1}`,
      'Research',
      i < 4 ? 'done' : 'stopped',
      i < 4 ? { summary: `${3 + i} qualified leads.` } : { stoppedBy: 'person' },
    ]);
    out.push(u, b.assistant(u.info.id, (id) => [
      b.stepStart(id),
      b.tool(id, 'workflow', { code: SCRIPT('Find conference leads', ['Research', 'Score']) }, {
        output: 'The person stopped the workflow.',
        title: 'Find conference leads',
        metadata: run({
          title: 'Find conference leads', status: 'stopped', endedAt: t0 + 190_000, maxAgents: 40,
          phases: [{ title: 'Research', status: 'stopped' }, { title: 'Score', status: 'pending' }],
          agents: agents(specs, t0, 'researcher'),
          logs: ['Started 9 of 40 lists', 'Stopped by the person'],
        }, t0),
      }, 190_000),
      b.text(id, 'Stopped after 4 lists: **18 qualified leads** so far. I can resume from list 5.'),
      b.stepFinish(id),
    ]));
  }

  // 5. Resumed run: the first agents come from cache.
  {
    const u = b.textUser('Resume the leads workflow.');
    const t0 = b.now();
    const specs: AgentSpec[] = Array.from({ length: 10 }, (_, i): AgentSpec => [
      `Attendee list ${i + 1}`,
      i < 9 ? 'Research' : 'Score',
      'done',
      i < 4 ? { cached: true, summary: `${3 + i} qualified leads.` } : { summary: i < 9 ? `${2 + (i % 4)} qualified leads.` : 'Scored 41 leads; 12 above 80.' },
    ]);
    out.push(u, b.assistant(u.info.id, (id) => [
      b.stepStart(id),
      b.tool(id, 'workflow', { resume: 'wfr_find_conference_leads' }, {
        output: JSON.stringify({ leads: 41, hot: 12 }),
        title: 'Find conference leads',
        metadata: run({
          title: 'Find conference leads', status: 'done', endedAt: t0 + 240_000, resumedFrom: 'wfr_find_conference_leads',
          phases: [{ title: 'Research', status: 'done' }, { title: 'Score', status: 'done' }],
          agents: agents(specs, t0, 'researcher'),
          logs: ['Resumed: 4 agents from cache', 'Research done', 'Scored 41 leads'],
        }, t0),
      }, 240_000),
      b.text(id, 'Resumed from list 5. **41 leads**, 12 of them score above 80.'),
      b.stepFinish(id),
    ]));
  }

  // 6. A saved workflow, run by name, with a paused moment captured.
  {
    const u = b.textUser('Run the weekly report workflow.');
    const t0 = b.now();
    const specs: AgentSpec[] = [
      ['Revenue numbers', 'Collect', 'done', { summary: 'MRR and churn for the week.' }],
      ['Support themes', 'Collect', 'done', { summary: 'Top 5 ticket themes.' }],
      ['Product usage', 'Collect', 'done', { summary: 'Weekly active projects and sessions.' }],
      ['Write the report', 'Write', 'done', { agent: 'writer', summary: 'Posted to #team and emailed 14 people.' }],
    ];
    out.push(u, b.assistant(u.info.id, (id) => [
      b.stepStart(id),
      b.tool(id, 'workflow', { name: 'weekly-report' }, {
        output: 'Posted the weekly report.',
        title: 'Weekly report',
        metadata: run({
          title: 'Weekly report', name: 'weekly-report', status: 'done', endedAt: t0 + 180_000,
          phases: [{ title: 'Collect', status: 'done' }, { title: 'Write', status: 'done' }],
          agents: agents(specs, t0), logs: ['Collected 3 sources', 'Report posted'],
        }, t0),
      }, 180_000),
      b.text(id, 'The weekly report is posted to #team and sent by email.'),
      b.stepFinish(id),
    ]));
  }

  // 7. A large run (over 25 agents), mixed states, then a background run in its own session.
  {
    const u = b.textUser('Check every one of our 48 integrations against its latest API docs.');
    const t0 = b.now();
    const names = ['Slack', 'GitHub', 'Linear', 'Notion', 'Gmail', 'Google Drive', 'HubSpot', 'Salesforce', 'Stripe', 'Jira', 'Asana', 'Figma'];
    const specs: AgentSpec[] = Array.from({ length: 48 }, (_, i): AgentSpec => {
      const label = `${names[i % names.length]}${i >= names.length ? ` (${Math.floor(i / names.length) + 1})` : ''}`;
      const status: AgentStatus = i % 11 === 5 ? 'failed' : 'done';
      return [label, i < 44 ? 'Check' : 'Report', status, status === 'failed' ? { summary: 'The docs site answered 403.' } : { summary: i % 3 ? 'No changes.' : '1 deprecated endpoint.' }];
    });
    out.push(u, b.assistant(u.info.id, (id) => [
      b.stepStart(id),
      b.tool(id, 'workflow', { code: SCRIPT('Check 48 integrations', ['Check', 'Report']) }, {
        output: JSON.stringify({ deprecated: 15, failed: 4 }),
        title: 'Check 48 integrations',
        metadata: run({
          title: 'Check 48 integrations', status: 'done', large: true, maxAgents: 48, endedAt: t0 + 980_000,
          phases: [{ title: 'Check', status: 'done' }, { title: 'Report', status: 'done' }],
          agents: agents(specs, t0, 'integrations'),
          logs: ['48 integrations', '44 checked', '4 docs sites refused', '15 deprecated endpoints'],
        }, t0),
      }, 980_000),
      b.tool(id, 'workflow', { code: SCRIPT('Fix the 15 deprecated endpoints', ['Fix', 'Test']), background: true }, {
        output: JSON.stringify({ status: 'started', runnerSessionId: 'ses_AuditRunnerBackground' }),
        title: 'Fix the 15 deprecated endpoints',
        metadata: run({
          title: 'Fix the 15 deprecated endpoints', status: 'started', runnerSessionId: 'ses_AuditRunnerBackground',
          phases: [{ title: 'Fix', status: 'running' }, { title: 'Test', status: 'pending' }], agents: [],
        }, b.now()),
      }, 1_200),
      b.text(id, '**15 endpoints** are deprecated and 4 docs sites refused the check. The fixes run in the background; this session stays free.'),
      b.stepFinish(id),
    ]));
  }

  // 8. A workflow that failed to start (tool error).
  {
    const u = b.textUser('Run the migration workflow on prod.');
    out.push(u, b.assistant(u.info.id, (id) => [
      b.stepStart(id),
      b.tool(id, 'workflow', { name: 'db-migration' }, { error: 'Workflow "db-migration" is not saved in this project.' }, 300),
      b.text(id, 'There is no saved workflow named `db-migration` in this project.'),
      b.stepFinish(id),
    ]));
  }
  return out;
}

// ─── Kortix platform tools ───────────────────────────────────────────────────

type Card = { title: string; subtitle?: string; status: 'done' | 'running' | 'needs_you' | 'denied' | 'error'; rows?: Json[]; changes?: Json[]; links?: Json[] };

function result(tool: string, action: string, card: Card, extra: Json = {}): string {
  return JSON.stringify({ ok: card.status !== 'error' && card.status !== 'denied', tool, action, card: { rows: [], changes: [], links: [], ...card }, ...extra });
}

const PLATFORM_CALLS: Array<{ prompt: string; calls: Array<[tool: string, input: Json, output: string]>; reply: string }> = [
  {
    prompt: 'Which agents do we have, and start Research on the competitor scan.',
    calls: [
      ['kortix_agents', { action: 'list' }, result('kortix_agents', 'list', { title: '5 agents', status: 'done', rows: [
        { title: 'My Kortix', detail: 'Your agent in this workspace', badge: 'Default' },
        { title: 'Research', detail: 'Web research and reports', badge: '3 connectors' },
        { title: 'Engineer', detail: 'Code changes and PRs', badge: 'GitHub' },
        { title: 'Writer', detail: 'Docs, posts and emails' },
        { title: 'Support', detail: 'Answers tickets in Intercom', badge: 'Paused' },
      ] })],
      ['kortix_sessions', { action: 'start', agent: 'Research', prompt: 'Scan the top 5 competitors' }, result('kortix_sessions', 'start', { title: 'Research is working', subtitle: 'Scan the top 5 competitors', status: 'running', rows: [{ title: 'Competitor scan', detail: 'Started just now' }] })],
      ['kortix_agents', { action: 'update', agent: 'Support', instructions: '…' }, result('kortix_agents', 'update', { title: 'Updated Support', status: 'done', changes: [
        { field: 'Model', before: 'codex/gpt-6.1-mini', after: 'codex/gpt-6.1-sol' },
        { field: 'Status', before: 'Paused', after: 'Active' },
        { field: 'Connector', before: null, after: 'Intercom' },
      ] })],
    ],
    reply: 'Research is scanning competitors, and Support is active again on the larger model.',
  },
  {
    prompt: 'Every weekday at 9, have Writer post the standup summary. Connect Slack if needed.',
    calls: [
      ['kortix_connectors', { action: 'connect', app: 'slack' }, result('kortix_connectors', 'connect', { title: 'Connect Slack', subtitle: 'Sign in to let agents post to Slack', status: 'needs_you', links: [{ label: 'Connect Slack', href: 'https://slack.com/oauth/v2/authorize' }] })],
      ['kortix_schedules', { action: 'create', agent: 'Writer', cron: '0 9 * * 1-5' }, result('kortix_schedules', 'create', { title: 'Standup summary', subtitle: 'Weekdays at 09:00', status: 'done', changes: [
        { field: 'Agent', before: null, after: 'Writer' },
        { field: 'When', before: null, after: 'Mon–Fri, 09:00 UTC' },
        { field: 'Posts to', before: null, after: '#standup' },
      ] })],
      ['kortix_schedules', { action: 'list' }, result('kortix_schedules', 'list', { title: '3 schedules', status: 'done', rows: [
        { title: 'Standup summary', detail: 'Weekdays 09:00', badge: 'Writer' },
        { title: 'Weekly report', detail: 'Mondays 08:00', badge: 'My Kortix' },
        { title: 'Inbox triage', detail: 'Every hour', badge: 'Paused' },
      ] })],
    ],
    reply: 'The standup summary runs weekdays at 09:00. Sign in to Slack with the button above so Writer can post.',
  },
  {
    prompt: 'Invite Sam to the workspace and give Engineer access to our AWS keys.',
    calls: [
      ['kortix_people', { action: 'invite', email: 'sam@example.com', role: 'member' }, result('kortix_people', 'invite', { title: 'Invited sam@example.com', subtitle: 'Member', status: 'done' })],
      ['kortix_access', { action: 'grant', agent: 'Engineer', secrets: ['AWS_ACCESS_KEY_ID'] }, result('kortix_access', 'grant', { title: 'Engineer cannot get AWS keys', status: 'denied' }, {
        error: { kind: 'denied', message: 'Only a workspace manager can share secrets with an agent.', grantors: [{ name: 'Alex', role: 'Owner' }, { name: 'Priya', role: 'Manager' }] },
      })],
    ],
    reply: 'Sam is invited. Sharing the AWS keys needs a workspace manager: ask Alex or Priya.',
  },
  {
    prompt: 'How much have we used this month, what is waiting for review, and what do you remember about our brand?',
    calls: [
      ['kortix_usage', { action: 'summary', period: 'month' }, result('kortix_usage', 'summary', { title: 'December usage', subtitle: '$184.20 of $500', status: 'done', rows: [
        { title: 'Research', detail: '$92.10', badge: '50%' },
        { title: 'Engineer', detail: '$61.40', badge: '33%' },
        { title: 'My Kortix', detail: '$30.70', badge: '17%' },
      ] })],
      ['kortix_change_requests', { action: 'list' }, result('kortix_change_requests', 'list', { title: '2 changes need review', status: 'needs_you', rows: [
        { title: 'Update the pricing page copy', detail: 'Writer · 2 files', badge: 'Needs review' },
        { title: 'Add the Intercom connector to Support', detail: 'My Kortix · config', badge: 'Needs review' },
      ] })],
      ['kortix_memory', { action: 'search', query: 'brand' }, result('kortix_memory', 'search', { title: '3 memories', status: 'done', rows: [
        { title: 'Voice: plain, short sentences, no hype' },
        { title: 'Never use the word "revolutionary"' },
        { title: 'Primary color is Kortix blue' },
      ] })],
      ['kortix_usage', { action: 'export' }, result('kortix_usage', 'export', { title: 'Could not export usage', status: 'error' }, { error: { kind: 'failed', message: 'The billing service did not answer.', grantors: [] } })],
    ],
    reply: '**$184.20** used of $500 this month. Two changes wait for your review. The usage export failed; I can try again.',
  },
];

export function platformToolTurns(b: WorkflowAuditBuilder): Array<{ info: { id: string }; parts: unknown[] }> {
  const out: Array<{ info: { id: string }; parts: unknown[] }> = [];
  for (const { prompt, calls, reply } of PLATFORM_CALLS) {
    const u = b.textUser(prompt);
    out.push(u, b.assistant(u.info.id, (id) => [
      b.stepStart(id),
      ...calls.map(([tool, input, output]) => b.tool(id, tool, input, { output, title: (JSON.parse(output) as { card: { title: string } }).card.title })),
      b.text(id, reply),
      b.stepFinish(id),
    ]));
  }
  return out;
}
