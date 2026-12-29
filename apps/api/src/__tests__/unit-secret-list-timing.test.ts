import { afterEach, expect, mock, spyOn, test } from 'bun:test';
import { Hono } from 'hono';

let clock = 0;
let savedHit = true;
let failManifest = false;
const config = { env: { required: ['API_KEY'], optional: [] }, manifest_raw: 'env: [API_KEY]' };
const access = await import('../projects/lib/access');
mock.module('../projects/lib/access', () => ({ ...access,
  loadProjectForUser: async () => ({ row: { projectId: '33333333-3333-4333-8333-333333333333', accountId: '44444444-4444-4444-8444-444444444444', manifestPath: 'kortix.yaml' }, userId: '11111111-1111-4111-8111-111111111111' }),
  assertProjectCapability: async () => {},
  projectCapabilityAllowed: async () => { clock += 100; return false; },
}));
const saved = await import('../projects/config-summary/service');
mock.module('../projects/config-summary/service', () => ({ ...saved,
  savedProjectConfig: async () => { clock += 700; return savedHit ? { config } : null; },
}));
const git = await import('../projects/lib/git');
mock.module('../projects/lib/git', () => ({ ...git,
  withProjectGitAuth: async (row: unknown) => { clock += 20; return row; },
}));
const configLoader = await import('../projects/git');
mock.module('../projects/git', () => ({ ...configLoader,
  loadProjectConfig: async () => { clock += 600; if (failManifest) throw new Error('read unavailable'); return config; },
}));
const resources = await import('../projects/lib/project-resources');
mock.module('../projects/lib/project-resources', () => ({ ...resources,
  unreadConfigOf: async () => { clock += 3100; return null; },
}));
const personal = await import('../projects/lib/personal-resources');
mock.module('../projects/lib/personal-resources', () => ({ ...personal, requestPersonalOwner: async () => null }));
const serializers = await import('../projects/lib/serializers');
mock.module('../projects/lib/serializers', () => ({ ...serializers, loadSecretViewsForUser: async () => [] }));
const sharing = await import('../projects/lib/connection-sharing');
mock.module('../projects/lib/connection-sharing', () => ({ ...sharing, loadConnectionSharing: async () => new Map() }));
const audience = await import('../projects/lib/secret-audience');
mock.module('../projects/lib/secret-audience', () => ({ ...audience,
  secretAudienceSubject: async () => ({}), loadSecretReach: async () => () => 'in',
}));
const { projectsApp } = await import('../projects/lib/app');
(await import('../projects/routes/secrets')).registerSecretsRoutes();
afterEach(() => mock.restore());

for (const mode of ['saved', 'fallback', 'error']) {
  test(`slow secret listing attributes ${mode} work to its own stage`, async () => {
    clock = 0;
    savedHit = mode === 'saved';
    failManifest = mode === 'error';
    spyOn(performance, 'now').mockImplementation(() => clock);
    const warn = spyOn(console, 'warn').mockImplementation(() => {});
    const app = new Hono();
    app.route('/v1/workspaces', projectsApp);
    const response = await app.request('/v1/workspaces/33333333-3333-4333-8333-333333333333/secrets');
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ manifest_status: failManifest ? 'error' : 'loaded', required: failManifest ? [] : ['API_KEY'] });
    const slow = warn.mock.calls.find(([message]) => message === '[projects] secrets: slow read');
    expect(slow?.[1]).toMatchObject({
      capability_ms: 0, manage_capability_ms: 100, saved_config_ms: 700,
      config_source: savedHit ? 'saved' : 'fallback',
      git_auth_ms: savedHit ? 0 : 20, manifest_ms: savedHit ? 0 : 600,
      unread_config_ms: 3100, secrets_ms: 0,
    });
  });
}
