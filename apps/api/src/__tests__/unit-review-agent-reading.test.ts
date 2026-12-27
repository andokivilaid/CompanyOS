import { describe, expect, test } from 'bun:test';
import { heldByPerson, workAction, workSubmission } from '../projects/review-work';
import { textForAgent } from '../projects/review-work-access';

const files = [{ path: 'plan.md', ref: 'a'.repeat(40) }];

describe('what an agent reads of a page', () => {
  test('keeps the words, drops the styles, and says when a picture was inside', () => {
    const page = '<style>h1{color:red}</style><h1>Spring menu</h1><img src="data:image/png;base64,AAAA+/=="><p>Tea, $3</p>';
    expect(textForAgent(page)).toEqual({ text: '<style>[styles not shown to you]</style><h1>Spring menu</h1><img src="[embedded file]"><p>Tea, $3</p>', pictures: true });
    expect(textForAgent('a,b\n1,2')).toEqual({ text: 'a,b\n1,2', pictures: false });
  });
});

describe('naming an agent', () => {
  test('the action and its agent go together', () => {
    const base = { key: 'k', revision: 1 };
    expect(workAction.safeParse({ ...base, verdict: 'assign_agent', reviewer_agent: 'editor' }).success).toBe(true);
    expect(workAction.safeParse({ ...base, verdict: 'assign_agent' }).success).toBe(false);
    expect(workAction.safeParse({ ...base, verdict: 'approve', reviewer_agent: 'editor' }).success).toBe(false);
    expect(workSubmission.safeParse({ key: 'k', next: 'Publish', files, reviewer_agent: 'editor' }).success).toBe(true);
  });

  test('a person holds a review until an agent is asked again', () => {
    const at = (...kinds: string[]) => heldByPerson({ events: kinds.map((kind) => ({ kind })) as never });
    expect(at('submitted')).toBe(false);
    expect(at('submitted', 'escalate')).toBe(true);
    expect(at('submitted', 'reassign', 'assign_agent')).toBe(false);
    expect(at('submitted', 'assign_agent', 'takeover')).toBe(true);
  });
});
