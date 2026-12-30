const { expect, test } = require('bun:test');
const { EventEmitter } = require('node:events');
const { createNativeNotifications, notificationOptions } = require('./native-notifications');

const ASK = { id: 'permission:s1', title: 'Nova needs your OK', body: 'Send the email', actions: ['Allow', 'Deny'], reply: 'Reply' };

function harness({ platform = 'darwin', outcome = 'show', locked = false } = {}) {
  const made = [];
  const sent = [];
  class Notification extends EventEmitter {
    static isSupported = () => true;
    constructor(options) {
      super();
      this.options = options;
      this.closed = false;
      made.push(this);
    }
    show() {
      queueMicrotask(() => this.emit(outcome, {}));
    }
    close() {
      this.closed = true;
    }
  }
  const native = createNativeNotifications({ platform, Notification, isLocked: () => locked });
  return { native, made, sent, page: { isDestroyed: () => false, send: (_channel, event) => sent.push(event) } };
}

test('buttons and a reply field only where the system has them', () => {
  expect(notificationOptions(ASK, 'darwin')).toMatchObject({ actions: [{ type: 'button', text: 'Allow' }, { type: 'button', text: 'Deny' }], hasReply: true });
  expect(notificationOptions(ASK, 'win32').timeoutType).toBe('never');
  expect(notificationOptions(ASK, 'linux')).toEqual({ title: ASK.title, body: ASK.body, silent: false });
});

test('the answer goes back to the page that asked', async () => {
  const { native, made, sent, page } = harness();
  expect(await native.show(ASK, page)).toBe(true);
  made[0].emit('action', { actionIndex: 1 });
  made[0].emit('reply', { reply: ' use the other list ' });
  made[0].emit('click', {});
  expect(sent).toEqual([
    { id: ASK.id, type: 'action', index: 1 },
    { id: ASK.id, type: 'reply', text: 'use the other list' },
    { id: ASK.id, type: 'click' },
  ]);
});

test('a locked screen never allows anything', async () => {
  const { native, made, sent, page } = harness({ locked: true });
  await native.show(ASK, page);
  made[0].emit('action', { actionIndex: 0 });
  expect(sent).toEqual([{ id: ASK.id, type: 'click' }]);
});

test('the same event told twice shows once; the next one replaces it', async () => {
  const { native, made, sent, page } = harness();
  await native.show(ASK, page);
  await native.show(ASK, page);
  expect(made).toHaveLength(1);
  await native.show({ ...ASK, body: 'Delete the draft' }, page);
  expect(made.map((one) => one.closed)).toEqual([true, false]);
  made[0].emit('action', { actionIndex: 0 });
  expect(sent).toEqual([]);
});

test('says when the system refused it, so the page can show its own', async () => {
  const { native, page } = harness({ outcome: 'failed' });
  expect(await native.show(ASK, page)).toBe(false);
});
