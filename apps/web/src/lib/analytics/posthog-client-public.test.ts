/**
 * A public page starts PostHog without the index of our interface text (it
 * reads the whole catalog). Until a masked page builds it, a recording hides
 * every text; after that, our own interface text shows.
 */
import { expect, mock, test } from 'bun:test';

type Recording = { maskTextFn: (text: string, element?: HTMLElement) => string };
let recording: Recording | undefined;
const client = {
  init: (_key: string, config: { session_recording: Recording }) => {
    recording = config.session_recording;
  },
  set_config: () => {},
  onSessionId: () => () => {},
  get_session_id: () => '019a9b2c-0000-7000-8000-000000000000',
  sessionRecordingStarted: () => false,
  startSessionRecording: () => {},
  stopSessionRecording: () => {},
};
mock.module('posthog-js/dist/module.no-external', () => ({ default: client }));
mock.module('posthog-js/dist/posthog-recorder', () => ({}));

const location = { hostname: 'localhost', origin: 'http://localhost:3000', pathname: '/', protocol: 'http:' };
Object.assign(globalThis, {
  window: { location },
  document: { cookie: '', addEventListener: () => {}, documentElement: { lang: 'en' } },
});
process.env.NEXT_PUBLIC_POSTHOG_KEY = 'phc_client_test_key';

const { startPostHog, syncPostHogPage } = await import('./posthog-client');

test('after a public landing, a masked page hides every text until our interface text is indexed', async () => {
  const posthog = await startPostHog(null);
  if (!posthog || !recording) throw new Error('PostHog did not start');
  expect(recording.maskTextFn('Available')).toBe('Available');

  // The visitor signs in: the first private page asks for the index.
  location.pathname = '/workspaces';
  syncPostHogPage(posthog, location.pathname);
  expect(recording.maskTextFn('Available')).toBe('*********');
  for (let i = 0; i < 200 && recording.maskTextFn('Available') !== 'Available'; i += 1) await Bun.sleep(5);
  expect(recording.maskTextFn('Available')).toBe('Available');
  expect(recording.maskTextFn('Zephyrine')).toBe('*********');
});
