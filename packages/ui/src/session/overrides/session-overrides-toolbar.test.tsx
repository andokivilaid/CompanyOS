import { expect, mock, test } from 'bun:test';
import { renderToStaticMarkup } from 'react-dom/server';

import type { SessionOverrideRow } from './session-overrides-control';

let rows: SessionOverrideRow[] = [];
let sessionId: string | undefined;
let poolLoading = false;
let poolError = false;
let secretAllowed = true;
let secretLoading = false;
let managesSession = true;
let selection: Record<string, string[]> = {};
// The scope catalog (and, for a session, its scope) has answered.
let catalogLoaded = true;
let providerDrafts: Record<string, string[] | null> = {};
let control: { saveDisabled?: boolean; disabled?: boolean; onSave: () => Promise<boolean> } | null = null;
const poolWrites: Array<{ providerId: string; secretIds: string[] | null }> = [];
const scopeWrites: unknown[] = [];
const toasts: string[] = [];
let flags: Record<string, boolean> = {};
let ownSecretsAsked: boolean | undefined;

mock.module('./session-overrides-control', () => ({
  SessionOverridesControl: (props: { rows: SessionOverrideRow[]; saveDisabled?: boolean; disabled?: boolean; onSave: () => Promise<boolean> }) => {
    rows = props.rows;
    control = props;
    return null;
  },
}));
const uiToastMock = () => ({
  successToast: (message: string) => { toasts.push(message); },
  errorToast: () => {},
});
mock.module('../../primitives/toast', uiToastMock);
mock.module('../../primitives/toast', uiToastMock);
mock.module('../../i18n', () => ({
  useTranslations: () => Object.assign((key: string, values?: { count: number }) =>
    values ? `${key}:${values.count}` : key, { raw: (key: string) => key }),
}));
mock.module('../../internal/lib/use-project-can', () => ({
  useProjectCan: () => ({ allowed: secretAllowed, isLoading: secretLoading }),
}));
mock.module('../scope/use-session-scope', () => ({
  useSessionScope: (input: { ownSecrets?: boolean }) => (ownSecretsAsked = input.ownSecrets, {
    scope: sessionId && catalogLoaded ? { secrets_allowlist: [], connector_bindings: [] } : undefined,
    catalog: catalogLoaded
      ? { secrets: { status: 'ready', options: [] }, connector_connections: { status: 'unavailable' } }
      : undefined,
    saveScope: { isPending: false, mutateAsync: async (replacement: unknown) => { scopeWrites.push(replacement); } },
    isLoading: !catalogLoaded,
    isScopeLoading: Boolean(sessionId) && !catalogLoaded,
  }),
}));
mock.module('../../files/drives/file-scope-menu', () => ({
  useFileScopeText: () => ({ value: (scope: string[] | null) => (scope === null ? 'all' : `paths:${scope.length}`) }),
}));
mock.module('@kortix/sdk/react', () => ({
  useFeatureFlag: (_projectId: string, key: string) => ({ enabled: flags[key] === true }),
  useProjectSession: () => ({
    data: { can_manage_lifecycle: managesSession, is_owner: true, visibility: 'private', metadata: { file_scope: { paths: [], from: 'agent_view' } } },
  }),
  useSessionDrives: () => ({ data: undefined }),
  useSessionProviderSecretPools: () => ({
    data: { pools: [], can_edit: true },
    isError: poolError,
    isLoading: poolLoading,
    setPool: { mutateAsync: async (write: { providerId: string; secretIds: string[] | null }) => { poolWrites.push(write); } },
  }),
}));
mock.module('./provider-pool-draft-context', () => ({
  useProviderPoolEditingState: () => ({
    providerDrafts, setProviderDrafts: () => {}, saveError: null, setSaveError: () => {},
    saving: false, setSaving: () => {}, savingRef: { current: false },
  }),
}));
mock.module('./provider-pool-draft', () => ({
  effectiveProviderPools: () => selection,
  updateProviderPoolDraft: () => ({}),
}));

const { SessionOverridesToolbar } = await import('./session-overrides-toolbar');

function render(existing = false, filesSlot?: { summary: string; overridden?: boolean; control: null }) {
  sessionId = existing ? 'synthetic-session' : undefined;
  rows = [];
  renderToStaticMarkup(<SessionOverridesToolbar projectId="synthetic-project" sessionId={sessionId}
    providerSecretPools={selection} filesSlot={filesSlot} />);
  return rows.map(({ id, summary, overridden }) => ({ id, summary, overridden: Boolean(overridden) }));
}

test('new session retains ordered row summaries and override flags', () => {
  secretAllowed = true;
  selection = { alpha: ['key-a'], beta: ['key-b'] };
  expect(render()).toEqual([
    { id: 'secrets', summary: 'Unchanged', overridden: false },
    { id: 'provider-keys', summary: 'selectedKeys:2', overridden: true },
  ]);
  selection = {};
  expect(render()[1]).toEqual({ id: 'provider-keys', summary: 'projectDefaultShort', overridden: false });
});

// A new session's template picker (`sandboxSlot`, project home) is a row of the
// gear: with `chat_input` off it has no other surface. A started session's
// read-only sandbox is not.
test('a sandbox slot is a Sandbox row before the Files row; no slot, no row', () => {
  secretAllowed = true;
  selection = {};
  sessionId = undefined;
  rows = [];
  renderToStaticMarkup(<SessionOverridesToolbar projectId="synthetic-project"
    providerSecretPools={selection}
    sandboxSlot={{ summary: 'gpu', overridden: true, control: null }}
    filesSlot={{ summary: 'paths:0', control: null }} />);
  expect(rows.map(({ id, summary, overridden }) => ({ id, summary, overridden: Boolean(overridden) }))).toEqual([
    { id: 'secrets', summary: 'Unchanged', overridden: false },
    { id: 'provider-keys', summary: 'projectDefaultShort', overridden: false },
    { id: 'sandbox', summary: 'gpu', overridden: true },
    { id: 'files', summary: 'paths:0', overridden: false },
  ]);
  expect(render(true).map((row) => row.id)).not.toContain('sandbox');
});

// The pools route refuses a viewer who cannot manage the session, so the row
// is not offered to one. A new session is always the caller's own.
test('a viewer who cannot manage the session gets no Provider keys row', () => {
  secretAllowed = true;
  selection = {};
  managesSession = false;
  expect(render(true).map((row) => row.id)).toEqual(['secrets']);
  expect(render().map((row) => row.id)).toEqual(['secrets', 'provider-keys']);
  managesSession = true;
});

test('existing session retains provider loading and failure summaries', () => {
  secretAllowed = true;
  selection = { alpha: ['key-a'] };
  expect(render(true).map((row) => row.id)).toEqual(['secrets', 'provider-keys']);
  expect(render(true)[1]).toEqual({ id: 'provider-keys', summary: 'selectedOne:1', overridden: true });
  poolLoading = true;
  expect(render(true)[1]?.summary).toBe('loadingKeys');
  poolError = true;
  expect(render(true)[1]?.summary).toBe('keysLoadError');
  poolLoading = false;
  poolError = false;
});

// Without `project.secret.read` the pools route refuses the save, so the row
// goes with the secrets row instead of showing keys the viewer cannot keep.
test('a viewer without project.secret.read gets no Provider keys row', () => {
  secretAllowed = true;
  secretLoading = false;
  expect(render().map((row) => row.id)).toEqual(['secrets', 'provider-keys']);
  // Both editable rows are gone, so the toolbar renders nothing at all rather
  // than a gear onto a dead Save.
  secretAllowed = false;
  expect(render()).toEqual([]);
});

// The session's own person picks their own accounts without the leaf: the pools
// route answers can_edit for them, and the row follows it on an existing session.
test('an existing session whose pool list says can_edit keeps the Provider keys row without the leaf', () => {
  secretAllowed = false;
  secretLoading = false;
  selection = {};
  expect(render(true).map((row) => row.id)).toEqual(['provider-keys']);
  secretAllowed = true;
});

// An unresolved probe is not a denial: the row stays while it loads, so it does
// not blink out and back on every session open.
test('an unresolved project.secret.read probe keeps the Provider keys row', () => {
  secretAllowed = false;
  secretLoading = true;
  expect(render().map((row) => row.id)).toEqual(['secrets', 'provider-keys']);
});

// The scope catalog (secrets, connectors, connections) can take seconds. It
// used to lock the gear, and Save waited on it too, so provider keys could not
// be changed before a first prompt, or saved in a session, until it answered.
test('a new session saves at once while its secrets catalog loads', async () => {
  secretAllowed = true;
  secretLoading = false;
  catalogLoaded = false;
  selection = { alpha: ['key-a'] };
  providerDrafts = {};
  toasts.length = 0;
  expect(render()[0]).toEqual({ id: 'secrets', summary: 'secrets.loading', overridden: false });
  // Neither the panel nor its Save button waits on the catalog.
  expect(control?.disabled).toBe(false);
  expect(control?.saveDisabled).toBe(false);
  expect(await control!.onSave()).toBe(true);
  expect(toasts).toEqual(['text2467c93661b7']);
  catalogLoaded = true;
});

test('an existing session saves its provider keys without waiting for the scope', async () => {
  secretAllowed = true;
  catalogLoaded = false;
  providerDrafts = { anthropic: ['key-a'] };
  poolWrites.length = 0;
  scopeWrites.length = 0;
  toasts.length = 0;
  render(true);
  expect(control?.saveDisabled).toBe(false);
  expect(await control!.onSave()).toBe(true);
  expect(poolWrites).toEqual([{ providerId: 'anthropic', secretIds: ['key-a'] }]);
  expect(scopeWrites).toEqual([]);
  expect(toasts).toEqual(['textdf7987d6fd91']);
  // Without a key change there is nothing Save can commit until the scope loads.
  providerDrafts = {};
  render(true);
  expect(control?.saveDisabled).toBe(true);
  catalogLoaded = true;
});

// AD84 + AD97 (flag `path_access`): the Files row is editable before the
// session starts, the Provider keys row leaves the menu, and a private session
// of the viewer's own offers their own secrets.
test('path_access: Files row before the start, no Provider keys row, own secrets in an own private session', () => {
  secretAllowed = true;
  secretLoading = false;
  managesSession = true;
  selection = { alpha: ['key-a'] };
  flags = { path_access: true, drives: true };
  expect(render(false, { summary: 'paths:0', overridden: false, control: null })).toEqual([
    { id: 'secrets', summary: 'Unchanged', overridden: false },
    { id: 'files', summary: 'paths:0', overridden: false },
  ]);
  // A session not started yet is offered none of the viewer's own secrets.
  expect(ownSecretsAsked).toBe(false);
  const files = rows.find((row) => row.id === 'files')!;
  expect(files.readOnly).toBeUndefined();
  expect(files.description).toBe('rowDescription');

  // Started: the Files row is read-only, and the session is the viewer's own private one.
  expect(render(true).map((row) => row.id)).toEqual(['secrets', 'files']);
  expect(rows.find((row) => row.id === 'files')!.readOnly).toBe(true);
  expect(ownSecretsAsked).toBe(true);

  // Flag off: today's menu.
  flags = { drives: true };
  expect(render(false).map((row) => row.id)).toEqual(['secrets', 'provider-keys']);
  expect(ownSecretsAsked).toBe(false);
  flags = {};
  selection = {};
});
