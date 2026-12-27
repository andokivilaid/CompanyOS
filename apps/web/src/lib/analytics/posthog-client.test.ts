/**
 * The init contract for what PostHog may do on its own. Session replay never
 * starts from remote config: the app decides per session, and a recording
 * hides text on private pages. Surveys are off: PostHog's own display fired
 * the acquisition survey over the create-first-workspace landing of a
 * zero-workspace account (dogfood signature
 * `dogfood:auth-signup-onboarding:survey-modal-blocks-first-landing`), and the
 * app asks that question itself (`SignupQuestions`).
 */
import { describe, expect, mock, test } from 'bun:test';

type InitConfig = Record<string, unknown>;
const inits: InitConfig[] = [];

mock.module('posthog-js/dist/module.no-external', () => ({
  default: {
    init: (_key: string, config: InitConfig) => inits.push(config),
    set_config: (_config: InitConfig) => {},
    onSessionId: () => () => {},
    get_session_id: () => '019a9b2c-0000-7000-8000-000000000000',
    sessionRecordingStarted: () => false,
    startSessionRecording: () => {},
    stopSessionRecording: () => {},
  },
}));
mock.module('posthog-js/dist/posthog-recorder', () => ({}));

// Browser-shaped globals as small as `start()` reads: a localhost run (which
// reports with the local key), no consent cookie, and a consent listener
// target. `start()` refuses a server window, so the shim comes first.
const windowStub = {
  location: {
    hostname: 'localhost',
    origin: 'http://localhost:3000',
    pathname: '/workspaces',
    protocol: 'http:',
  },
};
const documentStub = {
  cookie: '',
  addEventListener: (_listenerType: string, _listener: () => void) => {},
};
Object.assign(globalThis, { window: windowStub, document: documentStub });
process.env.NEXT_PUBLIC_POSTHOG_KEY = 'phc_client_test_key';

const { startPostHog } = await import('./posthog-client');

describe('startPostHog — no PostHog surveys', () => {
  test('the init starts, with the local project', async () => {
    await expect(startPostHog(null)).resolves.toBeDefined();
    expect(inits).toHaveLength(1);
  });

  test('a survey never covers a page', () => {
    expect(inits[0]?.disable_surveys).toBe(true);
  });
});

describe('startPostHog — the session replay contract', () => {
  type Recording = {
    maskAllInputs?: boolean;
    maskTextFn?: (text: string, element?: HTMLElement) => string;
    maskAttributeFn?: (name: string, value: string) => string;
  };
  const recording = () => inits[0]?.session_recording as Recording;

  test('recording is off at init: the app starts it per session', () => {
    expect(inits[0]?.disable_session_recording).toBe(true);
    expect(recording().maskAllInputs).toBe(true);
  });

  /** A text node's parent, inside or outside a message (`REPLAY_CONTENT_SELECTOR`). */
  const element = (inContent: boolean) =>
    ({ closest: () => (inContent ? {} : null) }) as unknown as HTMLElement;

  test('on a private page the recording hides text and text-bearing attributes', () => {
    expect(recording().maskTextFn?.('Zephyrine roadmap', element(false))).toBe('********* *******');
    expect(recording().maskAttributeFn?.('title', 'Zephyrine roadmap')).toBe('***');
    expect(recording().maskAttributeFn?.('class', 'flex')).toBe('flex');
  });

  test('our interface text from the English catalog stays readable', () => {
    expect(recording().maskTextFn?.('Available', element(false))).toBe('Available');
    expect(recording().maskTextFn?.('API key · 14 models', element(false))).toBe(
      'API key · 14 models',
    );
    expect(recording().maskAttributeFn?.('aria-label', 'Show more')).toBe('Show more');
  });

  test('inside a message or document even our interface text is hidden', () => {
    expect(recording().maskTextFn?.('Available', element(true))).toBe('*********');
  });

  test('click text reaches before_send, which keeps only interface text on private pages', () => {
    expect(inits[0]?.mask_all_text).toBe(false);
    expect(inits[0]?.mask_all_element_attributes).toBe(true);
  });
});
