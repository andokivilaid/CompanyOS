// What the web app tells the shell about the open workspace: the latest
// Agents, the work that runs now and what waits for the person. The Dock menu
// (macOS), the jump list (Windows) and the tray menu show it.
//
// Pure: main.js owns Electron. A row carries a path of the app, never a URL,
// so a menu item cannot take the window somewhere else.

const { isAppPath } = require('./nav-rules');

const MAX_AGENTS = 3;
const MAX_WORK = 5;
const MAX_LABEL = 60;

/** A menu label on one line. A long title keeps its start. */
function label(value) {
  const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '';
  return text.length > MAX_LABEL ? `${text.slice(0, MAX_LABEL - 1).trimEnd()}…` : text;
}

/** An app path, or null: `//host`, a backslash or a page outside the app is not one. */
function appPath(value) {
  if (typeof value !== 'string' || !/^\/(?![\\/])/.test(value) || value.includes('\\')) return null;
  try {
    const url = new URL(value, 'https://app.invalid');
    return url.origin === 'https://app.invalid' && isAppPath(url.pathname) ? `${url.pathname}${url.search}` : null;
  } catch {
    return null;
  }
}

function rows(list, max) {
  return (Array.isArray(list) ? list : [])
    .map((row) => ({ label: label(row?.label), path: appPath(row?.path) }))
    .filter((row) => row.label && row.path)
    .slice(0, max);
}

const EMPTY = { newSession: null, agents: [], working: [], needsYou: [] };

/** The page's message, checked at the trust boundary. Null (signed out) clears the menus. */
function normalizeActivity(value) {
  if (!value || typeof value !== 'object') return EMPTY;
  return {
    newSession: appPath(value.newSession),
    agents: rows(value.agents, MAX_AGENTS),
    working: rows(value.working, MAX_WORK),
    needsYou: rows(value.needsYou, MAX_WORK),
  };
}

/** One titled group of rows, or nothing. */
function group(title, list, open) {
  if (list.length === 0) return [];
  return [{ label: title, enabled: false }, ...list.map((row) => ({ label: row.label, click: () => open(row.path) }))];
}

function separated(groups) {
  return groups.filter((items) => items.length > 0).flatMap((items, index) => (index === 0 ? items : [{ type: 'separator' }, ...items]));
}

/** What needs the person, then what runs: the tray menu's first rows. */
function workMenuItems(activity, open) {
  return separated([group('Needs you', activity.needsYou, open), group('Working now', activity.working, open)]);
}

/** The Dock menu: New Session, the latest Agents, then the work. */
function dockMenuTemplate(activity, open) {
  return separated([
    activity.newSession ? [{ label: 'New Session', click: () => open(activity.newSession) }] : [],
    group('Agents', activity.agents, open),
    group('Needs you', activity.needsYou, open),
    group('Working now', activity.working, open),
  ]);
}

/**
 * The Windows jump list. Windows starts the app again with `arguments`; the
 * running app gets them as `second-instance` and opens the link.
 */
function jumpListTasks(activity, { program, iconPath, scheme }) {
  const task = (title, path) => ({
    program,
    arguments: `${scheme}:/${path}`,
    iconPath,
    iconIndex: 0,
    title,
    description: title,
  });
  return [
    ...(activity.newSession ? [task('New Session', activity.newSession)] : []),
    ...activity.agents.map((agent) => task(agent.label, agent.path)),
  ];
}

module.exports = { EMPTY, appPath, dockMenuTemplate, jumpListTasks, normalizeActivity, workMenuItems };
