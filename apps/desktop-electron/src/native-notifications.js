// System notifications the page asks for: they say why, and where the system
// supports it they take the answer (macOS and Windows: buttons and a reply
// field; Linux: a click only, Electron has no actions there).
//
// They go through the system on purpose. Do Not Disturb and Focus belong to
// the system: it holds back the banner and its sound, and the notification
// waits in its center. The page plays no sound of its own for one of these.
//
// The page names a notification by an id. One with the same id replaces the
// last one, so an event told twice shows once.

const MAX_LIVE = 50;
const MAX_ACTIONS = 3;
const TITLE_CHARS = 120;
const BODY_CHARS = 400;
const REPLY_CHARS = 4000;
/** A system that reports neither `show` nor `failed` by now counts as shown. */
const SHOW_WAIT_MS = 1500;
/** The same words under the same id this soon are the same event, told by a second window or the inbox. */
const SAME_EVENT_MS = 30_000;

const text = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');

/** What this system takes of what the page asked for. Pure. */
function notificationOptions(input, platform) {
  const answers = platform === 'darwin' || platform === 'win32';
  const actions = answers && Array.isArray(input?.actions)
    ? input.actions.map((label) => text(label, 60)).filter(Boolean).slice(0, MAX_ACTIONS)
    : [];
  const reply = answers ? text(input?.reply, 80) : '';
  return {
    title: text(input?.title, TITLE_CHARS) || 'Kortix',
    body: text(input?.body, BODY_CHARS),
    silent: input?.silent === true,
    ...(actions.length > 0 ? { actions: actions.map((label) => ({ type: 'button', text: label })) } : {}),
    ...(reply ? { hasReply: true, replyPlaceholder: reply } : {}),
    // One that waits for an answer stays on screen (Windows, Linux).
    ...(platform !== 'darwin' && (actions.length > 0 || reply) ? { timeoutType: 'never' } : {}),
  };
}

/**
 * @param {{
 *   platform: NodeJS.Platform,
 *   Notification: typeof import('electron').Notification,
 *   isLocked: () => boolean,
 *   now?: () => number,
 * }} deps
 */
function createNativeNotifications({ platform, Notification, isLocked, now = Date.now }) {
  /** Kept so they are not collected while they wait in the system's center. */
  const live = new Map();

  function drop(id) {
    const shown = live.get(id);
    if (!shown) return;
    live.delete(id);
    shown.notification.removeAllListeners?.();
    shown.notification.close();
  }

  /** Resolves whether the system took it. `sender`: the page that asked, which gets the answer. */
  function show(input, sender) {
    const id = text(input?.id, 200);
    if (!id || !Notification.isSupported()) return Promise.resolve(false);
    const options = notificationOptions(input, platform);
    const words = `${options.title}\n${options.body}`;
    const last = live.get(id);
    if (last && last.words === words && now() - last.at < SAME_EVENT_MS) return Promise.resolve(true);
    drop(id);
    const notification = new Notification(options);
    live.set(id, { notification, words, at: now() });
    if (live.size > MAX_LIVE) drop(live.keys().next().value);

    const answer = (event) => {
      if (sender.isDestroyed()) return;
      // Nobody answers for the person from a locked screen: it only opens the chat, after they unlock.
      sender.send('kortix:notification', isLocked() ? { id, type: 'click' } : { id, ...event });
    };
    notification.on('click', () => answer({ type: 'click' }));
    // Electron 42 passes the index on the event, and as a second argument it calls deprecated.
    notification.on('action', (event, index) => answer({ type: 'action', index: event?.actionIndex ?? index }));
    notification.on('reply', (event, reply) => {
      const said = text(event?.reply ?? reply, REPLY_CHARS);
      answer(said ? { type: 'reply', text: said } : { type: 'click' });
    });

    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(true), SHOW_WAIT_MS);
      notification.once('show', () => {
        clearTimeout(timer);
        resolve(true);
      });
      // Not allowed in the system's settings, or an unsigned build.
      notification.once('failed', () => {
        clearTimeout(timer);
        live.delete(id);
        resolve(false);
      });
      notification.show();
    });
  }

  return { show, close: (id) => drop(text(id, 200)) };
}

module.exports = { createNativeNotifications, notificationOptions };
