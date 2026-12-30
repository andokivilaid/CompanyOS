const { expect, test } = require('bun:test');
const { appPath, dockMenuTemplate, jumpListTasks, normalizeActivity, workMenuItems } = require('./shell-activity');

const activity = normalizeActivity({
  newSession: '/workspaces/p1',
  agents: [1, 2, 3, 4].map((n) => ({ label: `Agent ${n}`, path: `/workspaces/p1/agents/a${n}` })),
  working: [{ label: 'Q3  report\n', path: '/workspaces/p1/sessions/s1' }],
  needsYou: [{ label: 'x'.repeat(200), path: '/workspaces/p1/sessions/s2' }, { label: 'Elsewhere', path: 'https://evil.test' }],
});

test('only a path of the app is kept', () => {
  expect(appPath('/workspaces/p1?tab=1')).toBe('/workspaces/p1?tab=1');
  for (const bad of ['//evil.test/workspaces', '/\\evil.test', 'https://evil.test/workspaces', 'javascript:alert(1)', '/pricing', null]) {
    expect(appPath(bad)).toBeNull();
  }
});

test('the Dock menu lists a new session, three Agents, what waits and what runs', () => {
  const opened = [];
  const menu = dockMenuTemplate(activity, (path) => opened.push(path));
  expect(menu.map((row) => row.label ?? '-').map((text) => text.slice(0, 12))).toEqual([
    'New Session', '-', 'Agents', 'Agent 1', 'Agent 2', 'Agent 3', '-', 'Needs you', 'xxxxxxxxxxxx', '-', 'Working now', 'Q3 report',
  ]);
  menu.at(-1).click();
  expect(opened).toEqual(['/workspaces/p1/sessions/s1']);
  expect(menu[8].label.length).toBe(60);
});

test('nothing to show draws nothing', () => {
  const empty = normalizeActivity(null);
  expect(dockMenuTemplate(empty, () => {})).toEqual([]);
  expect(workMenuItems(empty, () => {})).toEqual([]);
  expect(jumpListTasks(empty, { program: 'k', iconPath: 'k', scheme: 'kortix' })).toEqual([]);
});

test('a jump list task opens an app link', () => {
  const [first, agent] = jumpListTasks(activity, { program: 'Kortix.exe', iconPath: 'Kortix.exe', scheme: 'kortix' });
  expect(first.arguments).toBe('kortix://workspaces/p1');
  expect(agent.arguments).toBe('kortix://workspaces/p1/agents/a1');
});
