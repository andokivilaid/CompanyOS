import { beforeEach, describe, expect, mock, test } from 'bun:test';

const configState: Record<string, unknown> = {
  KORTIX_URL: 'https://api.acme.com',
  INTERNAL_KORTIX_ENV: 'dev',
  PORT: 8008,
  KORTIX_PREVIEW_BASE_DOMAIN: 'p.acme.com',
};
mock.module('../config', () => ({ config: configState }));
mock.module('../sandbox-proxy/backend', () => ({
  resolveExternalIdFromHostLabel: async () => null,
  listLiveSandboxHostLabels: async () => [],
  // Backend hosts reach their machine through the sandbox ingress; no test here proxies.
  resolveSandboxIngress: async () => {
    throw new Error('no ingress in this test');
  },
  invalidatePreviewLink: () => {},
}));
mock.module('../apps/public-proxy', () => ({ loadPublicAppState: async () => null, listServedAppHosts: async () => [] }));
// The shared list of opened ports (a database table): the default gate reads it through a snapshot set.
mock.module('../sandbox-proxy/preview-ports-in-use', () => ({
  NEW_PREVIEW_PORTS_PER_WEEK: 8,
  notePreviewPortInUse: async () => true,
  listOpenedPreviewPorts: async () => [['sbx-01bbbbbbbbbbbbbbbbbbbbbbbb:9090', 'acct-1']],
}));
// The weekly budget of new certificate names (certificate-names.ts, its own tests): a fake that records each ask.
type Name = { hostname: string; kind: 'app' | 'preview'; accountId: string };
let namesLeft = Number.POSITIVE_INFINITY;
const nameAsks: Name[] = [];
mock.module('./certificate-names', () => ({
  NEW_CERTIFICATE_NAMES_PER_WEEK: 20,
  NEW_CERTIFICATE_NAMES_PER_ACCOUNT_PER_WEEK: 8,
  approveCertificateName: async (name: Name) => {
    nameAsks.push(name);
    if (namesLeft <= 0) return false;
    namesLeft -= 1;
    return true;
  },
}));

const { createEdgeApp, edgeTlsCheckStatus, previewTlsCheckStatus } = await import('./tls-check');

const LABEL = 'sbx-01bbbbbbbbbbbbbbbbbbbbbbbb';
const exists = async (label: string) => label === LABEL;
// The ports members opened and the account that owns each sandbox (a shared
// table in production): 8081, the port the host tests below ask about.
const opened = new Map<string, string>([[`${LABEL}:8081`, 'acct-1']]);
const openedPorts = async (label: string, port: number) => opened.get(`${label}:${port}`) ?? null;
const open = (label: string, port: number) => opened.set(`${label}:${port}`, 'acct-1');
/** No custom domain is connected: the custom-domain check never reads the database. */
const noCustomDomain = async () => false;

beforeEach(() => {
  configState.KORTIX_PREVIEW_BASE_DOMAIN = 'p.acme.com';
  configState.KORTIX_PREVIEW_BASE_DOMAIN_ALIASES = undefined;
  configState.INTERNAL_KORTIX_ENV = 'dev';
});

describe('previewTlsCheckStatus', () => {
  test('issues for a preview host whose sandbox exists', async () => {
    expect(await previewTlsCheckStatus(`dev-p8081-${LABEL}.p.acme.com`, exists, openedPorts)).toBe(200);
  });

  test('refuses a hostname that is not a preview shape', async () => {
    for (const host of ['acme.com', 'api.acme.com', 'random.p.acme.com', 'dev-p8081-x.evil.com', '']) {
      expect(await previewTlsCheckStatus(host, exists, openedPorts)).toBe(403);
    }
  });

  test('refuses another environment’s label — it is not this instance to serve', async () => {
    expect(await previewTlsCheckStatus(`prod-p8081-${LABEL}.p.acme.com`, exists, openedPorts)).toBe(403);
  });

  test('a well-formed host for a sandbox that does not exist gets no certificate', async () => {
    expect(await previewTlsCheckStatus('dev-p8081-sbx-nope.p.acme.com', exists, openedPorts)).toBe(404);
  });

  test('a local preview needs no ACME and no lookup', async () => {
    let asked = 0;
    const counted = async () => { asked += 1; return true; };
    expect(await previewTlsCheckStatus(`p8081-${LABEL}.localhost`, counted)).toBe(200);
    expect(asked).toBe(0);
  });

  test('refuses everything when this instance serves no preview domain', async () => {
    configState.KORTIX_PREVIEW_BASE_DOMAIN = undefined;
    expect(await previewTlsCheckStatus(`dev-p8081-${LABEL}.p.acme.com`, exists, openedPorts)).toBe(403);
  });
});

describe('edgeTlsCheckStatus — one gate for both wildcard families', () => {
  const appAccount = async () => 'acct-1';

  test('answers for a preview host', async () => {
    expect(await edgeTlsCheckStatus(`dev-p8081-${LABEL}.p.acme.com`, { appAccount, sandboxExists: exists, previewPorts: openedPorts, customDomain: noCustomDomain })).toBe(200);
  });

  test('answers for an App host', async () => {
    expect(
      await edgeTlsCheckStatus('dev-store-aaaaaaaaaaaaaaaa.apps.acme.com', { appAccount, sandboxExists: exists, previewPorts: openedPorts, customDomain: noCustomDomain }),
    ).toBe(200);
  });

  test('refuses a hostname belonging to neither family', async () => {
    expect(await edgeTlsCheckStatus('anything.acme.com', { appAccount, sandboxExists: exists, previewPorts: openedPorts, customDomain: noCustomDomain })).toBe(403);
  });

  test('an App host for a missing App still refuses, without falling through to previews', async () => {
    expect(
      await edgeTlsCheckStatus('dev-store-aaaaaaaaaaaaaaaa.apps.acme.com', {
        appAccount: async () => null,
        sandboxExists: exists,
        previewPorts: openedPorts,
      }),
    ).toBe(404);
  });
});

describe('GET /tls-check', () => {
  const app = createEdgeApp({ appAccount: async () => 'acct-1', sandboxExists: exists, previewPorts: openedPorts, customDomain: noCustomDomain });

  test('200 with a body Caddy accepts', async () => {
    const res = await app.request(`/tls-check?domain=dev-p8081-${LABEL}.p.acme.com`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  test('403 for a hostname this instance does not serve', async () => {
    expect((await app.request('/tls-check?domain=evil.com')).status).toBe(403);
  });

  test('403 with no domain at all', async () => {
    expect((await app.request('/tls-check')).status).toBe(403);
  });

  test('404 for a well-formed preview host with no sandbox', async () => {
    expect((await app.request('/tls-check?domain=dev-p8081-sbx-nope.p.acme.com')).status).toBe(404);
  });
});

describe('preview certificates per sandbox', () => {
  test('a port gets a certificate only once a member opened it or a share link to it resolved', async () => {
    const ask = (port: number) => previewTlsCheckStatus(`dev-p${port}-${LABEL}.p.acme.com`, exists, openedPorts);
    expect(await ask(5173)).toBe(404);
    open(LABEL, 5173);
    expect(await ask(5173)).toBe(200);
    expect(await ask(5174)).toBe(404);
    // An opened port of a sandbox that serves nothing any more: refused.
    open('sbx-nope', 5173);
    expect(await previewTlsCheckStatus('dev-p5173-sbx-nope.p.acme.com', exists, openedPorts)).toBe(404);
  });

  test('the gate reads the ports every replica noted', async () => {
    expect(await previewTlsCheckStatus(`dev-p9090-${LABEL}.p.acme.com`, exists)).toBe(200);
  });

  test("an opened port whose name is new waits when the week's budget of new names is spent", async () => {
    open(LABEL, 7000);
    namesLeft = 0;
    try {
      expect(await previewTlsCheckStatus(`dev-p7000-${LABEL}.p.acme.com`, exists, openedPorts)).toBe(404);
    } finally {
      namesLeft = Number.POSITIVE_INFINITY;
    }
    expect(await previewTlsCheckStatus(`dev-p7000-${LABEL}.p.acme.com`, exists, openedPorts)).toBe(200);
    // A port nobody opened never reaches the budget, so a flood costs no database query.
    nameAsks.length = 0;
    for (let port = 20_000; port < 20_100; port++) await previewTlsCheckStatus(`dev-p${port}-${LABEL}.p.acme.com`, exists, openedPorts);
    expect(nameAsks).toEqual([]);
  });

  test('every spelling of one host spends one name; a spelling the CA would see as another name is refused', async () => {
    open(LABEL, 5175);
    nameAsks.length = 0;
    const canonical = `dev-p5175-${LABEL}.p.acme.com`;
    for (const spelling of [canonical, `${canonical}.`, `${canonical}:443`, `${canonical}.:1`, canonical.toUpperCase()]) {
      expect(await previewTlsCheckStatus(spelling, exists, openedPorts)).toBe(200);
    }
    expect(new Set(nameAsks.map((name) => name.hostname))).toEqual(new Set([canonical]));
    expect(nameAsks[0]).toEqual({ hostname: canonical, kind: 'preview', accountId: 'acct-1' });
    expect(await previewTlsCheckStatus(`dev-p05175-${LABEL}.p.acme.com`, exists, openedPorts)).toBe(404);
  });
});

describe('App host certificates', () => {
  const HOST = 'dev-store-aaaaaaaaaaaaaaaa.apps.acme.com';
  const appAccount = async (label: string) => (label === 'dev-store-aaaaaaaaaaaaaaaa' ? 'acct-app' : null);

  test("an App host spends its account's App budget, under the one spelling the CA sees", async () => {
    nameAsks.length = 0;
    expect(await edgeTlsCheckStatus(HOST.toUpperCase() + '.', { appAccount, customDomain: noCustomDomain })).toBe(200);
    expect(nameAsks).toEqual([{ hostname: HOST, kind: 'app', accountId: 'acct-app' }]);
  });

  test('a new App host past the budget gets no certificate; an App nobody serves never reaches the budget', async () => {
    namesLeft = 0;
    try {
      expect(await edgeTlsCheckStatus(HOST, { appAccount, customDomain: noCustomDomain })).toBe(404);
    } finally {
      namesLeft = Number.POSITIVE_INFINITY;
    }
    nameAsks.length = 0;
    expect(await edgeTlsCheckStatus('dev-store-bbbbbbbbbbbbbbbb.apps.acme.com', { appAccount, customDomain: noCustomDomain })).toBe(404);
    expect(nameAsks).toEqual([]);
  });
});

describe('GET /tls-check under a flood', () => {
  const APP_HOST = 'dev-store-aaaaaaaaaaaaaaaa.apps.acme.com';

  test('the gate keeps no budget: made-up App, preview and custom names leave every real host answering 200', async () => {
    // Caddy's ask carries no client address, so every ask comes from one client.
    const app = createEdgeApp({
      appAccount: async (label) => (label === 'dev-store-aaaaaaaaaaaaaaaa' ? 'acct-1' : null),
      sandboxExists: exists,
      previewPorts: openedPorts,
      customDomain: async (hostname) => hostname === 'app.shop.example',
    });
    for (let i = 0; i < 300; i++) {
      const n = i.toString(16).padStart(16, '0');
      expect((await app.request(`/tls-check?domain=dev-store-${n}.apps.acme.com`)).status).toBe(404);
      expect((await app.request(`/tls-check?domain=dev-p8081-sbx-${n}.p.acme.com`)).status).toBe(404);
      expect((await app.request(`/tls-check?domain=x${i}.example.org`)).status).toBe(403);
    }
    expect((await app.request(`/tls-check?domain=${APP_HOST}`)).status).toBe(200);
    expect((await app.request(`/tls-check?domain=dev-p8081-${LABEL}.p.acme.com`)).status).toBe(200);
    expect((await app.request('/tls-check?domain=app.shop.example')).status).toBe(200);
  });
});

describe('alias base domains (self-host domain move)', () => {
  test('issues for a preview host under an alias base, and only for a real sandbox', async () => {
    configState.KORTIX_PREVIEW_BASE_DOMAIN_ALIASES = 'p.old-acme.cloud';
    expect(await previewTlsCheckStatus(`dev-p8081-${LABEL}.p.old-acme.cloud`, exists, openedPorts)).toBe(200);
    expect(await previewTlsCheckStatus('dev-p8081-sbx-01cccccccccccccccccccccccc.p.old-acme.cloud', exists, openedPorts)).toBe(404);
    expect(await previewTlsCheckStatus(`dev-p8081-${LABEL}.p.unrelated.cloud`, exists, openedPorts)).toBe(403);
  });
});
