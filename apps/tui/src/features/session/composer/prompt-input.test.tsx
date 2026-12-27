import { describe, expect, test } from 'bun:test';
import { act } from 'react';

import { testRender } from '@opentui/react/test-utils';

import type { CommandContext } from '../../../commands/registry.ts';
import { PromptInput } from './prompt-input.tsx';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SIZE = { width: 60, height: 12 };
const CONTEXT: CommandContext = {
  hasProject: true,
  hasSession: true,
  hasAccount: true,
  capabilities: null,
};

/** A transcript above the input: a focusable scroll box, as the session view draws it. */
function Screen({ focused = true, onActivate }: { focused?: boolean; onActivate?: () => void }) {
  return (
    <box flexDirection="column" width={SIZE.width} height={SIZE.height}>
      <scrollbox focusable flexGrow={1}>
        <text>an earlier reply the reader clicks on</text>
      </scrollbox>
      <PromptInput
        focused={focused}
        width={SIZE.width}
        placeholder="Type a prompt"
        context={CONTEXT}
        busy={false}
        onSubmit={() => {}}
        onCommand={() => {}}
        onActivate={onActivate}
      />
    </box>
  );
}

describe('<PromptInput/> keeps the keyboard', () => {
  test('a click on the transcript does not take the keyboard from the input: the next keys still type', async () => {
    const { captureCharFrame, flush, mockInput, mockMouse, renderer } = await testRender(
      <Screen />,
      SIZE,
    );
    await flush();
    // OpenTUI focuses the nearest focusable ancestor of a click (`autoFocus`).
    await act(async () => mockMouse.click(5, 1));
    await flush();
    await act(async () => mockInput.typeText('still here'));
    await flush();
    expect(captureCharFrame()).toContain('still here');
    renderer.destroy();
  });

  test('an input that does not own the keyboard (a picker is open) does not take it back', async () => {
    const { captureCharFrame, flush, mockInput, renderer } = await testRender(
      <Screen focused={false} />,
      SIZE,
    );
    await flush();
    await act(async () => mockInput.typeText('nope'));
    await flush();
    expect(captureCharFrame()).not.toContain('nope');
    renderer.destroy();
  });

  test('a click on the input asks the host for the keyboard (from the sidebar, say)', async () => {
    let asked = 0;
    const { flush, mockMouse, renderer } = await testRender(
      <Screen focused={false} onActivate={() => asked++} />,
      SIZE,
    );
    await flush();
    await act(async () => mockMouse.click(10, SIZE.height - 2));
    await flush();
    expect(asked).toBe(1);
    renderer.destroy();
  });
});

describe('Up Arrow prompt recall', () => {
  test('recalls the last submitted prompt as an editable draft without sending, then sends the edit once', async () => {
    const sent: string[] = [];
    const setup = await testRender(
      <PromptInput
        focused
        width={60}
        placeholder="Type a prompt"
        context={CONTEXT}
        busy={false}
        onSubmit={(text) => sent.push(text)}
        onCommand={() => {}}
      />,
      SIZE,
    );
    try {
      await setup.flush();
      await act(async () => setup.mockInput.typeText('first prompt'));
      await act(async () => setup.mockInput.pressEnter());
      await setup.flush();
      await act(async () => setup.mockInput.typeText('latest prompt'));
      await act(async () => setup.mockInput.pressEnter());
      await setup.flush();
      await act(async () => setup.mockInput.pressArrow('up'));
      await setup.flush();
      expect(setup.captureCharFrame()).toContain('latest prompt');
      expect(sent).toEqual(['first prompt', 'latest prompt']);
      await act(async () => setup.mockInput.typeText(' edited'));
      await act(async () => setup.mockInput.pressEnter());
      await setup.flush();
      expect(sent).toEqual(['first prompt', 'latest prompt', 'latest prompt edited']);
    } finally {
      setup.renderer.destroy();
    }
  });
});

test('empty history is inert; nonempty multiline drafts retain normal Up navigation; commands do not replace recall', async () => {
  const sent: string[] = [];
  const commands: string[] = [];
  const setup = await testRender(
    <PromptInput
      focused
      width={60}
      placeholder="Type a prompt"
      context={CONTEXT}
      busy={false}
      onSubmit={(text) => sent.push(text)}
      onCommand={(entry) => commands.push(entry.name)}
    />,
    SIZE,
  );
  try {
    await setup.flush();
    await act(async () => setup.mockInput.pressArrow('up'));
    await act(async () => setup.mockInput.pressEnter());
    expect(sent).toEqual([]);
    await act(async () => setup.mockInput.typeText('remember me'));
    await act(async () => setup.mockInput.pressEnter());
    await setup.flush();
    await act(async () => setup.mockInput.typeText('upper\nlower'));
    await setup.flush();
    await act(async () => setup.mockInput.pressArrow('up'));
    await act(async () => setup.mockInput.typeText('!'));
    await act(async () => setup.mockInput.pressEnter());
    expect(sent).toEqual(['remember me', 'upper!\nlower']);
    await setup.flush();
    await act(async () => setup.mockInput.typeText('/help'));
    await act(async () => setup.mockInput.pressEnter());
    await setup.flush();
    await act(async () => setup.mockInput.pressArrow('up'));
    await setup.flush();
    expect(commands).toEqual(['help']);
    expect(setup.captureCharFrame()).toContain('upper!');
    expect(setup.captureCharFrame()).toContain('lower');
    expect(sent).toHaveLength(2);
  } finally {
    setup.renderer.destroy();
  }
});

test("↑ walks the session's earlier prompts newest first; ↓ comes back to the unsent draft", async () => {
  const setup = await testRender(
    <PromptInput
      focused
      width={60}
      placeholder="Type a prompt"
      context={CONTEXT}
      busy={false}
      promptHistory={['oldest ask', 'middle ask', 'newest ask']}
      onSubmit={() => {}}
      onCommand={() => {}}
    />,
    SIZE,
  );
  const shows = () => setup.captureCharFrame();
  try {
    await setup.flush();
    await act(async () => setup.mockInput.typeText('draft'));
    await act(async () => setup.mockInput.pressArrow('up'));
    await act(async () => setup.mockInput.pressArrow('up'));
    await setup.flush();
    expect(shows()).toContain('newest ask');
    await act(async () => setup.mockInput.pressArrow('up'));
    await setup.flush();
    expect(shows()).toContain('middle ask');
    await act(async () => setup.mockInput.pressArrow('down'));
    await act(async () => setup.mockInput.pressArrow('down'));
    await setup.flush();
    expect(shows()).toContain('draft');
    expect(shows()).not.toContain('ask');
  } finally {
    setup.renderer.destroy();
  }
});

test('a long paste shows as one [Pasted ~N lines] token and goes out in full', async () => {
  const sent: string[] = [];
  const setup = await testRender(
    <PromptInput
      focused
      width={60}
      placeholder="Type a prompt"
      context={CONTEXT}
      busy={false}
      onSubmit={(text) => sent.push(text)}
      onCommand={() => {}}
    />,
    SIZE,
  );
  try {
    await setup.flush();
    await act(async () => setup.mockInput.typeText('why does this fail: '));
    await act(async () => setup.mockInput.pasteBracketedText('line one\nline two\nline three\nline four'));
    await setup.flush();
    expect(setup.captureCharFrame()).toContain('[Pasted ~4 lines]');
    expect(setup.captureCharFrame()).not.toContain('line three');
    await act(async () => setup.mockInput.pressEnter());
    await setup.flush();
    expect(sent).toEqual(['why does this fail: line one\nline two\nline three\nline four']);
  } finally {
    setup.renderer.destroy();
  }
});

test('a short paste goes into the input as text', async () => {
  const sent: string[] = [];
  const setup = await testRender(
    <PromptInput focused width={60} placeholder="p" context={CONTEXT} busy={false} onSubmit={(text) => sent.push(text)} onCommand={() => {}} />,
    SIZE,
  );
  try {
    await setup.flush();
    await act(async () => setup.mockInput.pasteBracketedText('short text'));
    await setup.flush();
    expect(setup.captureCharFrame()).toContain('short text');
    await act(async () => setup.mockInput.pressEnter());
    expect(sent).toEqual(['short text']);
  } finally {
    setup.renderer.destroy();
  }
});

test('@ lists the session files that match; Tab inserts @path; Esc closes the list and keeps the text', async () => {
  const sent: string[] = [];
  const queries: string[] = [];
  const searchFiles = async (query: string) => {
    queries.push(query);
    return ['src/app.ts', 'src/api.ts'].filter((path) => path.includes(query));
  };
  const setup = await testRender(
    <PromptInput
      focused
      width={60}
      placeholder="p"
      context={CONTEXT}
      busy={false}
      searchFiles={searchFiles}
      onSubmit={(text) => sent.push(text)}
      onCommand={() => {}}
    />,
    { width: 72, height: 24 },
  );
  const wait = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 150))));
  try {
    await setup.flush();
    await act(async () => setup.mockInput.typeText('explain @src/a'));
    await wait();
    await setup.flush();
    expect(setup.captureCharFrame()).toContain('src/api.ts');
    expect(queries.at(-1)).toBe('src/a');
    await act(async () => setup.mockInput.pressArrow('down'));
    await act(async () => setup.mockInput.pressTab());
    await setup.flush();
    await act(async () => setup.mockInput.typeText('please'));
    await act(async () => setup.mockInput.pressEnter());
    await setup.flush();
    expect(sent).toEqual(['explain @src/api.ts please']);

    await act(async () => setup.mockInput.typeText('see @src'));
    await wait();
    await act(async () => {
      setup.mockInput.pressEscape();
      await new Promise((resolve) => setTimeout(resolve, 150));
    });
    await setup.flush();
    expect(setup.captureCharFrame()).not.toContain('src/app.ts');
    expect(setup.captureCharFrame()).toContain('see @src');
  } finally {
    setup.renderer.destroy();
  }
});

test('Ctrl+G opens the draft in $EDITOR and the edited file becomes the draft', async () => {
  const { mkdtempSync, writeFileSync, chmodSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'kortix-editor-'));
  const script = join(dir, 'edit.sh');
  writeFileSync(script, '#!/bin/sh\nprintf "%s, expanded in the editor\\n" "$(cat "$1")" > "$1"\n');
  chmodSync(script, 0o755);
  const saved = { VISUAL: process.env.VISUAL, EDITOR: process.env.EDITOR };
  delete process.env.VISUAL;
  process.env.EDITOR = script;
  const sent: string[] = [];
  const setup = await testRender(
    <PromptInput focused width={60} placeholder="p" context={CONTEXT} busy={false} onSubmit={(text) => sent.push(text)} onCommand={() => {}} />,
    SIZE,
  );
  try {
    await setup.flush();
    await act(async () => setup.mockInput.typeText('short idea'));
    await act(async () => setup.mockInput.pressKey('g', { ctrl: true }));
    await act(async () => void (await new Promise((resolve) => setTimeout(resolve, 400))));
    await setup.flush();
    await act(async () => setup.mockInput.pressEnter());
    expect(sent).toEqual(['short idea, expanded in the editor']);
  } finally {
    setup.renderer.destroy();
    process.env.EDITOR = saved.EDITOR;
    if (saved.VISUAL !== undefined) process.env.VISUAL = saved.VISUAL;
  }
});
