// Black-box tests for scripts/ci/slack-release-announce.mjs: the real script
// as a process (`--dry-run` prints the two Slack payloads), and main() with a
// fake chat.postMessage for the posting order. All notes are synthetic.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';

import { main, postMessage } from './slack-release-announce.mjs';

const SCRIPT = resolve(import.meta.dirname, 'slack-release-announce.mjs');
const REPO_URL = 'https://github.com/example/repo';

const NOTES = `### New
- **Widgets.** Widgets render on every page. They load from one request.
- **Gadget budgets** sit next to the workspace budget. (#101)
- Export a report as CSV, keeping every column header and the filter you applied when you opened the report in the browser.
- Read the [widget guide](https://example.com/guide) before you start & finish.
- Feature five.
- Feature six.
- Feature seven.

### Improved
- The \`--fast\` flag halves the start time. (#102, #103)
- The list
  wraps onto a second line.
  - A nested detail.

### Fixed
- Sign-in links survive a mail scanner.
- A value with <angle> brackets renders as text.
`;

function dryRun(env) {
  const out = execFileSync('node', [SCRIPT, '--dry-run'], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      VERSION: '1.2.3',
      TAG: 'v1.2.3',
      TITLE: 'Widgets everywhere',
      NOTES,
      SHA: 'abcdef0123456789',
      ACTOR: 'release-bot',
      REPO_URL,
      REL_URL: `${REPO_URL}/releases/tag/v1.2.3`,
      COMMIT_URL: `${REPO_URL}/commit/abcdef0123456789`,
      RUN_URL: `${REPO_URL}/actions/runs/1`,
      ...env,
    },
  });
  return JSON.parse(out);
}

const texts = (payload) => payload.blocks.filter((b) => b.type === 'section').map((b) => b.text.text);

test('the channel message is a digest: headings, one line per item, +N more', () => {
  const { message } = dryRun();
  assert.equal(message.blocks[0].text.text, '🚀 Kortix v1.2.3 is live');
  assert.equal(message.text, '🚀 Kortix v1.2.3 is live: Widgets everywhere');
  const [title, added, improved, fixed] = texts(message);
  assert.equal(title, '*Widgets everywhere*');
  assert.deepEqual(added.split('\n'), [
    '*✨ New*',
    '• *Widgets.* Widgets render on every page.',
    '• *Gadget budgets* sit next to the workspace budget.',
    '• Export a report as CSV, keeping every column header and the filter you applied when you opened the…',
    '• Read the <https://example.com/guide|widget guide> before you start &amp; finish.',
    '• Feature five.',
    '_+2 more in the thread_',
  ]);
  assert.deepEqual(improved.split('\n'), [
    '*⚡ Improved*',
    '• The `--fast` flag halves the start time.',
    '• The list wraps onto a second line.',
  ]);
  assert.match(fixed, /• A value with &lt;angle&gt; brackets renders as text\./);
  for (const text of texts(message)) assert.doesNotMatch(text, /###|\*\*|\]\(/);
});

test('the digest footer names version, commit, releaser and links the notes', () => {
  const { message } = dryRun();
  const context = message.blocks.find((b) => b.type === 'context').elements[0].text;
  assert.equal(context, `\`1.2.3\` · <${REPO_URL}/commit/abcdef0123456789|\`abcdef01\`> · released by release-bot · verified on api.kortix.com`);
  const buttons = message.blocks.find((b) => b.type === 'actions').elements;
  assert.deepEqual(buttons.map((b) => [b.text.text, b.url]), [
    ['Full release notes', `${REPO_URL}/releases/tag/v1.2.3`],
    ['Pipeline', `${REPO_URL}/actions/runs/1`],
  ]);
});

test('the thread reply carries every item uncut, with pull request links', () => {
  const { thread } = dryRun();
  const body = texts(thread).join('\n');
  assert.match(body, /^\*✨ New\*\n• \*Widgets\.\* Widgets render on every page\. They load from one request\./);
  assert.match(body, /• Feature seven\./);
  assert.match(body, new RegExp(`\\(<${REPO_URL}/pull/102\\|#102>, <${REPO_URL}/pull/103\\|#103>\\)`));
  assert.match(body, /• The list wraps onto a second line\.\n {4}◦ A nested detail\./);
  assert.match(body, /\*🐛 Fixed\*\n• Sign-in links survive a mail scanner\./);
});

test('all named sections use the same emoji in the digest and thread', () => {
  const { message, thread } = dryRun({
    TITLE: '',
    NOTES: ['New', 'Improved', 'Fixed', 'Removed', 'Security', 'Internal', 'Other & updates']
      .map((heading) => `### ${heading}\n- Item.`).join('\n\n'),
  });
  const headings = ['*✨ New*', '*⚡ Improved*', '*🐛 Fixed*', '*🗑️ Removed*', '*🔒 Security*', '*🧰 Internal*', '*📝 Other &amp; updates*'];
  for (const payload of [message, thread]) {
    assert.deepEqual(texts(payload).map((text) => text.split('\n')[0]), headings);
  }
});

test('long notes stay inside Slack limits: 3,000 characters a block, 12,000 a reply, 50 blocks', () => {
  const many = Array.from({ length: 400 }, (_, i) => `- Item ${i} ${'detail '.repeat(30)}`).join('\n');
  const { message, thread } = dryRun({ NOTES: `### Fixed\n${many}` });
  assert.equal(texts(message).at(-1).split('\n').at(-1), '_+397 more in the thread_');
  assert.ok(thread.blocks.length <= 50, `${thread.blocks.length} blocks`);
  for (const text of texts(thread)) assert.ok(text.length <= 3000, `${text.length} characters`);
  const total = texts(thread).reduce((n, text) => n + text.length, 0);
  assert.ok(total <= 12100, `${total} characters`);
  assert.match(texts(thread).at(-1), /The rest is in the release notes/);
});

test('notes without headings show as one list; no notes means no thread', () => {
  const flat = dryRun({ NOTES: '- One.\n- Two.' });
  assert.equal(texts(flat.message)[1], '• One.\n• Two.');
  const empty = dryRun({ NOTES: '', TITLE: '' });
  assert.equal(empty.thread, null);
  assert.equal(empty.message.text, '🚀 Kortix v1.2.3 is live');
});

test('main posts the digest, then the full notes in its thread', async () => {
  const posts = [];
  const post = async (_token, payload) => {
    posts.push(payload);
    return { ok: true, ts: '111.222' };
  };
  const env = { SLACK_BOT_TOKEN: 'xoxb-synthetic', SLACK_RELEASE_CHANNEL: 'C0SYNTHETIC', VERSION: '1.2.3', TAG: 'v1.2.3', NOTES };
  await main({ env, argv: [], post });
  assert.equal(posts.length, 2);
  assert.equal(posts[0].thread_ts, undefined);
  assert.equal(posts[1].thread_ts, '111.222');
  assert.equal(posts[1].channel, 'C0SYNTHETIC');
});

test('a failed thread reply does not fail the announcement', async () => {
  let calls = 0;
  const post = async () => {
    calls += 1;
    if (calls === 2) throw new Error('Slack chat.postMessage failed: msg_too_long');
    return { ok: true, ts: '1.2' };
  };
  await main({ env: { SLACK_BOT_TOKEN: 'x', SLACK_RELEASE_CHANNEL: 'C', VERSION: '1', NOTES }, argv: [], post });
  assert.equal(calls, 2);
});

test('missing Slack credentials skip the post', async () => {
  let calls = 0;
  await main({ env: { VERSION: '1', NOTES }, argv: [], post: async () => { calls += 1; } });
  assert.equal(calls, 0);
});

test('postMessage retries a transient error and stops at a permanent one', async () => {
  const replies = [{ ok: false, error: 'ratelimited' }, { ok: true, ts: '9' }];
  const body = await postMessage('t', {}, { fetchImpl: async () => ({ status: 200, json: async () => replies.shift() }), sleep: async () => {} });
  assert.equal(body.ts, '9');

  let attempts = 0;
  const fetchImpl = async () => {
    attempts += 1;
    return { status: 200, json: async () => ({ ok: false, error: 'channel_not_found' }) };
  };
  await assert.rejects(postMessage('t', {}, { fetchImpl, sleep: async () => {} }), /channel_not_found/);
  assert.equal(attempts, 1);
});
