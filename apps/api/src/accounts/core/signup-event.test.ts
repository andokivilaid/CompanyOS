import { beforeEach, expect, mock, test } from 'bun:test';

// Only the transports are replaced: the auth user read, the invitation read and the event queue.
let metadata: Record<string, unknown> = {};
const captured: Array<Record<string, any>> = [];
let sent = Promise.withResolvers<void>();
mock.module('../../shared/supabase', () => ({
  getSupabase: () => ({
    auth: {
      admin: {
        getUserById: async () => ({
          data: {
            user: {
              created_at: new Date().toISOString(),
              app_metadata: { provider: 'google' },
              user_metadata: metadata,
            },
          },
        }),
      },
    },
  }),
}));
mock.module('../../shared/db', () => ({ db: {} }));
mock.module('../../shared/product-analytics', () => ({
  captureProductEvent: (event: Record<string, any>) => {
    captured.push(event);
    sent.resolve();
  },
}));
const { reportSignupWithoutWorkspace } = await import('./signup-event');
const report = async () => {
  reportSignupWithoutWorkspace('11111111-1111-4111-8111-111111111111', 'web');
  await sent.promise;
  return captured[0]!;
};
beforeEach(() => {
  captured.length = 0;
  sent = Promise.withResolvers<void>();
});

test('the sign-up event and the person say where the person came from', async () => {
  metadata = {
    signup_source: { referrer: 'www.google.com', landing_path: '/stories/go-home', utm_source: 'google', utm_campaign: 'c1' },
  };
  const origin = {
    signup_source: 'google',
    signup_referrer: 'www.google.com',
    signup_landing_path: '/stories/go-home',
    signup_utm_source: 'google',
    signup_utm_campaign: 'c1',
  };
  const event = await report();
  expect(event.properties).toEqual({ method: 'google', invited: false, source: 'web', ...origin });
  expect(event.personPropertiesOnce).toEqual({ signup_kind: 'self_serve', ...origin });
});

test('metadata a person wrote by hand sends only valid fields, and none says nothing', async () => {
  metadata = { signup_source: { referrer: 'javascript:alert(1)', utm_source: 'person@example.test' } };
  expect((await report()).properties).toEqual({ method: 'google', invited: false, source: 'web' });
});
