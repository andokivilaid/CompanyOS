import { describe, expect, test } from 'bun:test';
import { ATTRIBUTION_MAX_DEPTH, type ChainNode, attributeChains, resolveAgentName, rosterOf } from './attribution';

const roster = rosterOf(
  {
    specs: [
      { name: 'support', primary: true },
      { name: 'viewer' },
      { name: 'research', primary: true },
    ] as never,
    defaultAgent: 'research',
    builtinAgents: { my_kortix: true } as never,
  },
  null,
);

/** Every Bot of the roster: the caller may use them all. */
const ALL: ReadonlySet<string> = roster.primary;

function chain(startId: string, ...links: Array<[sessionId: string, agentName: string | null, chatAgent?: string]>): ChainNode[] {
  return links.map(([sessionId, agentName, chatAgent], depth) => ({ startId, sessionId, agentName, depth, chatAgent: chatAgent ?? null }));
}

describe('rosterOf', () => {
  test('lists the primary agents and My Kortix when it runs', () => {
    expect([...roster.primary].sort()).toEqual(['mykortix', 'research', 'support']);
    expect(roster.defaultAgent).toBe('research');
  });

  test('leaves out a disabled primary agent: it is no Bot the caller may use', () => {
    const withDisabled = rosterOf({ specs: [{ name: 'broken', primary: true, enabled: false }, { name: 'ok', primary: true }] as never, defaultAgent: null, builtinAgents: {} as never }, null);
    expect([...withDisabled.primary]).toEqual(['ok']);
  });

  test('falls back to projects.metadata.default_agent when the manifest names none', () => {
    const r = rosterOf({ specs: [], defaultAgent: null, builtinAgents: undefined }, 'support');
    expect(r.defaultAgent).toBe('support');
    expect(r.primary.size).toBe(0);
  });

  test('an unreadable config has no Bots and no default', () => {
    const r = rosterOf(null, undefined);
    expect(r).toEqual({ defaultAgent: null, primary: new Set() });
  });
});

describe('resolveAgentName', () => {
  test('resolves the default sentinel and canonicalizes the legacy My Kortix slug', () => {
    expect(resolveAgentName('default', roster)).toBe('research');
    expect(resolveAgentName('meta', roster)).toBe('mykortix');
    expect(resolveAgentName('viewer', roster)).toBe('viewer');
    expect(resolveAgentName(null, roster)).toBeNull();
    expect(resolveAgentName('  ', roster)).toBeNull();
    expect(resolveAgentName('default', { defaultAgent: null })).toBeNull();
  });
});

describe('attributeChains', () => {
  test('a primary agent session is its own Bot', () => {
    const out = attributeChains(chain('s1', ['s1', 'support']), roster, ALL);
    expect(out.get('s1')).toEqual({ agentName: 'support', botId: 'support' });
  });

  test('a helper session keeps its own agent and rolls up to the nearest primary ancestor', () => {
    const out = attributeChains(chain('w1', ['w1', 'viewer'], ['p1', 'viewer'], ['root', 'support']), roster, ALL);
    expect(out.get('w1')).toEqual({ agentName: 'viewer', botId: 'support' });
  });

  test('the nearest Bot wins over a farther one', () => {
    const out = attributeChains(chain('w1', ['w1', 'viewer'], ['p1', 'research'], ['root', 'support']), roster, ALL);
    expect(out.get('w1')?.botId).toBe('research');
  });

  test('a v1 Bot chat or chat run belongs to the chat agent, before its own agent is read', () => {
    const out = attributeChains(chain('c1', ['c1', 'viewer'], ['chat', 'support', 'research']), roster, ALL);
    expect(out.get('c1')).toEqual({ agentName: 'viewer', botId: 'research', chatBot: 'research' });
    const own = attributeChains(chain('run', ['run', 'viewer', 'support']), roster, ALL);
    expect(own.get('run')).toEqual({ agentName: 'viewer', botId: 'support', chatBot: 'support' });
  });

  test("a chat tree names the caller's current DM session only when the chain reaches it", () => {
    const current = chain('task', ['task', 'viewer', 'support'], ['dm', 'support', 'support']);
    current[1]!.ownCurrentChat = true;
    expect(attributeChains(current, roster, ALL).get('task')).toEqual({ agentName: 'viewer', botId: 'support', chatBot: 'support', chatSession: 'dm' });
    // An earlier generation, or another person's chat: the chain reaches no current DM of the caller.
    const old = chain('task', ['task', 'viewer', 'support'], ['dm-old', 'support', 'support']);
    expect(attributeChains(old, roster, ALL).get('task')).toEqual({ agentName: 'viewer', botId: 'support', chatBot: 'support' });
  });

  test('a primary agent session outside a Bot chat names the Bot but no chat', () => {
    expect(attributeChains(chain('s1', ['s1', 'support']), roster, ALL).get('s1')?.chatBot).toBeUndefined();
  });

  test('the default sentinel and the legacy slug attribute to the agent they name', () => {
    expect(attributeChains(chain('d', ['d', 'default']), roster, ALL).get('d')).toEqual({ agentName: 'research', botId: 'research' });
    expect(attributeChains(chain('m', ['m', 'meta']), roster, ALL).get('m')).toEqual({ agentName: 'mykortix', botId: 'mykortix' });
  });

  test('no primary agent in the chain: the agent, no Bot', () => {
    const out = attributeChains(chain('w', ['w', 'viewer'], ['p', 'viewer']), roster, ALL);
    expect(out.get('w')).toEqual({ agentName: 'viewer', botId: null });
  });

  test('an ancestor past the depth bound does not count', () => {
    const links: Array<[string, string]> = Array.from({ length: ATTRIBUTION_MAX_DEPTH + 1 }, (_, i) => [`a${i}`, 'viewer']);
    links.push(['far', 'support']);
    expect(attributeChains(chain('a0', ...links), roster, ALL).get('a0')).toEqual({ agentName: 'viewer', botId: null });
  });

  test('a Bot the caller may not use attributes to none; the agent stays', () => {
    const usable = new Set(['research']);
    const out = attributeChains(chain('w1', ['w1', 'viewer'], ['root', 'support']), roster, usable);
    expect(out.get('w1')).toEqual({ agentName: 'viewer', botId: null });
    // The nearest Bot decides: a farther usable one is not used in its place.
    const near = attributeChains(chain('w2', ['w2', 'viewer'], ['p', 'support'], ['root', 'research']), roster, usable);
    expect(near.get('w2')).toEqual({ agentName: 'viewer', botId: null });
    expect(attributeChains(chain('c', ['c', 'viewer', 'support']), roster, usable).get('c')?.botId).toBeNull();
  });

  test('rows arrive in any order and several chains share one batch', () => {
    const nodes = [...chain('x', ['x', 'viewer'], ['xp', 'support']), ...chain('y', ['y', 'research'])].reverse();
    const out = attributeChains(nodes, roster, ALL);
    expect(out.get('x')).toEqual({ agentName: 'viewer', botId: 'support' });
    expect(out.get('y')).toEqual({ agentName: 'research', botId: 'research' });
    expect(out.has('missing')).toBe(false);
  });
});
