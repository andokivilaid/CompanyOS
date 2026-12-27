import { describe, expect, test } from 'bun:test';

import { joinSessionListRead as read, forgetSessionListPollEtags, peekSessionListPollEtag, storeSessionListPollEtag } from './session-list-poll-memo';

const key = (projectId: string, query = 'group=none') => ['user-1', '', 'jwt', '', '', projectId, query].join('|');

describe('session list poll memo', () => {
  test('forgetting a project drops its memoized pages and keeps every other project', () => {
    storeSessionListPollEtag(key('p-1'), { etag: 'W/"a"', nextCursor: null, accountId: 'acc' });
    storeSessionListPollEtag(key('p-1', 'group=g-1'), { etag: 'W/"b"', nextCursor: null, accountId: 'acc' });
    storeSessionListPollEtag(key('p-2'), { etag: 'W/"c"', nextCursor: null, accountId: 'acc' });
    expect(peekSessionListPollEtag(key('p-1'), 'W/"a"')).not.toBeNull();

    forgetSessionListPollEtags('p-1');

    // The next poll of p-1 computes its page again instead of answering 304.
    expect(peekSessionListPollEtag(key('p-1'), 'W/"a"')).toBeNull();
    expect(peekSessionListPollEtag(key('p-1', 'group=g-1'), 'W/"b"')).toBeNull();
    expect(peekSessionListPollEtag(key('p-2'), 'W/"c"')?.etag).toBe('W/"c"');
  });
});


test('only overlapping identical reads share a page; writes detach old reads and failures retry', async () => {
  const result = (serialized: string) => ({ serialized, etag: 'tag', nextCursor: null });
  const page = key('p-3');
  const first = read(page, async () => result('1'));
  expect(read(page, async () => result('2'))).toBe(first);
  expect(await read(key('p-4'), async () => result('3'))).toEqual(result('3'));
  const old = read(page, async () => result('4'));
  forgetSessionListPollEtags('p-3');
  const fresh = read(page, async () => result('5'));
  expect(await old).toEqual(result('4'));
  expect(await fresh).toEqual(result('5'));
  await expect(read(page, async () => { throw Error('retry'); })).rejects.toThrow('retry');
  expect(await read(page, async () => result('6'))).toEqual(result('6'));
});
