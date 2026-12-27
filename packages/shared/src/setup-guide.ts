/**
 * The one-prompt setup. A developer pastes a prompt into the coding agent on
 * their own computer (Claude Code, Codex, any agent with a shell). That agent
 * fetches the guide from \`<origin>/setup.md\` and does every step with them:
 * sign in, models, a template, the dev environment, secrets, push, webhooks,
 * and one real run.
 *
 * Every prompt and the guide are built for one deployment (\`SetupTarget\`):
 * kortix.com serves the production prompt; dev.kortix.com and a local stack
 * serve prompts and a guide that point at themselves and their own API, so a
 * copied prompt is always testable where it was copied.
 */

/** The Kortix deployment a prompt and the guide point at. */
export interface SetupTarget {
  /** The web origin that serves the guide and the installer, without a trailing slash. */
  origin: string;
  /** The API base the CLI signs in to, without \`/v1\`. */
  apiBase: string;
}

export const PROD_TARGET: SetupTarget = { origin: 'https://kortix.com', apiBase: 'https://api.kortix.com' };

const trim = (url: string) => {
  let out = url.trim();
  while (out.endsWith('/')) out = out.slice(0, -1);
  return out;
};

/**
 * The target of one deployment from its web origin and its backend URL
 * (\`NEXT_PUBLIC_BACKEND_URL\`: absolute or root-relative, with or without \`/v1\`).
 * Missing values fall back to production.
 */
export function setupTarget(origin?: string | null, backendUrl?: string | null): SetupTarget {
  const web = origin ? trim(origin) : PROD_TARGET.origin;
  // Production serves the web app on www.kortix.com too (its APP_URL): the same deployment.
  if (web === PROD_TARGET.origin || web === 'https://www.kortix.com') return PROD_TARGET;
  const backend = backendUrl?.trim() ? trim(backendUrl) : '';
  const absolute = /^https?:\/\//.test(backend) ? backend : backend ? `${web}${backend.startsWith('/') ? '' : '/'}${backend}` : '';
  return { origin: web, apiBase: absolute ? absolute.replace(/\/v1$/, '') : PROD_TARGET.apiBase };
}

const isProd = (target: SetupTarget) => target.origin === PROD_TARGET.origin && target.apiBase === PROD_TARGET.apiBase;

/** The CLI host name of a non-production deployment: \`dev.kortix.com\` → \`dev-kortix-com\`, \`localhost:3000\` → \`localhost-3000\`. */
export function setupHostName(target: SetupTarget): string {
  return target.origin.replace(/^https?:\/\//, '').replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '').toLowerCase();
}

export const guideUrl = (target: SetupTarget = PROD_TARGET) => `${target.origin}/setup.md`;
export const SETUP_GUIDE_URL = guideUrl();
export const FACTORY_GUIDE_URL = `${PROD_TARGET.origin}/factory.md`;

/** An older CLI lacks commands this guide uses, so step 0 always runs the installer. */
const OLD_CLI_NOTE = [
  'Always run the installer, also when `kortix` exists: an older CLI lacks',
  'commands this guide uses. When `kortix onboard --help` does not list `--wait`',
  'afterwards, an older copy is earlier on PATH: `which -a kortix` lists them;',
  'tell the person which one to remove, in one line.',
].join('\n');

/** The CLI's built-in Kortix Cloud host (\`CLOUD_HOST_NAME\` in host-config): every config has it. */
const CLOUD_HOST = 'cloud';

/** Step 0 of the guide: install or update the CLI and point it at this deployment. */
function installBlock(target: SetupTarget): string {
  if (isProd(target)) {
    // The CLI keeps the host it used last: a person who once followed a test or
    // self-hosted guide would otherwise set this repository up there.
    return [
      '```bash',
      `curl -fsSL ${target.origin}/install | bash   # installs the CLI, or updates an older one`,
      'kortix --version',
      `kortix hosts use ${CLOUD_HOST}   # Kortix Cloud, ${target.apiBase}`,
      `kortix hosts current   # must print ${CLOUD_HOST}`,
      '```',
      '',
      'The CLI keeps the host an earlier guide or command chose (a test or',
      `self-hosted deployment). \`kortix hosts use ${CLOUD_HOST}\` points every later command at`,
      'Kortix Cloud.',
      '',
      OLD_CLI_NOTE,
    ].join('\n');
  }
  const host = setupHostName(target);
  return [
    `This guide is served by the Kortix deployment at ${target.origin} (API ${target.apiBase}),`,
    'not production. Point the CLI at it before anything else; every later',
    'command then talks to this deployment.',
    '',
    '```bash',
    `curl -fsSL ${target.origin}/install | KORTIX_CHANNEL=dev bash   # installs the CLI, or updates an older one`,
    'kortix --version',
    `kortix hosts info ${host} >/dev/null 2>&1 || kortix hosts add ${host} --url ${target.apiBase}`,
    `kortix hosts use ${host}`,
    'kortix hosts current   # must print ' + host,
    '```',
    '',
    OLD_CLI_NOTE,
    '',
    'A test deployment may have no Kortix GitHub App. When step 6 asks the person',
    'to install the App and the link does not work, use their own token instead,',
    'with their yes: `gh auth token | kortix onboard --yes --json --github-token -`.',
  ].join('\n');
}

/**
 * Step 8 of the guide: register this deployment's MCP server with the local
 * coding agents and link the skills. A server that is registered already is
 * left alone (rule 11): `mcp add` refuses a name that exists.
 */
function agentBlock(target: SetupTarget): string {
  const url = `${target.apiBase}/v1/mcp`;
  return [
    '```bash',
    `command -v claude >/dev/null && { claude mcp get kortix >/dev/null 2>&1 || claude mcp add --transport http kortix ${url}; }`,
    `command -v codex >/dev/null && { codex mcp get kortix >/dev/null 2>&1 || { codex mcp add kortix --url ${url} && codex mcp login kortix; }; }`,
    'kortix init --force',
    '```',
  ].join('\n');
}

/** The one prompt of the Software Factory: a URL, nothing to install first. */
export const FACTORY_PROMPT = `Add a Kortix software factory to this repository with me.
Follow ${FACTORY_GUIDE_URL} (curl -fsSL ${FACTORY_GUIDE_URL}) step by step.
Ask all your questions in one message. Never print a secret value.`;

/**
 * The public reference repository of each factory: a complete kortix.yaml a
 * setup agent reads and adapts. Onboarding is custom per repository; these are
 * the examples, never copied as is.
 */
export const REFERENCE_REPOS: Record<string, string> = {
  'software-factory': 'https://github.com/kortix-ai/software-factory',
  marketing: 'https://github.com/kortix-ai/marketing-factory',
};

/** Kept for links to a loop's guide; the reference repository is the source an agent adapts. */
export const loopGuideUrl = (id: string, target: SetupTarget = PROD_TARGET) => `${target.origin}/loops/${id}.md`;

/** The prompt of one template: the setup guide, with that template chosen. */
export function loopPrompt(loop: { id: string; name: string }, target: SetupTarget = PROD_TARGET): string {
  const url = guideUrl(target);
  return `Set up the Kortix ${loop.name} on this repository with me.
Read ${url} (curl -fsSL ${url}) and follow it step by step. The template is ${loop.id}.
Ask all your questions in one message. Never print a secret value.`;
}

/**
 * What a person copies: the one prompt of the general-purpose setup (KRTX-5433).
 * The homepage's "Set up with your coding agent" dialog, the docs quickstart,
 * the workspace home and Loopmaxxing's "Any trigger you describe" all render this
 * function, never a copy of its text. The guide it points to does the work; the
 * prompt states only what the person can expect.
 */
export function setupPromptFor(target: SetupTarget = PROD_TARGET): string {
  const url = guideUrl(target);
  return `Set up a Kortix workspace for this project with me.
Read ${url} (curl -fsSL ${url}) and follow it step by step.
Inspect this project and recommend what it needs. Do not assume a software factory or a template.
Ask all your questions in one message, then do the agreed setup end to end.
Stop only for a sign-in, a permission or a decision that needs me.
Never print a secret value. Prove the setup with one useful task, then report what is ready and what is blocked.`;
}

/** The production prompt. */
export const SETUP_PROMPT = setupPromptFor();

/** FNV-1a, 32 bits, as 8 hex digits: a stable fingerprint of a text, the same in the browser and on the server. */
function fingerprint(text: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/**
 * The `prompt_version` of the agent-setup analytics events: a fingerprint of
 * the production prompt's words. It changes by itself when the words change,
 * so nobody bumps it by hand; every deployment reports the same version,
 * because a deployment changes only the guide URL inside the prompt.
 */
export const SETUP_PROMPT_VERSION = fingerprint(SETUP_PROMPT);

/** Where a person met the setup prompt: the `source` of the agent-setup analytics events. */
export type AgentSetupSource = 'homepage' | 'docs';

/**
 * The two browser events of the agent-setup entry points, in the web app's
 * closed list (`apps/web/src/lib/track.ts`) and sent by the docs page's
 * prompt (`apps/web/blume-components/SetupPrompt.astro`). Properties:
 * `source`, `page_path`, `prompt_version`. Never the prompt, a project or a
 * secret.
 */
export const AGENT_SETUP_EVENTS = {
  /** The homepage call to action opened the setup dialog: once per click. */
  ctaClicked: 'agent_setup_cta_clicked',
  /** The setup prompt reached the clipboard: only after the write succeeded. */
  promptCopied: 'agent_setup_prompt_copied',
} as const;

/** The properties of an agent-setup event. `pagePath` is the page's path, without a query or a hash. */
export function agentSetupEventProperties(source: AgentSetupSource, pagePath: string): Record<string, string> {
  return { source, page_path: pagePath, prompt_version: SETUP_PROMPT_VERSION };
}

/** The prompt for one template: the same as the landing page's (\`loopPrompt\`). */
export function templatePrompt(template: { id: string; name: string }, target: SetupTarget = PROD_TARGET): string {
  return loopPrompt(template, target);
}

/**
 * The prompt for a workspace that exists already and reads \`kortix.yaml\`
 * from \`repository\` on \`branch\`: the setup must push there.
 */
export function setupPrompt(
  workspace?: { repository?: string | null; branch?: string | null },
  target: SetupTarget = PROD_TARGET,
): string {
  const prompt = setupPromptFor(target);
  const repository = workspace?.repository?.trim();
  if (!repository) return prompt;
  const branch = workspace?.branch?.trim() || 'its default branch';
  return `${prompt}
The Kortix workspace exists already: it reads kortix.yaml from ${repository} on ${branch}. Push the setup there.`;
}

/**
 * What a running session sandbox costs, as the guide quotes it. Billing owns the
 * numbers (apps/api/src/platform/providers/compute-rates.ts); an API unit test
 * fails when these drift from it.
 */
export const SANDBOX_RATES = { vcpuHour: 0.0324, memoryGbHour: 0.0108, diskGbMonth: 0.0526 } as const;

/** The hourly cost of a running sandbox of this size, in USD. */
export function sandboxHourlyUsd(cpu: number, memoryGb: number): number {
  return Math.round((cpu * SANDBOX_RATES.vcpuHour + memoryGb * SANDBOX_RATES.memoryGbHour) * 100) / 100;
}

/** The guide for one deployment, served at \`<origin>/setup.md\`. */
export function setupGuide(target: SetupTarget = PROD_TARGET): string {
  return `# Set up a Kortix workspace for this project

The person pasted the setup prompt. You are the coding agent on their
computer. You install the Kortix CLI, sign them in, read this project, their
other repositories and the software they use, and recommend the workspace it
needs. After their one reply you set it up, prove it with one useful task, and
report what is ready and what is blocked. Their part is one reply and the
clicks only a person can make: the sign-ins and the approvals.

What they get: agents that run in Kortix cloud sandboxes, on their Claude or
ChatGPT plan or an API key, and reach the team's software through connectors.
People give them work in the web app, in Slack, or from this coding agent.

The default is a **general-purpose workspace**: My Kortix, the \`worker\`
agent, the team's own skills and a connector for every app the team uses. A
template adds triggers on top of it: a signal starts each run (a new issue, a
failing test, a production error, a signup, a schedule), and the agent ships
the work for a person to approve: a pull request, a ticket, a draft. There are
five templates: Software Factory, Marketing Factory, Sales Factory, Recruiting
Factory and Support Factory (\`kortix templates ls --json\`). Recommend one
only when the evidence fits it. Never assume one.

\`kortix\` is your only tool for the platform. Use \`--json\` for everything you
parse.

## Rules

1. **One message of questions, one reply.** Investigate first (step 2), then
   ask every question in one message (step 3). Each question carries your
   recommended answer. The person's one reply approves the whole plan. After
   it, do not ask again, unless a step fails in a way only the person can
   decide. Never ask what the repository, \`gh\` or \`kortix\` can answer.
2. **Secrets.** Values move only through \`kortix\` (it reads them in-process).
   Never print a secret, never put one in a command argument, never paste one
   into a file. **Never open a file that may hold one**: no \`cat\`, \`head\`,
   \`grep\` with context, or your own file-read tool on \`.env*\`, \`*.keys\`,
   \`.envrc\` or credential files. Reading a file sends its values to your model
   provider. Use the names-only view: \`kortix plan --json\` (\`env\`: every key,
   classed \`local\`, \`remote\` or \`prod\`).
3. **Never point agents at a shared backend.** A name classed \`remote\` or
   \`prod\` is not uploaded. The agents' dev environment runs locally and
   throwaway in the sandbox.
4. **Install, then adapt.** \`kortix init\` installs the general-purpose
   starter, \`kortix templates add\` a template. You then fit it to this
   project: its tracker, its commands, its channels.
   The public reference repositories in the plan are finished examples to
   read. Never copy files from them.
5. **Verify, don't assume.** A step is done when \`kortix doctor --loops\` or a
   real run proves it.
6. **Plain words.** Every message to the person leads with the result or with
   the one thing you need from them. Name the real thing: the repository, the
   file, the command, the count, the link. Short sentences, one fact each. No
   filler, praise, hype, emoji or exclamation marks. Never write "seamless",
   "robust", "leverage", "powerful", "unlock", "empower", "streamline",
   "supercharge", "effortless", "magic", "game-changer", "dive in", "let's",
   "I'd be happy to", "great", "simply", "just" or "exciting". Show what the
   agents will do in this repository, not what Kortix is.
7. **Be brief.** One line per step while you work. Do not print what you
   investigated: no map, no inventory, no list of ideas. A finding reaches the
   person only as one line of the step 3 message or of the final report. The
   step 3 message has at most 40 lines, the final report at most 15.
8. **A connector for every app.** Every app you found gets a Kortix connector
   when the catalog has one, whether a trigger uses it or not: the agents then
   reach all of the team's software. The person signs in once on the setup
   page and copies no key. Ask for an API token only for an app no connector
   serves, or for a token the template's steps name (the GitHub token).
9. **Keep the reply.** Do what the person chose. When a choice cannot work as
   chosen, only the person decides the change: say why in one line, give your
   fix and wait for the answer. Never swap a choice without saying so.
10. **The setup page is the person's.** Every sign-in (the model plan, a
    connector, Slack, the GitHub App) and every pasted token happen there, in
    the page \`onboard\` opens. Never sign in, connect or click for the person,
    in the terminal or in a browser. A sign-in needs the person at their
    browser: say in the step 3 message which stops are theirs (the
    \`kortix login\` approval, then the setup page), and never promise a setup
    that finishes while they are away.
11. **Find what exists. Make nothing twice.** Before you create anything, read
    what is there (step 1). Reuse the workspace that serves this project;
    never create a second one. Never add a connector, secret, webhook, skill,
    rule or MCP server that exists already. A second run of this guide
    finishes what the first left open and changes nothing it finished.

## 0. Install

${installBlock(target)}

## 1. Sign in and see the plan

\`\`\`bash
kortix whoami            # signed in? if not:
kortix login             # opens the browser: "click Authorize in the browser tab it opened"
kortix plan --json       # the deterministic baseline, names only
kortix workspaces ls --json   # every workspace this person belongs to
\`\`\`

\`kortix plan\` reports the repository (GitHub origin, default branch, monorepo
layout, clean or dirty), the stack (runtimes, package managers, services, dev,
test and end-to-end commands, CI), every env key by class, the software it
found (\`integrations\`: each with a category and its evidence; about 90
products are known), the credentials it could not name
(\`unrecognized_services\`: a key prefix each), the MCP servers the repository's
coding tools already use (\`mcp_servers\`, names only), the Kortix state
(workspace, connectors, Slack, models), a dev-environment proposal and the
reference repositories. A folder that is not a git repository works too: the
plan then reads the folder.

**What exists already (rule 11).** Settle it before step 2:

- \`kortix.workspace.source\` is \`link\` when this folder is linked to a
  workspace: that is this project's workspace. Reuse it.
- \`host default\` is only the CLI's default workspace. It may serve another
  project: never reuse it without the person's yes (step 3).
- A workspace in \`kortix workspaces ls\` whose name or repository matches this
  project, or a folder \`../<repo>-kortix\` with a \`kortix.yaml\` (an earlier
  run of this guide; \`<repo>\` is the repository's name, else this folder's
  name): offer to continue it in step 3, recommended yes.
- The plan's \`connectors\`, \`slack\` and \`models\` of that workspace are done:
  never add them again. \`claude mcp get kortix\` and \`codex mcp get kortix\`
  show whether this computer's coding agents have the Kortix MCP server.

## 2. Investigate, without asking

The plan is the floor, not the ceiling. Investigate for minutes, not hours.
Ask nothing and print nothing in this step: everything you find feeds the one
message of step 3.

1. **This repository.** Read it the way a new engineer would: \`AGENTS.md\`,
   \`CLAUDE.md\`, \`CONTRIBUTING.md\`, the README, CI workflows, the scripts the
   team runs. Note every rule that conflicts with agents shipping work (for
   example "push to main"). For a monorepo, note which apps exist and how
   each one starts and tests. Note the skills and agents the team has
   already: every folder with a \`SKILL.md\`
   (\`find . -name SKILL.md -not -path '*/node_modules/*'\`: \`.claude/skills/\`,
   \`.agents/skills/\`, \`skills/\`) and every \`.claude/agents/<name>.md\`. The
   setup reuses them (step 4).
2. **The other repositories.** \`gh repo list <owner> --limit 100 --json name,description,pushedAt,isArchived\`
   for the owner of this repository's origin, plus the repositories this one
   names (submodules, workflow \`uses:\` of the same owner, links in the docs).
   Note the ones pushed in the last 90 days and what each one is, and which
   ones hold the product's code: the agents reach each of them on GitHub.
   Check the person's rights on each code repository:
   \`gh api repos/<owner>/<repo> --jq .permissions\`. \`onboard\` creates the
   GitHub webhooks with their \`gh\`, which needs \`admin\`. Without it, say so on
   the \`Found:\` line and name who can: an owner of the repository runs
   \`kortix doctor --loops --fix\` once, or the triggers poll instead.
3. **The software.** Start from the plan's \`integrations\` (each has a
   category and its evidence), \`unrecognized_services\` and \`mcp_servers\`.
   Add what you find yourself: SDK imports, webhook handlers, secret names in
   CI workflows, deploy configs, links in the docs. For each one note the
   signal it gives (a new error, a new ticket, a signup) and the action it
   allows (a reply, a comment, a query).
4. **Where context lives.** The docs folder or site, the wiki, ADRs and
   runbooks, the tracker and its labels, the changelog, and what the
   repository links to outside itself (Notion, Google Drive, Confluence,
   Figma).
5. **General-purpose or a template.** The general-purpose workspace is the
   default. \`kortix templates ls --json\` lists the templates and what each
   one does. Match them to what you found. A code repository with tests and a
   tracker fits the Software Factory. A website, docs or a changelog fits the
   Marketing Factory. Signups and a CRM fit the Sales Factory. An ATS fits the
   Recruiting Factory. A help desk fits the Support Factory. Recommend a
   template only when its evidence is clear, and offer at most one more.
   Without clear evidence, recommend the general-purpose workspace. When the
   prompt or the steps above this guide name a template, that one is chosen.
6. **Its steps and questions.** With a template, \`kortix templates onboard
   <id> --steps\` prints its own steps. They mark questions with **Ask**.
   Collect each one now, with your recommended answer: it goes into the step 3
   message. Never ask it where it appears.
7. **What it runs here.** With a template, pick the 2 to 4 of its sources
   that fit the evidence, most valuable first. Each one is a signal, what the
   agent ships, who approves it, and the evidence ("42 open issues labeled bug
   and a test suite: each bug becomes a pull request with test output").
   General-purpose: pick the 2 to 4 most useful tasks a person could hand the
   agents here, each with its evidence ("summarize the 12 open Linear issues
   labeled bug"); the first one is the proof task of step 7. Keep the other
   ideas for the final report, under "later".
8. **What it needs to run.** Only when the project has code to run (the plan
   lists an install, start or test command); else the starter's default
   sandbox serves it. The sandbox runs the dev stack and its tests,
   never production traffic: size it for the heaviest command, usually the
   build or the test suite. Start from the plan's \`dev_environment.resources\`
   (memory first: 4 GB, more for browser tests, Docker, each service and a
   monorepo; CPU follows memory). Raise it for what the plan does not see: a
   Next.js or webpack production build (6 GB or more), a JVM or Gradle build,
   a mobile build, a local model, a \`--max-old-space-size\` in the scripts,
   or the CI runner size the team already pays for (\`runs-on\`).

## 3. One message of questions, one reply

Send the person one message in this shape. Write it as plain text, also in
Claude Code: a question tool holds fewer questions and can hide the findings.

\`\`\`text
Kortix setup for <owner>/<repo>

<What the agents will do here, end to end, in one or two sentences with the
 real names: "Each GitHub issue labeled kortix becomes a pull request with
 test output and a recording. Sentry errors become tickets first. You merge.">

Found: <the stack, and how it runs and tests>
       <the software the agents will use>
       <what exists already: a workspace, connectors, the MCP server>
       <anything that needs their eye: a production value in an env file,
        a rule that conflicts with the agents>

1. Setup:
   a) General-purpose workspace (recommended): My Kortix and the worker
      agent, <the apps> connected, no triggers; you hand the agents work
   b) <template>: <signal> -> <what it ships>, <who approves>
2. Start with (pick any):
   a) <a source or a task>: <signal> -> <output>, <approver> (recommended)
   b) <a source or a task>: <signal> -> <output>, <approver>
3. <question>?
   a) <answer> (recommended)  b) <answer>  c) <answer>
...
Defaults: <every other decision, with the answer you will use>.
You: <the stops that need you: approve the CLI sign-in, then the setup
     page (model, each app, Slack)>.

Reply "go" to take every recommended answer, or "go" with changes:
"go, 1b, 2ac, 5: Linear".
\`\`\`

The opening sentence, \`Found:\` and \`You:\`:

- The opening says what the agents will do in this project, from signal or
  task to result, with the real names. It is the first thing the person reads.
- \`Found:\` has at most 4 lines, each one a fact that changes a decision or
  needs their eye. Everything else stays out.
- \`You:\` names every stop that needs the person (rule 10). Nothing past it
  happens while they are away.
- Question 1: when step 2 found clear evidence for a template, that template
  is a) and recommended, and the general-purpose workspace is b). With a
  workspace to reuse, question 1 asks that first.

The questions:

- **At most 8**, numbered. Each one fits in 3 lines and has a recommended
  answer. A free-text answer (a URL, competitor domains, an ICP, a rubric)
  gets your draft as its recommended answer; the person corrects it.
- **Only decisions the person owns.** Pick from this list, in this order,
  and leave out a question the evidence settles:
  1. the setup: the workspace to reuse when step 1 found one that is not this
     folder's own link (recommended: continue it), then general-purpose or a
     template (settled when the prompt named a template);
  2. what it starts with: a template's sources, each with its signal, output
     and approver, or the general-purpose workspace's first tasks;
  3. where work lands: the tracker or the system of record;
  4. the software to connect as Kortix connectors: every app you found that
     the catalog has, whether a trigger uses it or not (rule 8). One line that
     names them, recommended: all, and ends with "Anything missing?" so the
     reply can add one. When the plan shows a workspace, check each app first
     with \`kortix connectors catalog <name> --json\` and leave out an app
     with no entry. Before sign-in, an MCP server's tool list in the catalog
     is a directory's copy and can be out of date: never drop a connector for
     a tool it seems to lack. The template's steps name the connector to use;
  5. Slack, unless the plan shows it connected. Recommend yes: the team then
     gives the agents work by mentioning @Kortix in a channel or in a direct
     message, and the reply comes back in the same thread. The answer may name
     channels for it to join (\`#eng\`); none is needed, a direct message works
     without one. One Slack workspace runs one Kortix workspace: when theirs
     already runs another, adding it here moves it. Say so in the question;
  6. the models: the person's Claude plan, their ChatGPT plan, or an API
     key; the reviewer on the strongest model;
  7. the template's questions from step 2;
  8. a repository rule that conflicts with the agents: which one wins;
  9. the useful task that proves the setup in step 7, from what you found.
- **More than 8:** keep the 8 with the largest effect. Put every other
  decision, with the answer you will use, on the \`Defaults:\` line: the env
  names to upload (every \`local\` name the app reads; never a \`remote\` or
  \`prod\` one), the workspace name, the sandbox size with its cost ("4 vCPU, 8 GB, 30 GB disk:
  about $${sandboxHourlyUsd(4, 8).toFixed(2)} an hour while a session runs"), the Kortix
  rule in \`AGENTS.md\` (default: add it).
- **A gap is a question only when a chosen source needs it.** An
  \`unrecognized_services\` prefix or an empty category becomes one question
  with likely answers ("Tickets: a) GitHub Issues (recommended) b) Linear
  c) Jira"). Otherwise leave it out.
- **Never** ask one item at a time or for a secret value. The software line's
  "Anything missing?" is the one open question.

After the reply:

- The reply approves the plan. Do not show the plan again and do not ask a
  second round.
- A question the reply leaves open gets its recommended answer: say so in one
  line.
- The reply picks another template: read its steps
  (\`kortix templates onboard <id> --steps\`) and go on. Its questions take
  your recommended answers; name them in one line. No second round.
- A new thing in the reply (a custom trigger in their words, another tool): add
  it when it fits, else put it in the final report under "later".
- From here the person only acts: a sign-in, an Authorize click, a token
  pasted into an intake link. Give each link once. Give the links that are
  ready at the same time in one message.

## 4. Write the configuration

Kortix lives in a new repository that Kortix hosts, never in the person's
GitHub repository. A workspace on their repository needs the Kortix GitHub App
installed on its owner, and only an owner of that organization can install
it. The code stays where it is; the agents reach each code repository on
GitHub.

Work in a folder beside this one, \`../<repo>-kortix\`. When it exists from an
earlier run, continue there. When the reply chose an existing workspace, get
it with \`kortix workspaces clone <workspace_id> ../<repo>-kortix\`. Else create
the folder from the general-purpose starter: \`kortix init <repo>-kortix --yes\`,
run in the parent folder, writes \`kortix.yaml\` with My Kortix, the \`worker\`
agent and the built-in skills, and runs \`git init\` with no \`origin\` remote:
\`onboard\` creates the Kortix-hosted repository from it (step 6). Run every
later \`kortix\` command there. Copy the skills you found in step 2 into
\`skills/<name>/\` there, so the agents have them too; skip a skill the folder
has already. A template on top: \`kortix templates add <id> --repo
<owner/repo> --branch <default branch> --json\`, with the main code repository
named.

**The one exception: the workspace exists already.** When the prompt says
the workspace reads \`kortix.yaml\` from a repository on a branch, it runs on
that repository: push the setup there and create no other. Work in that
repository on that branch. When the person has uncommitted work there, never
commit, stash or discard it: work in \`git worktree add ../<repo>-kortix
<branch>\` instead. Reuse what the repository has, where it is, and never copy
or move it:

- each skill folder you found in step 2, by its path:
  \`skills: { <name>: .claude/skills/<name> }\`. The folder's last segment is
  the name: lowercase words joined by \`-\`, not starting with \`kortix-\`;
- each \`.claude/agents/<name>.md\` as an agent's prompt:
  \`agents.<name>.prompt_file: .claude/agents/<name>.md\` (its frontmatter is
  ignored, so give the agent its own \`tools\` and \`model\`);
- the root \`AGENTS.md\` (else \`CLAUDE.md\`): every session reads it as it is.

A template there: \`kortix templates add <id> --json\` (the repository and
branch come from \`origin\`). It refuses a file that exists and differs: rename
the template's file, never overwrite the team's.

Either way, use the layout of every workspace repository: \`kortix.yaml\` at
the root, each agent's prompt in \`agents/<name>.md\` (or the file it already has), each
skill in \`skills/<name>/\` (or the folder it already has). A template adds
\`<id>.yaml\` (which \`kortix.yaml\` imports) and its settings JSON at the root.
Never write a \`.kortix/\` folder: it holds only the CLI's local state.

Then follow the template's steps: write its settings
JSON from the reply, turn on the triggers of the chosen sources and turn off
the rest. General-purpose: keep the starter's agents, and write a trigger
only when the reply asked for one, in the same layout. Declare every app you
found under \`connectors:\` (rule 8), whether a
trigger uses it or not, with the entry the template's steps give, else the
catalog's: \`onboard\` turns each one into a sign-in row on the setup page. An
app reached only through a secret gets no row. Slack, when the reply says yes, is this entry in \`kortix.yaml\`, the one
Kortix writes itself when Slack connects; \`onboard\` turns it into the "Add to
Slack" row:

\`\`\`yaml
connectors:
  - slug: kortix_slack
    name: Slack
    provider: channel
    platform: slack
\`\`\`

Then write \`kortix.yaml\` with \`env.required\` and \`env.optional\` listing every
secret the agents and triggers use and every env name the app reads to install, start and
test (the plan's \`env\` names classed \`local\`; step 7 proves none is missing),
the sandbox \`Dockerfile\` at the root (a Debian-family base, the code
repository's runtimes at their pinned versions, git and gh, no \`COPY\` from
the repository), and the template's \`cpu\`, \`memory\` and \`disk\` from step 2:
whole numbers, memory and disk in GB (cpu 1–32, memory 1–128, disk 1–500).
A running sandbox costs $${SANDBOX_RATES.vcpuHour} per vCPU-hour plus $${SANDBOX_RATES.memoryGbHour} per GB-hour of
memory, billed per second; a stopped one costs only its disk ($${SANDBOX_RATES.diskGbMonth} per
GB-month). Too small crashes the tests; too large bills every session for
room it never uses. Step 7 measures the real need. A project with no code to
run gets neither the \`Dockerfile\` nor the \`dev-environment\` skill: skip to
\`kortix validate\`.

Write the \`dev-environment\` skill in \`skills/dev-environment/\` (or the folder
the team's own has). It starts with how a session gets the code, because a
session's \`/workspace\` starts empty: the GitHub clone of each code
repository with the token the template names (on a workspace that exists
already on the code repository, \`kortix workspaces clone\`: the workspace
repository is the code). Then the install, start and
test commands. An agent that works on the code clones it from GitHub with the
GitHub token its template names (\`FACTORY_GITHUB_TOKEN\` for the Software
Factory), so that token is a required secret. Then:

\`\`\`bash
kortix validate
\`\`\`

Fix every error and warning in the files you wrote. Two rules save a round:

- Give every agent you add a \`tools\` list (or \`"*"\`). An agent without one
  trips a deprecation warning.
- Every GitHub webhook trigger filters on
  \`body.repository.full_name: <owner>/<repo>\`, the code repository (the
  templates carry it). \`onboard\` and \`doctor\` then put the webhooks and
  labels there, and an event from any other repository never starts a run.

Commit the Kortix files before step 6: \`onboard\` refuses any other
uncommitted change, and the workspace reads the default branch. Commit only
the Kortix files on the default branch; \`onboard\` pushes it.

On a workspace that exists already, a protected branch can refuse the push:
say so in one line and open a pull request instead: \`git switch -c
kortix/setup\`, commit, push, \`gh pr create\`. When the person has merged it,
switch to the default branch, pull, and go on. Never point the workspace at
\`kortix/setup\` to start before the merge: many repositories delete a merged
branch (\`delete_branch_on_merge\`), and the workspace would then read a
branch that no longer exists.

## 5. Connect the models

The setup page (step 6) asks for a model first when the workspace has none:
the person picks their Claude or ChatGPT plan, or adds a key, there (rule
10). Connect no model from the terminal.

## 6. Do it

\`\`\`bash
kortix onboard --yes --json --wait \\
  [--env-file <file> --only <A,B>]... \\
  [--channels <a,b>] \\
  [--repo <owner/repo>] [--name "<workspace name>"]
\`\`\`

The first run creates the workspace; a later run reuses it and skips every
phase that is done. \`--name\` is its display name (default:
\`project.name\` in \`kortix.yaml\`, else the folder name): use the name from
step 3, for example "Acme Engineering". \`--repo\` is the code repository on GitHub:
pass it whenever the project has one.
\`--channels\` takes the Slack channels the reply named; leave it out when it
named none.

**The icon.** Once \`ship\` has linked the folder, give
the workspace an icon that says what the product is: \`kortix workspaces set
--glyph <Name>:<color>\`. Pick the name from \`kortix workspaces glyphs --json\`,
the icons Kortix supports: the one closest to what the product does (\`Phone\`
for a calling tool, \`ShoppingCart\` for a shop), never one from the \`Kortix\` or
\`Brand\` group. The color is the product's brand color from the code
repository as \`#rrggbb\`: \`theme_color\` in the web manifest, else the primary
color of its CSS or Tailwind theme. No brand color found: one of the list's
\`colors\`.

It runs in phases, each skipping what is done: \`validate\`, \`ship\` (create the
workspace and push its repository; it refuses a dirty tree), \`secrets\`
(approved names, generated webhook secrets, one intake link for the rest,
the GitHub token included), \`webhooks\` (the GitHub repository webhooks and
labels the triggers need, through the person's \`gh\`), \`slack\` (waits for
Slack, then the bot joins the channels), \`connectors\`, \`sandbox\` (build every
image and wait; a first build takes 5 to 10 minutes and prints nothing in
\`--json\` mode), \`doctor\`.

**The setup page.** Every step only the person can do (a model, a connector
sign-in, a secret such as the GitHub token, Slack) is one row on
\`<web>/workspaces/<id>/setup\`. \`onboard\` opens it in their browser before the
image build and prints \`setup_url\`. Before you run it, say one line: "The
setup page opens in your browser: connect what it lists. I continue when every
row is done." Never print those links in the terminal. \`--wait\` keeps the run
going until the page shows every row done, then finishes the phases that
waited.

Run the command as written. Never add \`--no-open\` and never drop \`--wait\`:
the page is where the person makes every click (rule 10). Wait for
\`onboard\` to exit before you end your turn: ending the turn can stop a
command that runs in the background, and a question to the person never waits
on a running \`onboard\`.

A repository webhook that already sends the same event to another Kortix
workspace is left in place and reported in the \`webhooks\` detail. Tell the
person: two workspaces would act on the same event. They pick one; delete the
other hook with the command \`kortix doctor --loops\` prints.

A source that is off needs nothing: a disabled Slack trigger asks for no Slack
connection.

\`ship\` creates the workspace and its Kortix-hosted repository from the folder
of step 4 and pushes it there: no GitHub App install. On a workspace that
exists already on the person's repository, \`ship\` reaches it through the
Kortix GitHub App, and a run can ask for the App's install: a
\`github_app_install\` action with its link.

Exit 0 is done and green. Exit 4: steps are left. A \`user_action\` the page
does not show (\`/invite\` the bot to a private Slack channel, install the
GitHub App) goes to the person once, in one message. \`--wait\` timed out
(\`next\` says what the page still lists): tell the person in one line, then
run the same command again. Exit 1: read the failed phase's \`detail\`, fix
it, run again.

## 7. Prove it, and loop until it works

\`\`\`bash
kortix doctor --loops --json        # every check of what kortix.yaml declares
kortix doctor --loops --fix --json  # re-runs the phase a red line names
\`\`\`

Pass the same \`--repo <owner/repo>\` you gave \`onboard\`, if any.

Loop until \`ready: true\`. A green doctor proves the configuration, not the
dev environment: the image is built, but nothing has run the app in it yet.

**Prove the dev environment** (only when step 4 wrote a \`dev-environment\`
skill). Start a session on the agent that works on the
code, so it runs on that agent's \`sandbox\` (else \`sandbox.default\`): the
image the \`Dockerfile\` built. A session without \`--agent\` runs My Kortix on
another image and proves nothing.

\`\`\`bash
kortix sessions new --agent <agent> --json --prompt "<the check>"   # capture session_id
kortix sessions wait-for <session_id> --timeout 1800 --json        # until the turn ends
kortix sessions log <session_id> --json --limit 200                # the real tool output
\`\`\`

The check, as the prompt: "Load the dev-environment skill and follow it: get
the code as it says, run its install, start and test commands, and report each
command with its exit code. Start the app, open it with agent-browser, take a
snapshot and say what the page shows. Change nothing in the repository.
Measure the machine too: print \`nproc\`, \`free -m\` and \`df -m /\` first; while
the install, build and tests run, sample used memory and used disk every 2
seconds; report both peaks, how long the tests took, and any process killed
for memory (exit 137, or \`oom\` in \`dmesg\`)."

Judge from the log's \`tool_call\` blocks (\`result.content[].text\` is the real
output), never from the agent's summary. It passes when every command exits 0,
the tests pass (a test that fails on the default branch too may fail: name
it), and the snapshot shows the app, not an error page. A failure is yours to
fix, and the person waits for none of it:

- a missing runtime, system package or service: the \`Dockerfile\`;
- a wrong or missing command: the \`dev-environment\` skill;
- a missing env name: \`env.required\`, then its value (a \`local\` value
  through \`kortix env push\`, else a row on the setup page);
- too little memory or disk: the template's resources.

Then size the sandbox from the measured peaks, never from a guess:

- killed for memory, or peak memory above 80 % of the size: one step up
  (memory × 1.5, rounded up; cpu 2 under 8 GB, 4 under 12 GB, else 8);
- peak disk above 80 %: add half again;
- the tests take over 10 minutes and the CPU was busy: double the cpu;
- after a pass with peak memory under 40 % and peak disk under 50 %: one
  step down (memory ÷ 1.5, rounded up), then one more pass, since every
  session pays for the size. Never go under 2 vCPU, 4 GB and 20 GB: the
  agent and its browser share the machine with the app.

Resize with \`kortix sandboxes update <slug> --cpu <n> --memory <gb> --disk
<gb>\`. A new size rebuilds the image. Write the final size and the measured
peaks into the \`dev-environment\` skill, so the next change to the stack knows
its headroom.

Commit, run \`kortix onboard --yes --json --wait\` again (it ships and rebuilds
the image), and run the check in a new session. Loop until it passes. When your
harness has subagents, give this loop to one: the logs are long, and your
thread keeps the person's context.

**Then one useful task, for real.** It is the proof the person sees.

- General-purpose: start a session with the task the person approved in
  step 3: \`kortix sessions new --json --prompt "<the task>"\`, then
  \`wait-for\` and \`log\` as above. Judge it from the log, not from the
  agent's summary.
- A template: its cheapest real run. For the Software Factory, file the task
  the person approved in step 3 and label it. The label starts the run:
  follow it with \`kortix triggers runs\`, fire a trigger by hand only when the
  template's steps say so, and wait for the pull request.

Show the result to the person: the summary, the commands with their real
output, the link, the demo when the change is visible. Nobody merges a pull
request but them. A task that fails for a reason only the person can fix (a
sign-in left open, a permission) is blocked, not failed: name the step that
unblocks it.

## 8. Wire this computer's coding agents

So the person can run, change and add triggers by talking to the agent they
already use. Tell them each thing you add.

${agentBlock(target)}

- The MCP server lets a coding agent start Kortix sessions, read their
  progress, run commands in a session's sandbox and call the workspace's
  connectors, as the person, with their permissions. The first call opens a
  consent page in the browser. A coding agent loads a new MCP server at its
  next start: say so. A \`kortix\` server registered already is kept; when
  \`mcp get\` shows it on another URL, say so in one line and change it only
  with the person's yes.
- \`kortix init --force\` runs in the repository that holds \`kortix.yaml\`. It
  links every skill \`kortix.yaml\` registers where each local tool reads
  skills (never committed). An \`AGENTS.md\` the repository already has is
  kept: it gets one marked Kortix section at the end. A code repository
  without \`kortix.yaml\` gets the MCP server and the rule below, nothing else.
- Unless the person said no in step 3, add this rule to the code repository's \`AGENTS.md\` (and
  \`CLAUDE.md\` when it exists), once: skip a file that has it. "Kortix
  agents work on this repository. They are defined in \`kortix.yaml\` in the
  Kortix workspace repository
  (\`kortix workspaces clone <workspace_id>\`). To reach an outside tool, use
  the Kortix connectors (\`kortix connectors\` or the Kortix MCP server)
  before any local credential. To add or change an agent or a trigger, edit that
  \`kortix.yaml\`, run \`kortix validate\`, then \`kortix ship\` there."
- Use the CLI for setup and scripts, the MCP server in conversation. Both
  reach the same workspace.

## 9. Hand over

Show the result first, then what is ready, what is blocked and how to use it.
At most 15 lines:

1. What the useful task made: the answer, pull request, ticket or draft, its
   link, what started it, and how long it took. Then what the dev-environment
   check proved, when there was one: install, the tests (passed of total) and
   the app in the browser, and the sandbox size with its peaks and its cost
   per hour.
2. Ready: the workspace link, the connectors signed in, the models, Slack.
   Then what runs now: one line per trigger (what starts it, what it ships,
   who approves) and where work lands; a general-purpose workspace without
   triggers says how people give the agents work.
3. How to start work by hand: the label to add, or
   \`kortix triggers fire <slug>\`. With Slack connected, first one task to send
   in Slack, a sentence the person can paste into a direct message to @Kortix
   or a channel it joined ("@Kortix why did the last deploy fail?").
4. Three things to ask this agent next, each one sentence the person can
   paste, from what you found ("add a trigger that turns Sentry errors into
   tickets").
5. What you wired on this computer (the MCP server, the skills).
6. Blocked: each item left open, with the one step that unblocks it and who
   takes it ("Linear: sign in on the setup page"). Never write "done" for a
   step that waits on the person. Then the answers you took by default and
   the ideas kept for later.
`;
}

/** The production guide. */
export const SETUP_GUIDE = setupGuide();
