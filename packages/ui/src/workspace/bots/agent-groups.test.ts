import { describe, expect, test } from 'bun:test';

import { pinnedFirst } from './bot-pins';
import {
  fileAgent,
  moveGroupOnto,
  parseAgentGroups,
  placeAgents,
  removeSection,
  TOP_GROUP,
  type AgentGroup,
} from './agent-groups';

const group = (id: string, agents: string[] = []): AgentGroup => ({ id, name: id, folded: false, agents });
const bots = ['kortix', 'a', 'b', 'c'].map((bot_id) => ({ bot_id, builtin: bot_id === 'kortix' }));
const ids = (list: { bot_id: string }[]) => list.map((bot) => bot.bot_id);

describe('agent sections', () => {
  test('without sections every Agent stays in one list, in its order', () => {
    expect(placeAgents(bots, [], ['c'])).toEqual({ lead: [], groups: [], rest: [...bots] });
  });

  test('My Kortix and pinned Agents lead; filed Agents sit in their section in the list order', () => {
    const placed = placeAgents(bots, [group('work', ['c', 'a'])], ['b']);
    expect(ids(placed.lead)).toEqual(['kortix', 'b']);
    expect(ids(placed.groups[0].bots)).toEqual(['a', 'c']);
    expect(placed.rest).toEqual([]);
  });

  test('a filed My Kortix or pinned Agent goes to its section, and a deleted Agent draws nowhere', () => {
    const placed = placeAgents(bots, [group('work', ['kortix', 'gone'])], []);
    expect(placed.lead).toEqual([]);
    expect(ids(placed.groups[0].bots)).toEqual(['kortix']);
  });

  test('a pinned Agent tops its own section, wherever it is filed, and leads the list when it is in none', () => {
    const pins = ['c'];
    const all = pinnedFirst(bots, pins);
    expect(ids(placeAgents(all, [group('work', ['a', 'c'])], pins).groups[0].bots)).toEqual(['c', 'a']);
    // Out of the section, still pinned: above every section. Unpinned: back among the others.
    const out = fileAgent([group('work', ['a', 'c'])], 'c', null);
    expect(ids(placeAgents(all, out, pins).lead)).toEqual(['c', 'kortix']);
    expect(ids(placeAgents(bots, out, []).rest)).toEqual(['b', 'c']);
  });

  test('a nameless entry of an older version is dropped, and its Agents are in no section', () => {
    const saved = [{ id: TOP_GROUP, agents: ['b'] }, { id: 'line', name: '', agents: ['a'] }, { id: 'work', name: 'Work', folded: true, agents: ['c'] }];
    const placed = placeAgents(bots, parseAgentGroups(JSON.stringify(saved)), []);
    expect(ids(placed.lead)).toEqual(['kortix', 'b']);
    expect(placed.groups.map(({ group }) => [group.name, group.folded])).toEqual([['Work', true]]);
    expect(ids(placed.rest)).toEqual(['a']);
    // Nothing but nameless entries: one plain list.
    expect(parseAgentGroups(JSON.stringify(saved.slice(0, 2)))).toEqual([]);
  });

  test('an Agent is in one section at most, and in none after null', () => {
    const moved = fileAgent([group('x', ['a']), group('y')], 'a', 'y');
    expect(moved.map((entry) => entry.agents)).toEqual([[], ['a']]);
    expect(fileAgent(moved, 'a', null).flatMap((entry) => entry.agents)).toEqual([]);
  });

  test('a section dropped on another takes its place, from above and from below', () => {
    const all = [group('x'), group('y'), group('z')];
    expect(moveGroupOnto(all, 'x', 'z').map((entry) => entry.id)).toEqual(['y', 'z', 'x']);
    expect(moveGroupOnto(all, 'z', 'x').map((entry) => entry.id)).toEqual(['z', 'x', 'y']);
    expect(moveGroupOnto(all, 'x', 'gone')).toEqual(all);
  });

  test('unreadable storage reads as no sections; a repeated Agent keeps its first section', () => {
    expect(parseAgentGroups('{')).toEqual([]);
    expect(parseAgentGroups('{"a":1}')).toEqual([]);
    expect(parseAgentGroups('[null,{"id":"x","name":"X","agents":["a","a",1]},{"id":"y","name":"Y","agents":["a"]}]')).toEqual([
      { id: 'x', name: 'X', folded: false, agents: ['a'] },
      { id: 'y', name: 'Y', folded: false, agents: [] },
    ]);
  });

  test('the last section removed leaves one plain list', () => {
    expect(removeSection(fileAgent([group('Work')], 'a', TOP_GROUP), 'Work')).toEqual([]);
  });
});
