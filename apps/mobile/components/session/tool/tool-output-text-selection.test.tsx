/**
 * KRTX-5818: on iOS a tool card's output selects a range of its text natively.
 * Each output renders through `react-native-uitextview`, whose native view
 * builds its text only from the `text` props of its `RNUITextViewChild` spans.
 * This test runs the library's real JS on the iOS path, with only the two
 * codegen native views as host stand-ins, and reads back that text: it must be
 * the whole output, line breaks included. React Native's iOS `Text selectable`
 * (the old render) offers only a whole-text Copy, and holds no span.
 * Run with `bun test --isolate`.
 */
import { afterEach, expect, test } from 'bun:test';
import type { ReactTestInstance } from 'react-test-renderer';
import { NativeTextSpan, NativeTextView, loadToolOutputs } from './tool-output-text.testing';

// The binary has the `RNUITextView` native view.
const { cases, render, unmount } = await loadToolOutputs({ iosTextView: true });
afterEach(unmount);

/**
 * Every natively selectable text under `root`: each `RNUITextView` and the text
 * the native view holds, the `text` props of its spans in order. A string that
 * is not a span's `text` is not part of what the user can select.
 */
function selectableTexts(root: ReactTestInstance) {
  return root
    .findAll((n) => n.type === NativeTextView)
    .map((view) => ({
      selectable: view.props.selectable,
      text: view
        .findAll((n) => n.type === NativeTextSpan)
        .map((span) => String(span.props.text))
        .join(''),
    }));
}

for (const { name, element, texts } of cases) {
  test(`${name} selects natively and holds its whole text`, () => {
    expect(selectableTexts(render(element))).toEqual(
      texts.map((text) => ({ selectable: true, text })),
    );
  });
}
