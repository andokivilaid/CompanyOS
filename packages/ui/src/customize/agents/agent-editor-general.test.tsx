import type { AgentConfigBlock } from '@kortix/sdk';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, mock, test } from 'bun:test';
import { useEffect } from 'react';
import { type ReactTestRenderer, act, create } from 'react-test-renderer';

import { type AgentDraft, useAgentDraft } from '../sections/view/agent-editor';
import { botUpdateFromDraft } from './agent-editor';

// Its popover needs a window; the test renderer has none. The picker itself runs in the browser.
mock.module('./agent-color-picker', () => ({ AgentColorPicker: () => <button type="button" data-testid="agent-color" /> }));

const { AgentGeneral } = await import( './agent-editor-general');

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const SAVED = {
  title: 'Scout',
  file: 'agents/scout.md',
  enabled: true,
  behavior: { description: 'Finds leads', color: '#2b91f7', prompt: 'Be brief.', model: 'a/b' },
} as AgentConfigBlock;
const AGENT = { name: 'scout', title: 'Scout', path: 'agents/scout.md', enabled: true } as never;

const seen: AgentDraft[] = [];
function Page({ simple }: { simple: boolean }) {
  const draft = useAgentDraft(SAVED, { clearsLastBehaviorKey: simple });
  useEffect(() => {
    seen.push(draft);
  }, [draft]);
  return (
    <AgentGeneral
      projectId="synthetic-project"
      agent={AGENT}
      config={{ agents: [AGENT] } as never}
      block={draft.draft}
      name="Scout"
      editor={draft}
      canEditIdentity
      canEditSettings
      builtin={false}
      showSpace={false}
      sourcePath="agents/scout.md"
      simple={simple}
      onDelete={() => {}}
    />
  );
}

function mount(simple: boolean): ReactTestRenderer {
  let renderer!: ReactTestRenderer;
  act(() => {
    renderer = create(
      <QueryClientProvider client={new QueryClient()}>
        <Page simple={simple} />
      </QueryClientProvider>,
    );
  });
  return renderer;
}

describe('General without the source rows (`kortix_v2_ux` on)', () => {
  test('saving another field keeps the stored color, file and every other value', () => {
    const renderer = mount(true);
    const field = renderer.root.findAll((node) => node.type === 'input' && node.props.value === 'Finds leads')[0]!;
    act(() => field.props.onChange({ target: { value: 'Finds good leads' } }));
    const draft = seen.at(-1)!;
    // `config` mode sends the whole block; `bot` mode sends the changed fields.
    expect(draft.draft).toEqual({ ...SAVED, behavior: { ...SAVED.behavior, description: 'Finds good leads' } } as AgentConfigBlock);
    expect(botUpdateFromDraft(draft.baseline, draft.draft)).toEqual({ description: 'Finds good leads' });
    act(() => renderer.unmount());
  });

  test('the color opens from its sample, no source rows; Delete stays. Flag off keeps the swatches and the source', () => {
    for (const simple of [true, false]) {
      const renderer = mount(simple);
      const text = JSON.stringify(renderer.toJSON());
      expect(text.includes('radiogroup')).toBe(!simple);
      expect(text.includes('agent-color')).toBe(simple);
      expect(text.includes('kortix.yaml')).toBe(!simple);
      expect(text.includes('agents.scout')).toBe(!simple);
      expect(text).toContain('Delete');
      act(() => renderer.unmount());
    }
  });
});
