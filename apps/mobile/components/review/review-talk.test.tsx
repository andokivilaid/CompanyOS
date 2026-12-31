import { afterEach, beforeAll, describe, expect, mock, test } from 'bun:test';
import React from 'react';
// @ts-ignore -- this app has no @types/react-test-renderer
import { act, create } from 'react-test-renderer';

// The review sheet's composer and choices (Review v2): a send empties the box
// at once and a refused send puts the text back; choices are numbered rows
// with "Recommended" under the one the agent recommends.

const host = (name: string) => ({ children, ...props }: any) => React.createElement(name, props, children);
let rows: any[] = [];
mock.module('react-native', () => ({ View: host('View'), Pressable: host('Pressable') }));
mock.module('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
mock.module('@/components/kortix/SheetInput', () => ({ SheetTextInput: host('Field') }));
mock.module('@/components/kortix/settings-list', () => ({
  SettingsGroup: host('Group'),
  SettingsRow: (props: any) => {
    rows.push(props);
    return null;
  },
}));
mock.module('@/components/ui/button', () => ({ Button: host('Button') }));
mock.module('@/components/ui/text', () => ({ Text: host('Text') }));
mock.module('@/lib/haptics', () => ({ haptics: { tap() {} } }));

let ReviewReplyComposer: typeof import('./ReviewTalk').ReviewReplyComposer;
let ReviewChoices: typeof import('./ReviewTalk').ReviewChoices;
beforeAll(async () => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  ({ ReviewReplyComposer, ReviewChoices } = await import('./ReviewTalk'));
});

let tree: any;
afterEach(() => {
  act(() => tree?.unmount());
  rows = [];
});

const field = () => tree.root.findByType('Field');
const button = (testID: string) => tree.root.findAll((n: any) => n.type === 'Button' && n.props.testID === testID)[0];

describe('the reply composer', () => {
  test('Ask sends the text, the box empties at once; a refusal puts the text back', async () => {
    let reject!: (error: unknown) => void;
    const sends: unknown[][] = [];
    const onSend = (...args: unknown[]) => {
      sends.push(args);
      return new Promise((_resolve, rej) => {
        reject = rej;
      });
    };
    act(() => {
      tree = create(<ReviewReplyComposer canAskChanges onSend={onSend as never} sent={false} onTyping={() => {}} />);
    });
    act(() => field().props.onChangeText('Which sheet holds the milestones?'));
    act(() => button('composer-ask').props.onPress());
    expect(sends).toEqual([['ask', 'Which sheet holds the milestones?']]);
    expect(field().props.value).toBe('');
    await act(async () => {
      reject(new Error('refused'));
      await Promise.resolve();
    });
    expect(field().props.value).toBe('Which sheet holds the milestones?');
  });

  test('without the Ask for changes leaf only Ask shows; the sent line names Open session with a Pressable hit target', () => {
    let opened = 0;
    act(() => {
      tree = create(
        <ReviewReplyComposer canAskChanges={false} onSend={async () => {}} sent onTyping={() => {}} onOpenSession={() => { opened += 1; }} />,
      );
    });
    expect(button('composer-changes')).toBeUndefined();
    const texts = tree.root.findAllByType('Text').map((t: any) => String(t.props.children));
    expect(texts).toContain('review.v2.composer.sent');
    expect(texts).toContain('review.v2.composer.openSession');
    const link = tree.root.findByType('Pressable');
    expect(link.props.accessibilityRole).toBe('link');
    expect(link.props.hitSlop).toBe(10);
    act(() => link.props.onPress());
    expect(opened).toBe(1);
  });
});

test('choices are numbered rows; the recommended one says so and double taps while pending are ignored', async () => {
  const picked: number[] = [];
  let release!: () => void;
  act(() => {
    tree = create(
      <ReviewChoices
        choices={[
          { label: 'Merge it', recommended: true },
          { label: 'Add a Gantt sheet', recommended: false },
        ]}
        onChoose={(index) => {
          picked.push(index);
          return new Promise<void>((resolve) => {
            release = resolve;
          });
        }}
      />,
    );
  });
  expect(rows.map((row) => [row.label, row.description])).toEqual([
    ['Merge it', 'review.v2.choices.recommended'],
    ['Add a Gantt sheet', undefined],
  ]);
  act(() => {
    rows[1].onPress();
    rows[1].onPress();
  });
  expect(picked).toEqual([1]);
  await act(async () => {
    release();
    await Promise.resolve();
  });
  act(() => rows[0].onPress());
  expect(picked).toEqual([1, 0]);
});
