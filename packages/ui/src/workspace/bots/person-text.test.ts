import { describe, expect, test } from 'bun:test';

import { appendMentionRefs } from '../../internal/lib/project-preamble';
import { isLongMessage, namedFiles, personMarkdown, withNamedFiles } from './person-text';

test('plain words stay plain, also with a lone star, dash or hash', () => {
  for (const text of ['Hello there', '2 * 3 * 4', 'a - b', '#launch is the channel', '-5 degrees', 'one\ntwo']) expect(personMarkdown(text)).toBeNull();
});

test('a list, bold and code read as markdown, and line breaks stay', () => {
  expect(personMarkdown('Do this:\n- one\n- two')).toBe('Do this:  \n- one  \n- two');
  expect(personMarkdown('Use **bold** now')).toBe('Use **bold** now');
  expect(personMarkdown('Run `ls`\nthen stop')).toBe('Run `ls`  \nthen stop');
});

test('HTML and a hash stay what was typed; code is untouched', () => {
  expect(personMarkdown('# not a title\n- <b>x</b> and `<i>`')).toBe('\\# not a title  \n- &lt;b>x&lt;/b> and `<i>`');
  expect(personMarkdown('```\n# a\n<b>\n```')).toBe('```\n# a\n<b>\n```');
});

test('a message folds by its length or its lines', () => {
  expect(isLongMessage('short')).toBe(false);
  expect(isLongMessage('x'.repeat(901))).toBe(true);
  expect(isLongMessage(Array(13).fill('a').join('\n'))).toBe(true);
});

describe('a file named with @', () => {
  const PATH = '/drives/me/Pictures/spring poster.png';

  test('is one part of the sentence, spaces and all', () => {
    const typed = `Make @${PATH} warmer`;
    const files = namedFiles(appendMentionRefs(typed, [{ kind: 'file', label: PATH }]));
    expect(withNamedFiles(typed, files)).toEqual(['Make ', { name: PATH, path: PATH }, ' warmer']);
  });

  test('opens the copy the message carried, when the picture came from another computer', () => {
    const stored = appendMentionRefs('@/workspace/a.png', [{ kind: 'file', label: '/workspace/a.png', path: '/drives/me/Uploads/a.png' }]);
    expect(namedFiles(stored)).toEqual([{ name: '/workspace/a.png', path: '/drives/me/Uploads/a.png' }]);
  });

  test('a message that names none stays one run', () => {
    expect(withNamedFiles('mail me @ noon', namedFiles('mail me @ noon'))).toEqual(['mail me @ noon']);
  });
});
