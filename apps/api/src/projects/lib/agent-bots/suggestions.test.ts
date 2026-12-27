/**
 * Pure rules of Bot task suggestions (suggestions.ts): the key two titles are
 * compared by, the hidden message that asks for suggestions, its queue key,
 * and the note the chat gets when the person starts a suggestion.
 * The DB rules are in `src/__tests__/integration-bot-suggestions.test.ts`.
 */
import { describe, expect, test } from 'bun:test';
import { BOT_TASK_LIMITS } from '@kortix/api-contract';
import { BOT_HANDOFF_CLOSE, BOT_HANDOFF_OPEN, isBotHandoff } from '@kortix/shared';
import { agentSuggestionsRequestNote, suggestionApps, suggestionTitleKey, suggestionsRequestKey } from './suggestions';
import { agentChatTaskNote } from './tasks';

describe('suggestionTitleKey', () => {
  test('case, punctuation and spacing do not make a second task', () => {
    const key = suggestionTitleKey('Review PR #12.');
    expect(key).toBe('review pr 12');
    for (const same of ['review pr 12', '  REVIEW   PR-12 ', 'Review PR: #12!', 'review\tpr\n12']) {
      expect(suggestionTitleKey(same)).toBe(key);
    }
  });

  test('other words are another task', () => {
    expect(suggestionTitleKey('Review PR 12')).not.toBe(suggestionTitleKey('Review PR 13'));
    expect(suggestionTitleKey('Review PR 12')).not.toBe(suggestionTitleKey('Merge PR 12'));
  });

  test('letters of every script count, and width forms fold', () => {
    expect(suggestionTitleKey('Überprüfe das Ticket')).toBe('überprüfe das ticket');
    expect(suggestionTitleKey('チケットを確認')).toBe('チケットを確認');
    // Full-width digits and letters (NFKC) are the same task.
    expect(suggestionTitleKey('Ｒｅｖｉｅｗ ＰＲ １２')).toBe('review pr 12');
  });

  test('a title with no letter or digit keeps its own text', () => {
    expect(suggestionTitleKey('  ???  ')).toBe('???');
    expect(suggestionTitleKey('???')).not.toBe(suggestionTitleKey('!!!'));
  });
});

describe('agentSuggestionsRequestNote', () => {
  const note = agentSuggestionsRequestNote();

  test('a hidden handoff block, short enough for one prompt', () => {
    expect(isBotHandoff(note)).toBe(true);
    expect(note.startsWith(`${BOT_HANDOFF_OPEN}\n`)).toBe(true);
    expect(note.endsWith(`\n${BOT_HANDOFF_CLOSE}`)).toBe(true);
    expect(note.length).toBeLessThan(900);
  });

  test('names the command, the connectors to look at, and the limits', () => {
    expect(note).toContain('kortix board suggest "');
    expect(note).toContain('--detail "<one line: why it matters now and where, for example: assigned to you, due Friday, in the issue tracker>"');
    expect(note).toContain('connected connectors');
    expect(note).toContain('issues, pull requests, mail, calendar, tickets');
    expect(note).toContain('at most 3');
    expect(note).toContain('Do not start the work now.');
    expect(note).toContain('If nothing is connected, suggest nothing');
    // The list shows the tasks: the one post only says what was looked through, and the chat never draws it.
    expect(note).toContain('End with ONE post of one plain sentence');
    expect(note).toContain('Do not list the tasks, and ask nothing.');
  });

  test('names what the person dismissed, so it is not called open again', () => {
    const told = agentSuggestionsRequestNote(null, ['Review the login page', 'Reply <b>now</b>']);
    expect(told).toContain('The person dismissed these: «Review the login page», «Reply b now /b». They no longer wait for a pick.');
    expect(note).not.toContain('dismissed');
  });

  test('asks for fewer suggestions than a chat holds', () => {
    expect(3).toBeLessThan(BOT_TASK_LIMITS.suggestions_max);
  });

  test('names the connected apps with the slug their calls take: the Bot may not list connectors itself', () => {
    const named = agentSuggestionsRequestNote([
      { slug: 'tracker', name: 'Synthetic Tracker' },
      { slug: 'mail', name: 'Mail' },
    ]);
    expect(isBotHandoff(named)).toBe(true);
    expect(named).toContain('Your connected apps: Synthetic Tracker (`tracker`), Mail (`mail`).');
    expect(named).toContain("kortix connectors call <slug> <action> '<json>'");
    expect(named).toContain('kortix connectors discover "');
    expect(named).toContain('If nothing is open, suggest nothing.');
    expect(named).not.toContain('If nothing is connected');
    expect(named).toContain('kortix board suggest "');
    expect(named.length).toBeLessThan(1400);
    // Apps the server could not read: the Bot looks for itself.
    expect(agentSuggestionsRequestNote(null)).toBe(note);
    expect(note).not.toContain('Your connected apps');
  });

  test('names at most 12 apps', () => {
    const many = Array.from({ length: 20 }, (_, i) => ({ slug: `app-${i}`, name: `App ${i}` }));
    const text = agentSuggestionsRequestNote(many);
    expect(text).toContain('App 11 (`app-11`)');
    expect(text).not.toContain('App 12 (`app-12`)');
  });
});

describe('suggestionApps', () => {
  type View = Parameters<typeof suggestionApps>[0];
  type Cell = View['agents'][number]['cells'][string];
  const cell = (granted: boolean, problem: Cell['problem'] = null): Cell => ({
    granted,
    source: granted ? 'access' : 'none',
    policy_set: null,
    accounts: [],
    runs_as: null,
    problem,
    has_hidden_default: false,
  });
  const connector = (slug: string, name: string, built_in = false): View['connectors'][number] => ({ slug, name, policy_sets: [], built_in, available_accounts: [] });
  const view: View = {
    connectors: [
      connector('kortix', 'Kortix', true),
      connector('tracker', 'Synthetic  Tracker'),
      connector('mail', 'Mail'),
      connector('crm', 'CRM'),
      connector('chat', '`Chat` "app"'),
    ],
    agents: [
      { agent: 'ledger', cells: { kortix: cell(true), tracker: cell(true), mail: cell(true, 'no_account'), crm: cell(false), chat: cell(true, 'ask_each_time') } },
      { agent: 'idle', cells: { kortix: cell(true), tracker: cell(false) } },
    ],
  };

  test('the connectors the agent holds with an account to run as; never a Kortix connector', () => {
    expect(suggestionApps(view, 'ledger')).toEqual([
      { slug: 'tracker', name: 'Synthetic Tracker' },
      { slug: 'chat', name: 'Chat app' },
    ]);
  });

  test('an agent that holds none has none; an agent the view does not know is unknown', () => {
    expect(suggestionApps(view, 'idle')).toEqual([]);
    expect(suggestionApps(view, 'nope')).toBeNull();
  });
});

describe('suggestionsRequestKey', () => {
  const at = (iso: string) => new Date(iso);

  test('one key per chat session and minute', () => {
    const first = suggestionsRequestKey('sess-1', at('2026-12-12T09:00:00.000Z'));
    expect(first.startsWith('agent-suggest:sess-1:')).toBe(true);
    expect(suggestionsRequestKey('sess-1', at('2026-12-12T09:00:59.999Z'))).toBe(first);
    expect(suggestionsRequestKey('sess-1', at('2026-12-12T09:01:00.000Z'))).not.toBe(first);
    expect(suggestionsRequestKey('sess-2', at('2026-12-12T09:00:00.000Z'))).not.toBe(first);
  });
});

describe('agentChatTaskNote', () => {
  const ID = '0c5f6f0e-4f0b-4a55-9d3c-2f0f7b1a9e11';

  test("a person's task and a started suggestion read differently; neither asks for a reply", () => {
    const added = agentChatTaskNote('Draft the update', ID);
    const started = agentChatTaskNote('Draft the update', ID, 'suggestion');
    expect(added).toContain(`The person added task «Draft the update» (${ID}).`);
    expect(started).toContain(`The person started your suggestion «Draft the update» (${ID}).`);
    for (const note of [added, started]) {
      expect(isBotHandoff(note)).toBe(true);
      expect(note).toContain('It runs in its own session; you will get its report.');
      expect(note).toContain('Do not reply to this note.');
    }
  });
});
