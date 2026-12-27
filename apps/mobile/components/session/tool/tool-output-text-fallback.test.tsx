/**
 * KRTX-5818: Android, and an iOS binary built before `react-native-uitextview`
 * (`MarkdownText`'s `IOS_TEXT_VIEW` is false in both), render each tool
 * output as React Native's `Text selectable`, holding the same text as before
 * the change. A characterization: it passes on the code before and after
 * KRTX-5818. Run with `bun test --isolate`.
 */
import { afterEach, expect, test } from 'bun:test';
import type { ReactTestInstance } from 'react-test-renderer';
import {
  DesignText,
  NativeTextView,
  ReactNativeText,
  loadToolOutputs,
} from './tool-output-text.testing';

const { cases, render, unmount } = await loadToolOutputs({ iosTextView: false });
afterEach(unmount);

const isText = (n: ReactTestInstance) => n.type === ReactNativeText || n.type === DesignText;
const stringsOf = (node: ReactTestInstance | string): string =>
  typeof node === 'string' ? node : node.children.map(stringsOf).join('');

/** Each outermost selectable `Text` under `root`, and every string it holds. */
function selectableTexts(root: ReactTestInstance) {
  return root
    .findAll((n) => isText(n) && n.props.selectable === true && !(n.parent && isText(n.parent)))
    .map(stringsOf);
}

for (const { name, element, texts } of cases) {
  test(`${name} renders as a selectable Text holding its whole text`, () => {
    const root = render(element);
    expect(root.findAll((n) => n.type === NativeTextView)).toHaveLength(0);
    expect(selectableTexts(root)).toEqual(texts);
  });
}
