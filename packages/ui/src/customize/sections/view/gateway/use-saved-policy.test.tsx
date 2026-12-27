import { afterEach, beforeEach, expect, test } from 'bun:test';
import { Window } from 'happy-dom';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { GatewayProjectRoutingPolicy } from '@kortix/sdk';

import { useSavedPolicy } from './use-saved-policy';

const win = new Window({ url: 'https://example.test/' });
for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node']) {
  Object.defineProperty(globalThis, key, { value: Reflect.get(win, key), configurable: true });
}
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });

/** Synthetic policies told apart by their image model. */
const policy = (visionModel: string | null): GatewayProjectRoutingPolicy => ({
  defaultModel: null,
  visionModel,
  defaultFallback: null,
  rules: [],
});

let root: Root;
let sent: (string | null)[];
let answers: ReturnType<typeof Promise.withResolvers<void>>[];
let undo: (() => void) | undefined;
let errors: unknown[];
let hook: ReturnType<typeof useSavedPolicy>;
let setStored: (policy: GatewayProjectRoutingPolicy) => void;

function Host() {
  const [stored, set] = React.useState(policy('a'));
  const current = useSavedPolicy({
    stored,
    signature: (p) => String(p.visionModel),
    save: async (next) => {
      sent.push(next.visionModel);
      const answer = Promise.withResolvers<void>();
      answers.push(answer);
      await answer.promise;
      set(next);
    },
    onSaved: (fn) => { undo = fn; },
    onError: (error) => errors.push(error),
  });
  React.useLayoutEffect(() => {
    setStored = set;
    hook = current;
  });
  return null;
}
const tick = (ms = 5) => act(async () => { await Bun.sleep(ms); });
const edit = (model: string, options?: { wait?: number }) => act(async () => hook.edit(policy(model), options));
const answer = async (index: number, error?: Error) => {
  if (error) answers[index]!.reject(error);
  else answers[index]!.resolve();
  await tick();
};

beforeEach(async () => {
  sent = [];
  answers = [];
  errors = [];
  undo = undefined;
  root = createRoot(document.createElement('div'));
  await act(async () => root.render(<Host />));
});
afterEach(async () => {
  await act(async () => root.unmount());
});

test('an edit shows at once, saves, and Undo saves the policy from before it', async () => {
  await edit('b');
  expect(hook.draft?.visionModel).toBe('b');
  await tick();
  expect(sent).toEqual(['b']);
  await answer(0);
  await act(async () => undo!());
  await tick();
  expect(hook.draft?.visionModel).toBe('a');
  expect(sent).toEqual(['b', 'a']);
  await answer(1);
});

test('edits made during a save go out once, in order, and one Undo covers them all', async () => {
  await edit('b');
  await tick();
  await edit('c');
  await edit('d');
  await tick();
  expect(sent).toEqual(['b']);
  await answer(0);
  expect(sent).toEqual(['b', 'd']);
  expect(hook.draft?.visionModel).toBe('d');
  await answer(1);
  await act(async () => undo!());
  await tick();
  expect(sent).toEqual(['b', 'd', 'a']);
  await answer(2);
});

test('a failed save goes back to the stored policy and reports the reason', async () => {
  await edit('b');
  await tick();
  await answer(0, new Error('synthetic failure'));
  expect(hook.draft?.visionModel).toBe('a');
  expect(errors).toHaveLength(1);
  expect(undo).toBeUndefined();
});

test('a slider saves once, when it stops', async () => {
  for (const step of ['b', 'c', 'd']) await edit(step, { wait: 20 });
  expect(sent).toEqual([]);
  await tick(40);
  expect(sent).toEqual(['d']);
  await answer(0);
});

test('a change from somewhere else replaces the draft between saves, never during one', async () => {
  await act(async () => setStored(policy('elsewhere')));
  expect(hook.draft?.visionModel).toBe('elsewhere');
  await edit('b');
  await act(async () => setStored(policy('late')));
  expect(hook.draft?.visionModel).toBe('b');
  await tick();
  await answer(0);
});

test('leaving the page sends the edit that is still waiting', async () => {
  await edit('b', { wait: 1000 });
  await act(async () => root.unmount());
  expect(sent).toEqual(['b']);
  answers[0]!.resolve();
  root = createRoot(document.createElement('div'));
});
