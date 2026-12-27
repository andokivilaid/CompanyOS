// KRTX-2201: the folder-access dialog keyed its form on the grants query's
// `dataUpdatedAt`. Every drive mutation on the Files page invalidates that
// query, so a background refetch while the dialog was open remounted the form
// and threw away the unsaved draft. The draft now lives from the opening until
// the dialog closes or the folder changes; until the person edits, it follows
// the server.
import { afterEach, expect, mock, test } from 'bun:test';
import { act } from 'react';
import type { Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { folderAccessQueryOptions } from '@kortix/sdk/react';
import type { FolderAccessView } from '@kortix/sdk';
import { Window } from 'happy-dom';

const win = new Window({ width: 1440, height: 900 });
Object.assign(globalThis, {
  IS_REACT_ACT_ENVIRONMENT: true,
  window: win,
  document: win.document,
  navigator: win.navigator,
  location: win.location,
  getComputedStyle: win.getComputedStyle.bind(win),
});
for (const key of Object.getOwnPropertyNames(win)) {
  // Base UI dispatches happy-dom's own event classes, not Bun's.
  if (/^[A-Z]/.test(key) && (!(key in globalThis) || key.endsWith('Event'))) {
    Reflect.set(globalThis, key, Reflect.get(win, key));
  }
}

/** What the server answers for a folder; a test edits it between fetches. */
const server = new Map<string, FolderAccessView>();
/** Held fetches: a test resolves them to control when a fetch lands. */
const pending: Array<() => void> = [];
let holdFetches = false;

function view(path: string, agents: string[]): FolderAccessView {
  return {
    path,
    access: 'manage',
    grantable: true,
    grants: agents.map((name) => ({
      grantId: `grant-${path}-${name}`,
      path,
      inherited: false,
      system: false,
      principalType: 'agent',
      principalId: `sa-${name}`,
      label: name,
      level: 'write',
    })),
  };
}

/** What each Save sent, in order; a test sets `shareFails` to make the next share throw it. */
const shares: Array<Record<string, unknown>> = [];
let shareFails: unknown = null;
/** The project's flags as `useFeatureFlag` reads them; every test starts with both off. */
const flags: Record<string, boolean> = {};
/** The props the share picker got last; a test calls its `onChange` to pick. */
let picker: { kinds: string[]; searchPlaceholder?: string; onChange: (next: unknown) => void } | null = null;
/** Toasts shown, as [kind, title, description]. */
const toasts: Array<[string, string, string | undefined]> = [];

const sdkReact = await import('@kortix/sdk/react');
mock.module('@kortix/sdk/react', () => ({
  ...sdkReact,
  useFeatureFlag: (_projectId: string, key: string) => ({ enabled: !!flags[key], isLoading: false }),
}));
const toast = await import('@kortix/ui/toast');
mock.module('@kortix/ui/toast', () => ({
  ...toast,
  errorToast: (title: string, options?: { description?: string }) => toasts.push(['error', title, options?.description]),
  successToast: (title: string) => toasts.push(['success', title, undefined]),
}));
const accessIndex = await import('@kortix/ui/access/access/index');
mock.module('@kortix/ui/access/access/index', () => ({
  ...accessIndex,
  useAccountRoles: () => ({
    data: [
      { role_id: 'builtin:manager', key: 'manager', name: 'Manager', description: null, resource_type: 'project', is_system: true, account_id: null },
      { role_id: 'builtin:user', key: 'member', name: 'Member', description: null, resource_type: 'project', is_system: true, account_id: null },
      { role_id: 'builtin:admin', key: 'admin', name: 'Admin', description: null, resource_type: 'account', is_system: true, account_id: null },
      { role_id: 'role-editors', key: 'skill_editors', name: 'Skill editors', description: null, resource_type: 'project', is_system: false, account_id: 'acct-1' },
    ],
  }),
}));

const files = await import('@kortix/ui/files');
mock.module('@kortix/ui/files', () => ({
  ...files,
  // The real query options (key, enabled), with the network replaced.
  useFolderAccess: (driveId: string | null, path: string, enabled = true) =>
    useQuery({
      ...folderAccessQueryOptions(driveId, path, enabled),
      queryFn: () =>
        new Promise<FolderAccessView>((resolve) => {
          const answer = () => {
            const grants = server.get(path);
            if (!grants) throw new Error(`no server answer for ${path}`);
            resolve(structuredClone(grants));
          };
          if (holdFetches) pending.push(answer);
          else answer();
        }),
    }),
  useShareFolder: () => ({
    mutateAsync: async (input: Record<string, unknown>) => {
      if (shareFails) throw shareFails;
      shares.push(input);
    },
  }),
  useUnshareFolder: () => ({ mutateAsync: async (input: Record<string, unknown>) => void shares.push({ unshare: input.grantId }) }),
  useFolderPrincipals: () => ({
    data: { people: [{ id: 'user-2', label: 'mate@example.test' }], teams: [{ id: 'team-1', label: 'Research' }], agents: [] },
  }),
}));
const access = await import('@kortix/ui/access');
mock.module('@kortix/ui/access', () => ({
  ...access,
  PrincipalPicker: (props: NonNullable<typeof picker>) => {
    picker = props;
    return null;
  },
}));
mock.module('@kortix/ui/access/access/agent-principals', () => ({
  useProjectAgentIdentities: () => ({ data: [{ service_account_id: 'sa-scout', agent_name: 'scout' }] }),
}));
mock.module('@/features/providers/auth-provider', () => ({
  useAuth: () => ({ user: { id: 'user-1' } }),
}));

// After the window exists: react-dom decides at load whether the DOM fires
// `input` events.
const { createRoot } = await import('react-dom/client');
const { FolderAccessDialog } = await import('./folder-access-dialog');
const { FolderAccessPanel } = await import('./folder-access-panel');

// The app's defaults (`react-query-provider.tsx`): a cached copy stays fresh
// for 5 minutes, so an opening with a fresh cache fetches nothing.
const appClient = () => new QueryClient({ defaultOptions: { queries: { staleTime: 5 * 60 * 1000 } } });
let root: Root | null = null;
let client = appClient();

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  client = appClient();
  server.clear();
  pending.length = 0;
  holdFetches = false;
  shares.length = 0;
  shareFails = null;
  picker = null;
  toasts.length = 0;
  for (const key of Object.keys(flags)) delete flags[key];
  document.body.innerHTML = '';
});

async function render(path: string, open: boolean, props: { sharedDrives?: boolean } = {}) {
  const mounted = (root ??= createRoot(document.body.appendChild(document.createElement('div'))));
  await act(async () =>
    mounted.render(
      <QueryClientProvider client={client}>
        <FolderAccessDialog driveId="drive-1" projectId="project-1" accountId="acct-1" path={path} open={open} onOpenChange={() => {}} {...props} />
      </QueryClientProvider>,
    ),
  );
  await settle();
}

/** The access panel beside the explorer, for one folder. */
async function renderPanel(path: string) {
  const mounted = (root ??= createRoot(document.body.appendChild(document.createElement('div'))));
  await act(async () =>
    mounted.render(
      <QueryClientProvider client={client}>
        <FolderAccessPanel driveId="drive-1" path={path} onManage={() => {}} />
      </QueryClientProvider>,
    ),
  );
  await settle();
}

async function settle() {
  for (let i = 0; i < 5; i++) await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
}

function button(label: string) {
  return Array.from(document.querySelectorAll('button')).find(
    (node) => node.getAttribute('aria-label') === label || node.textContent?.trim() === label,
  );
}

/** The agents the form lists on the folder, as the draft holds them. */
function listedAgents(): string[] {
  return Array.from(document.querySelectorAll('[role="dialog"] li > span.flex-1 > span.font-medium')).map((label) =>
    (label.textContent ?? '').replace('Agent: ', ''),
  );
}

async function removeAgent(name: string) {
  const remove = button(`Remove access for ${name}`);
  if (!remove) throw new Error(`the form lists no ${name} row`);
  await act(async () => remove.click());
}

test('a refetch while the dialog is open keeps the unsaved draft', async () => {
  server.set('/Sales', view('/Sales', ['scout', 'writer']));
  await render('/Sales', true);
  expect(listedAgents()).toEqual(['scout', 'writer']);

  await removeAgent('scout');
  expect(listedAgents()).toEqual(['writer']);
  expect(button('Save')?.disabled).toBe(false);

  // Any drive mutation on the page (an upload, a delete) refetches the grants.
  const before = client.getQueryState(folderAccessQueryOptions('drive-1', '/Sales').queryKey)?.dataUpdatedAt ?? 0;
  await act(async () => new Promise((resolve) => setTimeout(resolve, 2)));
  await act(async () => client.invalidateQueries());
  await settle();
  const after = client.getQueryState(folderAccessQueryOptions('drive-1', '/Sales').queryKey)?.dataUpdatedAt ?? 0;
  expect(after).toBeGreaterThan(before);

  expect(listedAgents()).toEqual(['writer']);
  expect(button('Save')?.disabled).toBe(false);
});

test('every opening starts a fresh draft, and an untouched draft follows a refetch that lands after opening', async () => {
  server.set('/Sales', view('/Sales', ['scout']));
  await render('/Sales', true);
  await removeAgent('scout');
  await render('/Sales', false);

  // Reopened with a fresh cache: no fetch, the form shows at once, last opening's edit is gone.
  await render('/Sales', true);
  expect(listedAgents()).toEqual(['scout']);
  expect(button('Save')?.disabled).toBe(true);
  await render('/Sales', false);

  // A drive mutation while closed invalidates the grants, which changed on the server.
  server.set('/Sales', view('/Sales', ['scout', 'writer']));
  await act(async () => client.invalidateQueries());
  holdFetches = true;
  await render('/Sales', true);
  expect(listedAgents()).toEqual(['scout']);

  await act(async () => pending.shift()?.());
  await settle();
  expect(listedAgents()).toEqual(['scout', 'writer']);
  expect(button('Save')?.disabled).toBe(true);
});

test('switching the folder while open gives a fresh draft for the new folder', async () => {
  server.set('/Sales', view('/Sales', ['scout']));
  server.set('/Ops', view('/Ops', ['runner']));
  await render('/Sales', true);
  await removeAgent('scout');

  await render('/Ops', true);
  expect(listedAgents()).toEqual(['runner']);
  expect(button('Save')?.disabled).toBe(true);
});

test('a grant Kortix derives (grantId null, the caller’s /Project level): a read-only row that says why, no level control and no remove button', async () => {
  const shared = view('/Project', ['scout']);
  server.set('/Project', {
    ...shared,
    grants: [
      { grantId: null, path: '/Project', inherited: false, system: true, principalType: 'user', principalId: 'user-1', label: 'ana@example.test', level: 'write' },
      ...shared.grants,
    ],
  });
  await render('/Project', true);
  const rows = Array.from(document.querySelectorAll('[role="dialog"] li')).map((li) => li.textContent ?? '');
  // The avatar's initial, then the label, the reason and the level: text only, no control.
  expect(rows).toContain('AYouFollows repository accessCan edit');
  // The stored share keeps its controls; the derived grant has none.
  expect(button('Remove access for scout')).toBeDefined();
  expect(button('Remove access for You')).toBeUndefined();
  expect(button('Remove access for ana@example.test')).toBeUndefined();
  expect(document.querySelector('[aria-label="Access for ana@example.test"]')).toBeNull();
  expect(document.querySelector('[aria-label="Access for You"]')).toBeNull();
});

// Review round 2: /Project follows repository access. No surface calls it "Admins only", and
// where it cannot be shared it says why, with the caller's own access under it.
const PROJECT_TEXT =
  "This folder follows repository access: whoever may read the workspace's repository opens it, and whoever may push to it edits it. It can't be shared here.";
const TREE_TEXT = "This folder holds the tree together and can't be shared. Share a folder inside it.";
/** The caller's /Project level, as the API answers it (`grantId: null`), on `path` or inherited from /Project. */
function projectView(path: string, grantable: boolean): FolderAccessView {
  return {
    path,
    access: 'write',
    grantable,
    grants: [{ grantId: null, path: '/Project', inherited: path !== '/Project', system: true, principalType: 'user', principalId: 'user-1', label: 'ana@example.test', level: 'write' }],
  };
}
const rowTexts = () => Array.from(document.querySelectorAll('li')).map((li) => li.textContent ?? '');

test('/Project with path_access off (not grantable): the dialog and the panel say it follows repository access, and show your own access', async () => {
  for (const path of ['/Project', '/Project/docs']) {
    server.set(path, projectView(path, false));
    await render(path, true);
    expect(document.body.textContent).toContain(PROJECT_TEXT);
    expect(document.body.textContent).not.toContain(TREE_TEXT);
    expect(rowTexts()).toContain('AYouFollows repository accessCan edit');
    await act(async () => root?.unmount());
    root = null;
    await renderPanel(path);
    expect(document.body.textContent).toContain(PROJECT_TEXT);
    expect(rowTexts()).toContain('AYouFollows repository accessCan edit');
    expect(document.body.textContent).not.toContain('Admins only');
    await act(async () => root?.unmount());
    root = null;
  }
});

test('/Project with path_access on (grantable): no "Admins only" anywhere; the choice and the result name repository access, and agents whose role reads files open it (AD98)', async () => {
  for (const path of ['/Project', '/Project/docs']) {
    server.set(path, projectView(path, true));
    await render(path, true);
    expect(document.body.textContent).not.toContain('Admins only');
    expect(document.body.textContent).toContain('People and agents whose workspace role may read files open it. Add an agent at Can edit to let it change this folder.');
    expect(document.querySelector('[data-testid="folder-access-result"]')?.textContent).toBe("Whoever may read the workspace's repository can open this folder.");
    await act(async () => root?.unmount());
    root = null;
    await renderPanel(path);
    expect(document.body.textContent).not.toContain('Admins only');
    await act(async () => root?.unmount());
    root = null;
  }
});

test('any other folder keeps its words: a folder nobody shares is "Admins only", /Users holds the tree together', async () => {
  server.set('/Sales', view('/Sales', []));
  await render('/Sales', true);
  expect(document.body.textContent).toContain('Admins only');
  await act(async () => root?.unmount());
  root = null;
  await renderPanel('/Sales');
  expect(document.body.textContent).toContain('Admins only');
  await act(async () => root?.unmount());
  root = null;
  server.set('/Users', { ...view('/Users', []), grantable: false });
  await render('/Users', true);
  expect(document.body.textContent).toContain(TREE_TEXT);
  expect(document.body.textContent).not.toContain(PROJECT_TEXT);
});

// ─── `path_access` on (Drive-style Access Plan A6.2) ────────────────────────

/** The answer for `/Config/agents/foo.yaml`: the agent's own grant, one from /Config/agents, and the general access set on /Config/agents. */
function agentFileView(access: FolderAccessView['access'] = 'manage'): FolderAccessView {
  return {
    path: '/Config/agents/foo.yaml',
    access,
    grantable: true,
    grants: [
      { grantId: 'g-foo', path: '/Config/agents/foo.yaml', inherited: false, system: false, principalType: 'agent', principalId: 'sa-foo', label: 'foo', level: 'read' },
      { grantId: 'g-worker', path: '/Config/agents', inherited: true, system: false, principalType: 'agent', principalId: 'sa-worker', label: 'worker', level: 'read' },
    ],
    generalAccess: { action: 'project.agent.write', level: 'manage', others: 'read' },
    general: [
      { grantId: 'w-agents', path: '/Config/agents', inherited: true, principalType: 'workspace', principalId: null, label: 'Everyone in the workspace', level: 'read', source: 'seed' },
      { grantId: 'r-manager-agents', path: '/Config/agents', inherited: true, principalType: 'role', principalId: 'role-manager', label: 'Manager', level: 'manage', source: 'seed' },
    ],
  };
}

/** The answer for `/Config/skills`: an area folder where only the Manager role gets more than everyone (nothing). */
function skillsView(): FolderAccessView {
  return {
    path: '/Config/skills',
    access: 'manage',
    grantable: true,
    grants: [{ grantId: 'g-skills-worker', path: '/Config/skills', inherited: false, system: false, principalType: 'agent', principalId: 'sa-worker', label: 'worker', level: 'read' }],
    generalAccess: { action: 'project.skill.write', level: 'write', others: 'none' },
    general: [{ grantId: 'r-manager', path: '/Config/skills', inherited: false, principalType: 'role', principalId: 'role-manager', label: 'Manager', level: 'write', source: 'seed' }],
  };
}

const PICK_NONE: { memberIds: string[]; groupIds: string[]; inviteEmails: string[]; agentIds: string[] } = { memberIds: [], groupIds: [], inviteEmails: [], agentIds: [] };

async function pick(next: Partial<typeof PICK_NONE>) {
  if (!picker) throw new Error('the dialog shows no share picker');
  const onChange = picker.onChange;
  await act(async () => onChange({ ...PICK_NONE, ...next }));
  await settle();
}

async function save() {
  const action = button('Save');
  if (!action || action.disabled) throw new Error('Save is not available');
  await act(async () => action.click());
  await settle();
}

/** Opens the select named `label` and picks `option`, as a click does. */
async function choose(label: string, option: string) {
  const trigger = document.querySelector<HTMLElement>(`[aria-label="${label}"]`);
  if (!trigger) throw new Error(`no select named ${label}`);
  await act(async () => {
    trigger.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerType: 'mouse' }));
    trigger.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
    trigger.click();
  });
  await settle();
  // The list this select opened: the last one mounted (a closed one may still be on its way out).
  const lists = document.querySelectorAll('[role="listbox"]');
  const list = lists[lists.length - 1];
  const item = Array.from(list?.querySelectorAll<HTMLElement>('[role="option"]') ?? []).find((o) => o.textContent?.trim() === option);
  if (!item) throw new Error(`${label} offers no ${option}: ${options().join(', ')}`);
  await act(async () => {
    item.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerType: 'mouse' }));
    item.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
    item.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, button: 0, pointerType: 'mouse' }));
    item.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, button: 0 }));
    item.click();
  });
  await settle();
}

const options = () => Array.from(document.querySelectorAll('[role="option"]')).map((o) => o.textContent?.trim() ?? '');
const dialogText = () => document.querySelector('[role="dialog"]')?.textContent ?? '';

test('path_access off: the picker offers agents only, a pick joins at Can edit, and a refusal shows the server text, as before', async () => {
  server.set('/Sales', view('/Sales', ['writer']));
  await render('/Sales', true);
  expect(picker?.kinds).toEqual(['agent']);
  expect(picker?.searchPlaceholder).toBe('Add an agent');
  expect(dialogText()).toContain('Specific agents');

  await pick({ agentIds: ['sa-scout'] });
  await save();
  expect(shares).toEqual([{ driveId: 'drive-1', path: '/Sales', principalType: 'agent', principalId: 'scout', level: 'write' }]);

  shareFails = Object.assign(new Error('Raw server sentence.'), { status: 403, code: 'share_needs_manage', details: { code: 'share_needs_manage' } });
  await pick({ agentIds: ['sa-scout'] });
  await save();
  expect(toasts.at(-1)).toEqual(['error', 'Raw server sentence.', undefined]);
});

test('path_access on, a Files folder: people, teams and agents; each pick joins at Can view; shared_drives off drops agents', async () => {
  flags.path_access = true;
  server.set('/Sales', view('/Sales', ['writer']));
  await render('/Sales', true);
  expect(picker?.kinds).toEqual(['member', 'group', 'agent']);
  expect(picker?.searchPlaceholder).toBe('Add people, teams or agents');
  expect(dialogText()).toContain('Specific people');
  expect(dialogText()).toContain('People with access');

  await pick({ memberIds: ['user-2'], groupIds: ['team-1'], agentIds: ['sa-scout'] });
  expect(listedAgents()).toEqual(['writer', 'mate@example.test', 'Research', 'scout']);
  await save();
  expect(shares).toEqual([
    { driveId: 'drive-1', path: '/Sales', principalType: 'user', principalId: 'user-2', level: 'read' },
    { driveId: 'drive-1', path: '/Sales', principalType: 'group', principalId: 'team-1', level: 'read' },
    { driveId: 'drive-1', path: '/Sales', principalType: 'agent', principalId: 'scout', level: 'read' },
  ]);

  await act(async () => root?.unmount());
  root = null;
  await render('/Sales', true, { sharedDrives: false });
  expect(picker?.kinds).toEqual(['member', 'group']);
  expect(picker?.searchPlaceholder).toBe('Add people or teams');
});

test('path_access on, /Project (AD98): your level follows repository access, and the picker offers people, teams and agents like any folder', async () => {
  flags.path_access = true;
  const shared = view('/Project', ['scout']);
  server.set('/Project', { ...shared, grants: [...projectView('/Project', true).grants, ...shared.grants] });
  await render('/Project', true);
  expect(picker?.kinds).toEqual(['member', 'group', 'agent']);
  expect(picker?.searchPlaceholder).toBe('Add people, teams or agents');
  expect(rowTexts()).toContain('AYouFollows repository accessCan edit');

  await act(async () => root?.unmount());
  root = null;
  // Widened, so the reads below are typed as the picker the render sets.
  picker = null as typeof picker;
  await render('/Project', true, { sharedDrives: false });
  expect(picker?.kinds).toEqual(['member', 'group']);
  expect(rowTexts()).toContain('AYouFollows repository accessCan edit');
});

test('a config path: people, teams and agents, its general access rows, no role picker on an agent file, one save', async () => {
  flags.path_access = true;
  server.set('/Config/agents/foo.yaml', agentFileView());
  await render('/Config/agents/foo.yaml', true);
  expect(picker?.kinds).toEqual(['member', 'group', 'agent']);
  expect(dialogText()).toContain('Choose who can view, edit or share this part of the workspace setup.');
  const general = Array.from(document.querySelectorAll('[data-testid="general-access"] li')).map((li) => li.textContent ?? '');
  // Everyone who may use foo gets Can view and propose changes from /Config/agents (AD45; the select shows the level); the Manager role's row is set there.
  expect(general[0]).toContain('Everyone who may use foo');
  expect(general[0]).toContain('From /Config/agents');
  expect(general[1]).toBe('ManagerFrom /Config/agentsCan manage');
  expect(document.querySelector('[aria-label="Add a role"]')).toBeNull();
  expect(dialogText()).toContain('Has access from a folder above');
  // The config dialog keeps one alert at most: no result banner.
  expect(document.querySelector('[data-testid="folder-access-result"]')).toBeNull();

  await pick({ memberIds: ['user-2'] });
  expect(document.querySelector('[data-testid="agent-edit-warning"]')).toBeNull();
  await save();
  expect(shares).toEqual([{ driveId: 'drive-1', path: '/Config/agents/foo.yaml', principalType: 'user', principalId: 'user-2', level: 'read' }]);
  expect(toasts).toEqual([['success', 'Access updated', undefined]]);
});

test('the AD20 warning: Save would give a person edit on an agent definition', async () => {
  flags.path_access = true;
  server.set('/Config/agents/foo.yaml', agentFileView());
  await render('/Config/agents/foo.yaml', true);
  await pick({ memberIds: ['user-2'] });
  await choose('Access for mate@example.test', 'Can edit and merge without approval');
  expect(document.querySelector('[data-testid="agent-edit-warning"]')?.textContent).toBe(
    "Whoever can edit an agent's definition can change what the agent does with its own access. Give edit only to people who may use all of that access.",
  );
  await save();
  expect(shares).toEqual([{ driveId: 'drive-1', path: '/Config/agents/foo.yaml', principalType: 'user', principalId: 'user-2', level: 'write' }]);
});

test('general access on an area folder: everyone gets a level, a custom role is added at Can edit and merge without approval, and Save writes both rows', async () => {
  flags.path_access = true;
  server.set('/Config/skills', skillsView());
  await render('/Config/skills', true);
  await choose('Add a role', 'Skill editors');
  // The Manager role has its row already; Member and the account roles never name general access.
  expect(document.querySelector('[aria-label="Access for Skill editors"]')).not.toBeNull();
  await choose('Access for Skill editors', 'Can edit and merge without approval');
  await choose('Access for Everyone in the workspace', 'Can view and propose changes');
  await save();
  expect(shares).toEqual([
    { driveId: 'drive-1', path: '/Config/skills', principalType: 'workspace', level: 'read' },
    { driveId: 'drive-1', path: '/Config/skills', principalType: 'role', principalId: 'role-editors', level: 'write' },
  ]);
});

test('the roles an area folder offers: custom roles of the account and the Manager role, never one already listed', async () => {
  flags.path_access = true;
  server.set('/Config/skills', { ...skillsView(), general: [] });
  await render('/Config/skills', true);
  const trigger = document.querySelector<HTMLElement>('[aria-label="Add a role"]');
  await act(async () => {
    trigger?.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerType: 'mouse' }));
    trigger?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 0 }));
    trigger?.click();
  });
  await settle();
  expect(options()).toEqual(['Manager', 'Skill editors']);
  // The role list names a system role `builtin:<key>`; the share names it by its key.
  await act(async () => root?.unmount());
  root = null;
  await render('/Config/skills', true);
  await choose('Add a role', 'Manager');
  await save();
  expect(shares).toEqual([{ driveId: 'drive-1', path: '/Config/skills', principalType: 'role', principalId: 'manager', level: 'read' }]);
});

test('a refusal renders by its code, never by the server text', async () => {
  flags.path_access = true;
  server.set('/Config/skills', skillsView());
  await render('/Config/skills', true);
  shareFails = Object.assign(new Error('Raw server sentence.'), {
    status: 400,
    code: 'general_role_top_folder_only',
    details: { code: 'general_role_top_folder_only' },
  });
  await pick({ memberIds: ['user-2'] });
  await save();
  expect(toasts.at(-1)).toEqual(['error', "Couldn't change access", "A role's access is set only on /Config or on a file or folder directly in it."]);

  shareFails = Object.assign(new Error('Raw server sentence.'), { status: 403, code: 'share_needs_manage', details: { code: 'share_needs_manage' } });
  await save();
  expect(toasts.at(-1)).toEqual(['error', "Couldn't change access", 'Only someone who can manage this can change who has access.']);

  // Not a sharing refusal: the generic sentence, still no server text.
  shareFails = Object.assign(new Error('Raw server sentence.'), { status: 500 });
  await save();
  expect(toasts.at(-1)).toEqual(['error', "Couldn't change access", undefined]);
  expect(toasts.some(([, title, description]) => `${title} ${description}`.includes('Raw server sentence.'))).toBe(false);
  // The dialog stays open with the draft.
  expect(dialogText()).toContain('mate@example.test');
});

test('a config path for someone who can only view: the rows and levels, no control', async () => {
  flags.path_access = true;
  server.set('/Config/agents/foo.yaml', agentFileView('read'));
  await render('/Config/agents/foo.yaml', true);
  expect(picker).toBeNull();
  expect(button('Save')).toBeUndefined();
  expect(document.querySelector('[aria-label^="Access for"]')).toBeNull();
  expect(dialogText()).toContain('Only someone who can manage this can change who has access.');
  expect(rowTexts()).toContain('Agent: fooCan view and propose changes');
});

test('general access not stored yet: the role rule shows as the level, and nothing in it changes', async () => {
  flags.path_access = true;
  const { general: _omit, ...unstored } = skillsView();
  server.set('/Config/skills', unstored);
  await render('/Config/skills', true);
  const general = Array.from(document.querySelectorAll('[data-testid="general-access"] li')).map((li) => li.textContent ?? '');
  expect(general).toEqual(['Everyone in the workspaceNo access']);
  expect(document.querySelector('[aria-label="Add a role"]')).toBeNull();
  expect(dialogText()).toContain("This workspace doesn't store general access yet");
});

/** `/Config/agents` itself: everyone in the workspace at view, as a stored row. */
function agentsTopView(): FolderAccessView {
  return {
    path: '/Config/agents',
    access: 'manage',
    grantable: true,
    grants: [],
    generalAccess: { action: 'project.agent.write', level: 'manage', others: 'read' },
    general: [{ grantId: 'w-agents', path: '/Config/agents', inherited: false, principalType: 'workspace', principalId: null, label: 'Everyone in the workspace', level: 'read', source: 'seed' }],
  };
}

/** The panel's general access rows, as "label · meta". */
function panelRows(): string[] {
  return Array.from(document.querySelectorAll('li')).map((row) =>
    Array.from(row.querySelectorAll('span'))
      .filter((span) => span.children.length === 0 && span.textContent)
      .map((span) => span.textContent)
      .join(' · '),
  );
}

test('AD45: general access on /Config/agents reaches only the agents each person uses, and the panel and title say so', async () => {
  flags.path_access = true;
  server.set('/Config/agents', agentsTopView());
  await renderPanel('/Config/agents');
  expect(panelRows()).toContain('Everyone in the workspace · Can view and propose changes to the agents they use');
  let title = '';
  const { generalAccessTitle } = await import('./folder-access-panel');
  const { useTranslations } = await import('@/i18n/use-translations');
  function Title({ path, level }: { path: string; level: 'read' | 'write' | 'manage' }) {
    title = generalAccessTitle(useTranslations('drives'), path, level);
    return null;
  }
  const at = async (path: string, level: 'read' | 'write' | 'manage') => {
    await act(async () => root!.render(<Title path={path} level={level} />));
    return title;
  };
  expect(await at('/Config/agents', 'read')).toBe('Everyone: Can view and propose changes to the agents they use');
  expect(await at('/Config/agents', 'write')).toBe('Everyone: Can edit the agents they use and merge without approval');
  expect(await at('/Config/agents/foo.yaml', 'read')).toBe('Everyone who may use foo: Can view and propose changes');
  expect(await at('/Config/skills', 'write')).toBe('Everyone: Can edit and merge without approval');
  expect(await at('/Config', 'read')).toBe('Everyone: Can view and propose changes');
});

test("AD45: an agent's file names the people who may use that agent, never everyone", async () => {
  flags.path_access = true;
  server.set('/Config/agents/foo.yaml', agentFileView('read'));
  await renderPanel('/Config/agents/foo.yaml');
  expect(panelRows()).toContain('Everyone who may use foo · Can view and propose changes');
  expect(panelRows().some((row) => row.startsWith('Everyone in the workspace'))).toBe(false);
});
