import { afterEach, describe, expect, setSystemTime, test } from 'bun:test';

import { createSessionCommitted, forgetSessionCreate, type CreateSessionDeps } from './create-session';

/** The fields of the SDK's `ApiError` the rule reads. This package cannot import the SDK. */
class ApiError extends Error {
  readonly status?: number;
  readonly code?: string;
  constructor(message: string, fields: { status?: number; code?: string } = {}) {
    super(message);
    this.status = fields.status;
    this.code = fields.code;
  }
}

const INPUT = { session_id: 'ses_1', initial_prompt: 'hello' };
const noSleep = async () => {};

function fakeDeps(opts: { create: () => Promise<unknown>; read?: () => Promise<unknown> }) {
  const calls = { create: [] as unknown[], read: [] as string[] };
  const deps = {
    create: async (input: unknown) => {
      calls.create.push(input);
      return opts.create();
    },
    read: async (id: string) => {
      calls.read.push(id);
      return opts.read ? opts.read() : null;
    },
    sleep: noSleep,
  };
  return { deps, calls };
}

describe('createSessionCommitted', () => {
  test('success returns the client id and never reads', async () => {
    const { deps, calls } = fakeDeps({ create: async () => ({ session_id: 'ses_1' }) });
    await expect(createSessionCommitted('project', deps, INPUT)).resolves.toBe('ses_1');
    expect(calls.create).toEqual([INPUT]);
    expect(calls.read).toHaveLength(0);
  });

  test('ambiguous failure that committed returns the id', async () => {
    const { deps, calls } = fakeDeps({
      create: async () => {
        throw { code: 'TIMEOUT' };
      },
      read: async () => ({ session_id: 'ses_1' }),
    });
    await expect(createSessionCommitted('project', deps, INPUT)).resolves.toBe('ses_1');
    expect(calls.read).toEqual(['ses_1']);
  });

  test('ambiguous failure that did not commit rethrows the original error', async () => {
    const original = { code: 'request_deadline', message: 'deadline' };
    const { deps, calls } = fakeDeps({
      create: async () => {
        throw original;
      },
      read: async () => null,
    });
    await expect(createSessionCommitted('project', deps, INPUT)).rejects.toBe(original);
    expect(calls.read.length).toBeGreaterThan(0);
  });

  test('a refusal (402) rethrows without reading', async () => {
    const refusal = new ApiError('Subscription required', { status: 402, code: 'subscription_required' });
    const { deps, calls } = fakeDeps({
      create: async () => {
        throw refusal;
      },
      read: async () => ({ session_id: 'ses_1' }),
    });
    await expect(createSessionCommitted('no-subscription', deps, INPUT)).rejects.toBe(refusal);
    expect(calls.read).toHaveLength(0);
  });
});

test('a create the phone sent twice answers 409 and its session is used', async () => {
  // Android's HTTP client replays a POST whose reused connection was cut.
  const { deps, calls } = fakeDeps({
    create: async () => { throw new ApiError('exists', { status: 409, code: 'session_already_exists' }); },
    read: async () => ({ session_id: 'ses_1' }),
  });
  await expect(createSessionCommitted('replayed', deps, INPUT)).resolves.toBe('ses_1');
  expect(calls).toEqual({ create: [INPUT], read: ['ses_1'] });
});

describe('the same create sent again', () => {
  afterEach(() => setSystemTime());

  const retry = (project: string, deps: ReturnType<typeof fakeDeps>['deps'], input = INPUT) =>
    createSessionCommitted(project, deps, { ...input, session_id: 'ses_2' });
  const dropped = () => new ApiError('Network request failed');
  const notFound = () => new ApiError('Session not found', { status: 404 });

  /** One send that fails with `error`, in a project of its own. */
  async function failOnce(project: string, error: unknown) {
    const { deps } = fakeDeps({ create: async () => { throw error; } });
    await expect(createSessionCommitted(project, deps, INPUT)).rejects.toBe(error);
  }

  test('a dropped create that committed returns its session without a second create', async () => {
    await failOnce('committed', dropped());
    const { deps, calls } = fakeDeps({ create: async () => ({}), read: async () => ({ session_id: 'ses_1' }) });
    await expect(retry('committed', deps)).resolves.toBe('ses_1');
    expect(calls).toEqual({ create: [], read: ['ses_1'] });
  });

  test('a dropped create that never committed is created under its first id', async () => {
    await failOnce('uncommitted', new ApiError('Bad gateway', { status: 502 }));
    const { deps, calls } = fakeDeps({ create: async () => ({}), read: async () => { throw notFound(); } });
    await expect(retry('uncommitted', deps)).resolves.toBe('ses_1');
    expect(calls.create).toEqual([INPUT]);
  });

  test('a first create that commits after the read answers 409 and is used', async () => {
    await failOnce('late-commit', dropped());
    let reads = 0;
    const { deps, calls } = fakeDeps({
      create: async () => { throw new ApiError('exists', { status: 409, code: 'session_already_exists' }); },
      read: async () => { reads += 1; if (reads === 1) throw notFound(); return { session_id: 'ses_1' }; },
    });
    await expect(retry('late-commit', deps)).resolves.toBe('ses_1');
    expect(calls.create).toHaveLength(1);
  });

  test('a retry that also gets no answer keeps the id for the next send', async () => {
    await failOnce('offline', dropped());
    const offline = fakeDeps({ create: async () => { throw dropped(); }, read: async () => { throw dropped(); } });
    await expect(retry('offline', offline.deps)).rejects.toThrow('Network request failed');
    const online = fakeDeps({ create: async () => ({}), read: async () => ({ session_id: 'ses_1' }) });
    await expect(retry('offline', online.deps)).resolves.toBe('ses_1');
  });

  test('a refused retry says nothing about the first create: its session is still found', async () => {
    await failOnce('refused-retry', dropped());
    const refusal = new ApiError('Subscription required', { status: 402 });
    const early = fakeDeps({ create: async () => { throw refusal; }, read: async () => { throw notFound(); } });
    await expect(retry('refused-retry', early.deps)).rejects.toBe(refusal);
    const { deps, calls } = fakeDeps({ create: async () => ({}), read: async () => ({ session_id: 'ses_1' }) });
    await expect(retry('refused-retry', deps)).resolves.toBe('ses_1');
    expect(calls.create).toHaveLength(0);
  });

  test('a taken id whose session cannot be read is not taken for a deleted one', async () => {
    await failOnce('unreadable', dropped());
    const forbidden = new ApiError('Forbidden', { status: 403 });
    const { deps, calls } = fakeDeps({
      create: async () => { throw new ApiError('exists', { status: 409, code: 'session_already_exists' }); },
      read: async () => { throw forbidden; },
    });
    await expect(retry('unreadable', deps)).rejects.toBe(forbidden);
    expect(calls.create).toEqual([INPUT]);
  });

  test('another project, a refused create and a create older than 10 minutes get a new id', async () => {
    const { deps, calls } = fakeDeps({ create: async () => ({}), read: async () => ({ session_id: 'ses_1' }) });
    await failOnce('here', dropped());
    await expect(retry('elsewhere', deps)).resolves.toBe('ses_2');
    await failOnce('refused', new ApiError('Subscription required', { status: 402 }));
    await expect(retry('refused', deps)).resolves.toBe('ses_2');
    await failOnce('old', dropped());
    setSystemTime(Date.now() + 10 * 60_000);
    await expect(retry('old', deps)).resolves.toBe('ses_2');
    expect(calls.read).toHaveLength(0);
  });

  test('the same words after an answered create are a new session', async () => {
    const { deps } = fakeDeps({ create: async () => ({}), read: async () => ({ session_id: 'ses_1' }) });
    await expect(createSessionCommitted('repeat', deps, INPUT)).resolves.toBe('ses_1');
    await expect(retry('repeat', deps)).resolves.toBe('ses_2');
  });
});

/** What the web hook adds to the rule. */
describe('host options', () => {
  type Deps = CreateSessionDeps<typeof INPUT>;
  const dropped = () => new ApiError('Network request failed');
  const taken = () => new ApiError('exists', { status: 409, code: 'session_already_exists' });
  const notFound = () => new ApiError('Session not found', { status: 404 });

  test('keepId: a repeat finds the created session until the caller forgets it', async () => {
    const created: string[] = [];
    const deps: Deps = {
      create: async (input) => created.push(input.session_id),
      read: async (id) => created.includes(id),
      keepId: true,
      sleep: noSleep,
    };
    const send = (id: string) => createSessionCommitted('keep-id', deps, { ...INPUT, session_id: id });
    expect(await send('ses_1')).toBe('ses_1');
    expect(await send('ses_2')).toBe('ses_1');
    forgetSessionCreate('keep-id');
    expect(await send('ses_3')).toBe('ses_3');
    expect(created).toEqual(['ses_1', 'ses_3']);
  });

  test('onId names the id of each try before its first request; only the settling read shows errors', async () => {
    const steps: string[] = [];
    let answers: Array<Error | null> = [dropped(), taken(), null];
    const deps: Deps = {
      onId: (id) => steps.push(`id ${id}`),
      create: async ({ session_id }) => {
        steps.push(`create ${session_id}`);
        const [answer, ...rest] = answers;
        answers = rest;
        if (answer) throw answer;
      },
      read: async (id, { showErrors }) => {
        steps.push(`read ${id}${showErrors ? ' showing errors' : ''}`);
        throw notFound();
      },
      sleep: noSleep,
    };
    await expect(createSessionCommitted('on-id', deps, INPUT)).rejects.toThrow('Network request failed');
    expect(await createSessionCommitted('on-id', deps, { ...INPUT, session_id: 'ses_2' })).toBe('ses_2');
    expect(steps).toEqual([
      'id ses_1',
      'create ses_1',
      'id ses_1',
      'read ses_1',
      'create ses_1',
      'read ses_1 showing errors',
      'id ses_2',
      'create ses_2',
    ]);
  });

  test('a first create whose id is taken by no session uses a minted id, or throws without one', async () => {
    const created: string[] = [];
    const deps: Deps = {
      create: async ({ session_id }) => {
        created.push(session_id);
        if (session_id === 'ses_1') throw taken();
      },
      read: async () => { throw notFound(); },
      sleep: noSleep,
    };
    await expect(createSessionCommitted('no-mint', deps, INPUT)).rejects.toThrow('Session not found');
    expect(await createSessionCommitted('mint', { ...deps, mintId: () => 'ses_9' }, INPUT)).toBe('ses_9');
    expect(created).toEqual(['ses_1', 'ses_1', 'ses_9']);
  });
});
