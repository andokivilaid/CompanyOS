import { describe, expect, mock, test } from 'bun:test';
import { createElement, type ComponentProps } from 'react';
import { act, create } from 'react-test-renderer';

import type { SessionChatInput } from './session-chat-input';

Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { value: true, configurable: true });

// The composer this host wraps: its props are the whole contract under test.
let inner!: ComponentProps<typeof SessionChatInput>;
const realInput = await import('./session-chat-input');
mock.module('./session-chat-input', () => ({
  ...realInput,
  SessionChatInput: (props: typeof inner) => {
    inner = props;
    return null;
  },
}));
const sdkReact = await import('@kortix/sdk/react');
const noop = () => undefined;
let pendingSwitch: Promise<boolean> | null = null;
let currentKey: { providerID: string; modelID: string } | undefined;
let fromSession = false;
let selectionOptions: Parameters<typeof sdkReact.useSessionModelSelection>[0] | undefined;
mock.module('@kortix/sdk/react', () => ({
  ...sdkReact,
  useRuntimeAgents: () => ({ data: [] }),
  useRuntimeProviders: () => ({ data: undefined, isLoading: false }),
  useRuntimeConfig: () => ({ data: undefined }),
  useRuntimeCommands: () => ({ data: [] }),
  useProjectConfig: () => ({
    skills: [
      { name: 'research', path: 'skills/research/SKILL.md', description: 'Research a topic' },
    ],
    commands: [{ name: 'review', path: 'commands/review.md', description: 'Review changes' }],
  }),
  useSessionModelSelection: (options: typeof selectionOptions) => (selectionOptions = options, {
    agent: { set: noop, current: undefined, list: [], pendingSwitch: () => pendingSwitch },
    model: {
      set: noop,
      currentKey,
      fromSession,
      list: [],
      variant: { set: noop, current: undefined },
    },
  }),
}));

const { ComposerChatInput } = await import('./composer-chat-input');

// KRTX-2553: a chat's first message dropped its `@` mentions here (the wrapper
// ignored them), so the agent got only `@label`, with no path to open.
describe('ComposerChatInput, a first message', () => {
  test('sends its @file and @agent mentions as reference blocks in the text', async () => {
    const sent: string[] = [];
    await act(async () => {
      create(
        createElement(ComposerChatInput, {
          projectId: 'synthetic-project',
          onSend: async (text: string) => {
            sent.push(text);
          },
        } as ComponentProps<typeof ComposerChatInput>),
      );
    });
    await act(async () => {
      await inner.onSend('read @README.md, then ask @reviewer', undefined, [
        { kind: 'file', label: 'README.md' },
        { kind: 'agent', label: 'reviewer' },
      ]);
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain('read @README.md, then ask @reviewer');
    expect(sent[0]).toContain('<file_ref path="README.md" name="README.md" />');
    expect(sent[0]).toContain('<agent_ref name="reviewer" />');
  });
});

// A pick switches an existing session (KRTX-5912): a send right after it waits for the switch.
describe('ComposerChatInput, a send right after an agent pick', () => {
  test('carries the model of the picked agent, and a refused pick sends nothing', async () => {
    const sent: unknown[] = [];
    const props: ComponentProps<typeof ComposerChatInput> = {
      projectId: 'synthetic-project',
      sessionId: 'synthetic-session',
      onSend: async (_text, _files, options) => { sent.push(options?.model); },
      onCommand: (_command, _args, options) => { sent.push(options.model); },
    };
    const review = { name: 'review', template: '', hints: [] };
    currentKey = { providerID: 'kortix', modelID: 'model-a' };
    const pick = Promise.withResolvers<boolean>();
    pendingSwitch = pick.promise;
    let tree: ReturnType<typeof create> | undefined;
    await act(async () => { tree = create(createElement(ComposerChatInput, props)); });
    // The pick switches this session on the server; it is not a local one.
    expect(selectionOptions?.projectSessionId).toBe('synthetic-session');
    const sending = inner.onSend('hello');
    // A `/` command stays in the box until the pick settled.
    expect(inner.onCommand?.(review)).toBe(false);
    expect(sent).toEqual([]);
    currentKey = { providerID: 'kortix', modelID: 'model-b' };
    await act(async () => { tree?.update(createElement(ComposerChatInput, { ...props })); });
    pick.resolve(true);
    await sending;
    expect(sent).toEqual([{ providerID: 'kortix', modelID: 'model-b' }]);

    pendingSwitch = Promise.resolve(false);
    await expect(Promise.resolve(inner.onSend('again'))).rejects.toThrow('refused');
    expect(sent).toHaveLength(1);
    pendingSwitch = null;
    inner.onCommand?.(review);
    expect(sent).toHaveLength(2);

    // The composer leaves the screen during the wait: a default of the old agent is not named, the session's own model is.
    for (fromSession of [false, true]) {
      await act(async () => { tree = create(createElement(ComposerChatInput, props)); });
      const left = Promise.withResolvers<boolean>();
      pendingSwitch = left.promise;
      const leaving = inner.onSend('sent before leaving');
      await act(async () => { tree?.unmount(); });
      left.resolve(true);
      await leaving;
    }
    expect(sent.slice(2)).toEqual([undefined, { providerID: 'kortix', modelID: 'model-b' }]);
    pendingSwitch = null;
    currentKey = undefined;
    fromSession = false;
  });
});

// Project home has no runtime: its catalog must come from project detail.
describe('ComposerChatInput project-home slash catalog', () => {
  test('offers project skills and commands before a session exists', async () => {
    await act(async () => {
      create(
        createElement(ComposerChatInput, {
          projectId: 'synthetic-project',
          onSend: async () => undefined,
        }),
      );
    });
    expect(inner.commands?.map(({ name, source }) => ({ name, source }))).toEqual([
      { name: 'research', source: 'skill' },
      { name: 'review', source: 'command' },
    ]);
  });
  test('a session whose runtime lists no skill offers the workspace skills, runnable only from the runtime list', async () => {
    await act(async () => {
      create(
        createElement(ComposerChatInput, {
          projectId: 'synthetic-project',
          sessionId: 'synthetic-session',
          onSend: async () => undefined,
        }),
      );
    });
    expect(inner.commands?.map(({ name, source }) => ({ name, source }))).toEqual([{ name: 'research', source: 'skill' }]);
    expect(inner.runnableCommands).toEqual([]);
  });

  test('hands a selected home command and arguments to the first-message host', async () => {
    const selected: string[] = [];
    await act(async () => {
      create(
        createElement(ComposerChatInput, {
          projectId: 'synthetic-project',
          onSend: async () => undefined,
          onCommand: (command, args) => {
            selected.push(`/${command.name} ${args}`);
          },
        }),
      );
    });
    const review = inner.commands?.find((command) => command.name === 'review');
    expect(review).toBeDefined();
    if (!review) throw new Error('missing project command');
    await act(async () => {
      inner.onCommand?.(review, 'changes');
    });
    expect(selected).toEqual(['/review changes']);
  });
});
