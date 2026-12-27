import { expect, mock, test } from 'bun:test';
import React from 'react';
import { type ReactTestRenderer, act, create } from 'react-test-renderer';

import type { ChangeItem } from '@/lib/session/session-change-requests';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const host = (tag: string) => (props: React.PropsWithChildren<Record<string, unknown>>) =>
  React.createElement(tag, props, props.children);
mock.module('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
mock.module('react-native', () => ({ View: host('view') }));
mock.module('@/components/ui/button', () => ({ Button: host('button') }));
mock.module('@/components/ui/text', () => ({ Text: host('text') }));
mock.module('@/lib/haptics', () => ({ haptics: { tap: () => {} } }));
const { SessionPendingChangeRequests } = await import('./SessionPendingChangeRequests');
const { SessionChangeRequestsContext } = await import('./session-change-requests-context');

const item = (id: string, status: ChangeItem['status'] = 'needs_you') =>
  ({ id: `cr:${id}`, kind: 'change', title: id, status, sessionId: 's1', detail: { crId: id } }) as ChangeItem;

function mount(items: ChangeItem[], checking: string[] = []) {
  const opened: string[] = [];
  const context = {
    recordOf: (id: string) => ({ auto_merge: checking.includes(id) ? { status: 'checking' } : undefined }),
  } as unknown as React.ContextType<typeof SessionChangeRequestsContext>;
  const view = (list: ChangeItem[]) => (
    <SessionChangeRequestsContext.Provider value={context}>
      <SessionPendingChangeRequests items={list} onOpen={(id) => opened.push(id)} />
    </SessionChangeRequestsContext.Provider>
  );
  let tree!: ReactTestRenderer;
  act(() => {
    tree = create(view(items));
  });
  const update = (list: ChangeItem[]) => act(() => tree.update(view(list)));
  const press = (label: string) =>
    act(() => {
      const button = tree.root
        .findAll((node) => String(node.type) === 'button')
        .find((node) => node.findAll((child) => String(child.type) === 'text' && child.props.children === label).length);
      button!.props.onPress();
    });
  return { tree, opened, press, update };
}

test('asks for the newest open request first, steps to the next, and opens it', () => {
  const { opened, press } = mount([item('old'), item('new'), item('merged', 'approved')]);
  press('new');
  press('common.next');
  press('old');
  expect(opened).toEqual(['cr:new', 'cr:old']);
});

test('nothing shows when no request waits on this person', () => {
  expect(mount([item('merged', 'approved'), item('elsewhere', 'waiting')]).tree.toJSON()).toBeNull();
  expect(mount([item('checking')], ['checking']).tree.toJSON()).toBeNull();
});

test('a newer request does not replace the one on screen; a settled one gives way', () => {
  const { opened, press, update } = mount([item('first')]);
  update([item('first'), item('newer')]);
  press('first');
  update([item('first', 'approved'), item('newer')]);
  press('newer');
  expect(opened).toEqual(['cr:first', 'cr:newer']);
});
