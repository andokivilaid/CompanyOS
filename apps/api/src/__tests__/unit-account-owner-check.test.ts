/**
 * The owner check of a private account in an agent's YAML (Drive-style
 * Access Plan A1.5, design §4 item 5): with `path_access` on, `accounts` is
 * what an agent runs as, so a change that gives an agent a private account
 * needs that account's owner, as the access route's 403 `account_owner_only`
 * does. Pure: two parsed manifests and the caller. Every fixture is synthetic.
 */
import { describe, expect, test } from 'bun:test';
import { PRIVATE_ACCOUNT_RULES_CHANGE_NEEDS_OWNER, SUGGESTION_AUTHOR_GIVES_OWN_ACCOUNT, ungivablePrivateAccounts } from '../projects/config-source/account-owner';

const OWNER = '11111111-2222-4333-8444-555555555555';
const OTHER = '66666666-7777-4888-8999-000000000000';
const THIRD = '22222222-3333-4444-8555-666666666666';
const CRM = 'synthetic-crm';

type Entry = Record<string, unknown>;
const manifest = (agents: Record<string, Entry[] | undefined>, crm = CRM) => ({
  agents: Object.fromEntries(
    Object.entries(agents).map(([agent, list]) => [agent, { description: 'Synthetic.', ...(list ? { accounts: { [crm]: list } } : {}) }]),
  ),
});
const priv = (extra: Entry = {}): Entry => ({ account: 'Private inbox', owner: OWNER, ...extra });
const shared = (extra: Entry = {}): Entry => ({ account: 'Shared inbox', ...extra });
const names = (out: ReturnType<typeof ungivablePrivateAccounts>) => out.map((e) => `${e.agent}/${e.connector} ${e.account} ${e.owner}`);

describe('a change that gives an agent a private account needs its owner, a person', () => {
  test('an added private entry: the owner gives it; another person, or no person (an agent session), may not', () => {
    const before = manifest({ alpha: [shared()] });
    const after = manifest({ alpha: [shared(), priv()] });
    expect(ungivablePrivateAccounts(before, after, { userId: OWNER })).toEqual([]);
    expect(names(ungivablePrivateAccounts(before, after, { userId: OTHER }))).toEqual([`alpha/${CRM} Private inbox ${OWNER}`]);
    expect(names(ungivablePrivateAccounts(before, after, null))).toEqual([`alpha/${CRM} Private inbox ${OWNER}`]);
  });

  test('the owner id matches whatever its letter case', () => {
    const after = manifest({ alpha: [priv({ owner: OWNER.toUpperCase() })] });
    expect(ungivablePrivateAccounts(manifest({ alpha: undefined }), after, { userId: OWNER })).toEqual([]);
  });

  test('a removal, a shared entry, and an edit elsewhere in the file need no owner', () => {
    const given = manifest({ alpha: [shared(), priv()] });
    expect(ungivablePrivateAccounts(given, manifest({ alpha: [shared()] }), { userId: OTHER })).toEqual([]);
    expect(ungivablePrivateAccounts(given, manifest({ alpha: undefined }), null)).toEqual([]);
    expect(ungivablePrivateAccounts(manifest({ alpha: [] }), manifest({ alpha: [shared()] }), null)).toEqual([]);
    const edited = manifest({ alpha: [shared(), priv()] });
    (edited.agents.alpha as Entry).description = 'Synthetic, reworded.';
    expect(ungivablePrivateAccounts(given, edited, null)).toEqual([]);
  });

  test('a new owner, a new label, another connector or another agent is a new private entry: it needs its owner', () => {
    const before = manifest({ alpha: [priv()], beta: undefined });
    const cases: Array<[string, ReturnType<typeof manifest>]> = [
      ['owner', manifest({ alpha: [priv({ owner: OTHER })], beta: undefined })],
      ['label', manifest({ alpha: [priv({ account: 'Other inbox' })], beta: undefined })],
      ['connector', manifest({ alpha: [priv()], beta: undefined }, 'other-crm')],
      ['agent', manifest({ alpha: undefined, beta: [priv()] })],
    ];
    for (const [what, after] of cases) {
      expect({ what, out: ungivablePrivateAccounts(before, after, { userId: THIRD }).length }).toEqual({ what, out: 1 });
    }
    // A new owner: that owner gives it; the old owner may not.
    expect(ungivablePrivateAccounts(before, cases[0]![1], { userId: OTHER })).toEqual([]);
    expect(ungivablePrivateAccounts(before, cases[0]![1], { userId: OWNER }).map((e) => e.owner)).toEqual([OTHER]);
  });

  test('the same entry written with spaces or a connector alias is not new', () => {
    const before = manifest({ alpha: [priv()] });
    const after = manifest({ alpha: [priv({ account: '  Private inbox ', owner: ` ${OWNER} ` })] }, ` ${CRM} `);
    expect(ungivablePrivateAccounts(before, after, null)).toEqual([]);
  });

  test(`a rule change of a given private entry needs its owner while PRIVATE_ACCOUNT_RULES_CHANGE_NEEDS_OWNER (${PRIVATE_ACCOUNT_RULES_CHANGE_NEEDS_OWNER})`, () => {
    expect(PRIVATE_ACCOUNT_RULES_CHANGE_NEEDS_OWNER).toBe(true);
    const before = manifest({ alpha: [shared(), priv({ policy_set: 'read-only' })] });
    expect(ungivablePrivateAccounts(before, manifest({ alpha: [shared(), priv()] }), { userId: OTHER })).toHaveLength(1);
    expect(ungivablePrivateAccounts(before, manifest({ alpha: [shared(), priv({ policy_set: 'own' })] }), { userId: OTHER })).toHaveLength(1);
    expect(ungivablePrivateAccounts(before, manifest({ alpha: [shared(), priv()] }), { userId: OWNER })).toEqual([]);
  });

  test('a private entry that becomes the default needs its owner; one that stops being the default does not', () => {
    const notDefault = manifest({ alpha: [shared(), priv()] });
    const marked = manifest({ alpha: [shared(), priv({ default: true })] });
    const first = manifest({ alpha: [priv(), shared()] });
    expect(ungivablePrivateAccounts(notDefault, marked, { userId: OTHER })).toHaveLength(1);
    expect(ungivablePrivateAccounts(notDefault, first, { userId: OTHER })).toHaveLength(1);
    expect(ungivablePrivateAccounts(marked, notDefault, { userId: OTHER })).toEqual([]);
    expect(ungivablePrivateAccounts(first, notDefault, null)).toEqual([]);
  });

  test('a version before that does not read: every private entry of the change needs its owner', () => {
    expect(ungivablePrivateAccounts(null, manifest({ alpha: [shared(), priv()] }), { userId: OTHER })).toHaveLength(1);
    expect(ungivablePrivateAccounts(null, manifest({ alpha: [shared(), priv()] }), { userId: OWNER })).toEqual([]);
  });
});

describe(`AD52: the accept of a suggestion its owner wrote (SUGGESTION_AUTHOR_GIVES_OWN_ACCOUNT ${SUGGESTION_AUTHOR_GIVES_OWN_ACCOUNT})`, () => {
  test("a manager accepts the author's own private account; an account of anyone else still needs its owner", () => {
    const before = manifest({ alpha: [shared()] });
    const after = manifest({ alpha: [shared(), priv(), priv({ owner: THIRD })] });
    expect(names(ungivablePrivateAccounts(before, after, { userId: OTHER }, { userId: OWNER }))).toEqual([`alpha/${CRM} Private inbox ${THIRD}`]);
    expect(names(ungivablePrivateAccounts(before, after, { userId: OTHER }, null))).toEqual([`alpha/${CRM} Private inbox ${OWNER}`, `alpha/${CRM} Private inbox ${THIRD}`]);
    // No person merges (an automerge): the author alone gives their own.
    expect(names(ungivablePrivateAccounts(before, after, null, { userId: OWNER }))).toEqual([`alpha/${CRM} Private inbox ${THIRD}`]);
  });
});
