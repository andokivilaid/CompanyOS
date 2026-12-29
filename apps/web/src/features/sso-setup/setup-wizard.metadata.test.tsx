// The IdP metadata is pasted once: the metadata step captures it, the import
// step opens with it. Mounted through `SsoSetupWizard`, against the real
// localStorage draft and the real import payload.
import { afterEach, beforeEach, expect, mock, test } from 'bun:test';
import { Window } from 'happy-dom';
import { act } from 'react';
import type { Root } from 'react-dom/client';

const win = new Window({ url: 'http://localhost/workspaces/p1', width: 1440, height: 900 });
const globals = globalThis as Record<string, unknown>;
Object.assign(globals, {
  IS_REACT_ACT_ENVIRONMENT: true, window: win, document: win.document, navigator: win.navigator, location: win.location,
  getComputedStyle: win.getComputedStyle.bind(win),
});
for (const key of Object.getOwnPropertyNames(win)) {
  if (/^[A-Z]/.test(key) && (!(key in globals) || key.endsWith('Event'))) globals[key] = Reflect.get(win, key);
}

let provider = 'okta';
let imported: Array<Record<string, unknown>> = [];

const accountState = await import('@kortix/ui/internal/billing/use-account-state');
const hubLocation = await import('@kortix/ui/internal/account-hub/account-hub-location');
const auth = await import('@/features/providers/auth-provider');
const iam = await import('@/lib/iam-client');
mock.module('@kortix/ui/internal/billing/use-account-state', () => ({
  ...accountState,
  useAccountState: () => ({ data: { tier: { entitlements: { sso: true } } }, isLoading: false }),
}));
mock.module('@kortix/ui/internal/account-hub/account-hub-location', () => ({
  ...hubLocation,
  useHubSearchParams: () => new URLSearchParams({ provider }),
}));
mock.module('@/features/providers/auth-provider', () => ({
  ...auth,
  useAuth: () => ({ user: { id: 'u1', email: 'admin@example.test' } }),
}));
mock.module('@/lib/iam-client', () => ({
  ...iam,
  getSsoProvider: async () => null,
  importSsoProviderFromMetadata: async (_accountId: string, input: Record<string, unknown>) => {
    imported.push(input);
    return {};
  },
}));

const { QueryClient, QueryClientProvider } = await import('@tanstack/react-query');
const { createRoot } = await import('react-dom/client');
const { getProviderGuide } = await import('./guides');
const { testUiTranslator } = await import('@/i18n/test-translator');
const { SsoSetupWizard } = await import('./setup-wizard');

const URL_A = 'https://idp.example.test/a/metadata';
const URL_B = 'https://idp.example.test/b/metadata';
const XML = `<EntityDescriptor entityID="https://idp.example.test/${'x'.repeat(20)}" />`;
const draftKey = (id = provider) => `kortix:sso-setup:acc:${id}:metadata`;
const storedDraft = () => JSON.parse(win.localStorage.getItem(draftKey()) ?? 'null');

let root: Root | undefined;
beforeEach(() => {
  provider = 'okta';
  imported = [];
  win.localStorage.clear();
});
afterEach(async () => {
  await act(async () => root?.unmount());
  document.body.replaceChildren();
});

async function open(id = 'okta') {
  provider = id;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  root = createRoot(document.body.appendChild(document.createElement('div')));
  await act(async () => root?.render(
    <QueryClientProvider client={client}><SsoSetupWizard accountId="acc" /></QueryClientProvider>,
  ));
}

function button(label: string): HTMLButtonElement {
  const found = [...document.querySelectorAll('button')].find((el) => el.textContent?.trim().startsWith(label));
  if (!found) throw new Error(`no button "${label}"`);
  return found;
}
const click = (label: string) => act(async () => button(label).click());

/** Opens a step from the rail, the way back and forward through a guide. */
async function goTo(kind: 'metadata-input' | 'import') {
  const index = getProviderGuide(provider, testUiTranslator)?.steps.findIndex((step) => step.kind === kind) ?? -1;
  const step = document.querySelectorAll<HTMLButtonElement>('nav button')[index];
  if (!step) throw new Error(`no ${kind} step`);
  await act(async () => step.click());
}

type Field = HTMLInputElement | HTMLTextAreaElement;
const FIELD_ID = { 'metadata-input': 'sso-idp-metadata', import: 'entra-federation-metadata' };
function metadataField(step: keyof typeof FIELD_ID): Field {
  const field = document.querySelector<Field>(`#${FIELD_ID[step]}`);
  if (!field) throw new Error(`no metadata field on the ${step} step`);
  return field;
}
async function type(field: Field, value: string) {
  await act(async () => {
    const proto = field.tagName === 'TEXTAREA' ? win.HTMLTextAreaElement.prototype : win.HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(field, value);
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
const typeDomain = () => {
  const domain = document.querySelector<HTMLInputElement>('input[placeholder="acme.com"]');
  if (!domain) throw new Error('no domain field');
  return type(domain, ' Example.TEST ');
};

test('a captured URL opens the import form filled in and is what the import sends', async () => {
  await open();
  await goTo('metadata-input');
  expect(button('Continue').disabled).toBe(true);
  await type(metadataField('metadata-input'), 'idp.example.test/metadata');
  expect(button('Continue').disabled).toBe(true);
  await type(metadataField('metadata-input'), ` ${URL_A} `);
  expect(storedDraft()).toEqual({ kind: 'url', value: URL_A });

  await click('Continue');
  expect(metadataField('import').value).toBe(URL_A);
  expect(button('Connect provider').disabled).toBe(true);
  await typeDomain();
  await click('Connect provider');
  expect(imported).toEqual([{
    name: 'Okta', primary_domain: 'example.test', group_claim_name: 'groups',
    auto_create_members: true, auto_provision_groups: true, metadata_url: URL_A,
  }]);
});

test('captured XML keeps its form on the import step and is sent as XML', async () => {
  await open();
  await goTo('metadata-input');
  await click('Manual configuration');
  await type(metadataField('metadata-input'), '<EntityDescriptor />');
  expect(button('Continue').disabled).toBe(true);
  await type(metadataField('metadata-input'), `\n${XML}\n`);
  expect(storedDraft()).toEqual({ kind: 'xml', value: XML });

  await click('Continue');
  expect(metadataField('import').tagName).toBe('TEXTAREA');
  expect(metadataField('import').value).toBe(XML);
  await typeDomain();
  await click('Connect provider');
  expect(imported[0]).toMatchObject({ metadata_xml: XML });
  expect(imported[0]).not.toHaveProperty('metadata_url');
});

test('a URL edited on the import step is what is sent, and never replaces the captured one', async () => {
  win.localStorage.setItem(draftKey(), JSON.stringify({ kind: 'url', value: URL_A }));
  await open();
  await goTo('import');
  await type(metadataField('import'), URL_B);
  expect(storedDraft()).toEqual({ kind: 'url', value: URL_A });
  await typeDomain();
  await click('Connect provider');
  expect(imported[0]).toMatchObject({ metadata_url: URL_B });

  // Back shows the captured value; forward opens the form on it again.
  await goTo('metadata-input');
  expect(metadataField('metadata-input').value).toBe(URL_A);
  await goTo('import');
  expect(metadataField('import').value).toBe(URL_A);
});

test('switching the form keeps both typed values and does not touch the draft', async () => {
  await open();
  await goTo('metadata-input');
  await type(metadataField('metadata-input'), URL_A);
  await click('Manual configuration');
  expect(metadataField('metadata-input').value).toBe('');
  expect(storedDraft()).toEqual({ kind: 'url', value: URL_A });
  await type(metadataField('metadata-input'), XML);
  await click('Dynamic configuration');
  expect(metadataField('metadata-input').value).toBe(URL_A);
  // Continue captures the form on screen.
  await click('Continue');
  expect(storedDraft()).toEqual({ kind: 'url', value: URL_A });

  await click('Paste XML');
  expect(metadataField('import').value).toBe('');
  await typeDomain();
  expect(button('Connect provider').disabled).toBe(true);
  await click('From URL');
  expect(button('Connect provider').disabled).toBe(false);
});

test.each([
  ['broken JSON', '{'],
  ['an unknown kind', JSON.stringify({ kind: 'file', value: URL_A })],
  ['a value that is no string', JSON.stringify({ kind: 'url', value: 7 })],
])('a stored draft with %s is ignored on both steps', async (_name, stored) => {
  win.localStorage.setItem(draftKey(), stored);
  await open();
  for (const step of ['metadata-input', 'import'] as const) {
    await goTo(step);
    expect(metadataField(step).tagName).toBe('INPUT');
    expect(metadataField(step).value).toBe('');
  }
});

test('Google hosts no metadata URL: both steps open on XML, and the metadata step offers nothing else', async () => {
  await open('google');
  await goTo('metadata-input');
  expect(metadataField('metadata-input').tagName).toBe('TEXTAREA');
  expect(document.body.textContent).not.toContain('Dynamic configuration');
  await goTo('import');
  expect(metadataField('import').tagName).toBe('TEXTAREA');
  expect(button('From URL').disabled).toBe(false);
});

test('a cleared draft reopens the metadata step on its form, the import step on the provider default', async () => {
  win.localStorage.setItem(draftKey(), JSON.stringify({ kind: 'xml', value: '' }));
  await open();
  await goTo('metadata-input');
  expect(metadataField('metadata-input').tagName).toBe('TEXTAREA');
  await goTo('import');
  expect(metadataField('import').tagName).toBe('INPUT');
});

test('a draft belongs to one provider, and Start over drops it', async () => {
  win.localStorage.setItem(draftKey('entra'), JSON.stringify({ kind: 'url', value: URL_B }));
  win.localStorage.setItem(draftKey('okta'), JSON.stringify({ kind: 'url', value: URL_A }));
  await open();
  await goTo('import');
  expect(metadataField('import').value).toBe(URL_A);
  await click('Start over');
  const confirm = [...document.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')].at(-1);
  await act(async () => confirm?.click());
  expect(win.localStorage.getItem(draftKey('okta'))).toBeNull();
  expect(win.localStorage.getItem(draftKey('entra'))).not.toBeNull();
  await goTo('import');
  expect(metadataField('import').value).toBe('');
});
