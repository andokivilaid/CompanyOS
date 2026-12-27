import { expect, test } from 'bun:test';
import type { SessionAsk } from './session-asks';

// Type-only fixtures: these never manufacture trusted question JSON.
type Assert<T extends true> = T;
type Assignable<A, B> = [A] extends [B] ? true : false;
type Envelope = Omit<SessionAsk, 'kind'>;
type Question = Extract<SessionAsk, { kind: 'question' }>;
type Permission = Extract<SessionAsk, { kind: 'permission' }>;
type Approval = Extract<SessionAsk, { kind: 'approval' }>;
type Access = Extract<SessionAsk, { kind: 'access' }>;

type MissingQuestion = Assert<Assignable<Envelope & { kind: 'question' }, SessionAsk> extends false ? true : false>;
type MissingPermission = Assert<Assignable<Envelope & { kind: 'permission' }, SessionAsk> extends false ? true : false>;
type MissingApproval = Assert<Assignable<Envelope & { kind: 'approval' }, SessionAsk> extends false ? true : false>;
type MissingAccess = Assert<Assignable<Envelope & { kind: 'access' }, SessionAsk> extends false ? true : false>;
type WrongQuestion = Assert<Assignable<Omit<Question, 'kind'> & { kind: 'permission' }, SessionAsk> extends false ? true : false>;
type WrongPermission = Assert<Assignable<Omit<Permission, 'kind'> & { kind: 'approval' }, SessionAsk> extends false ? true : false>;
type WrongApproval = Assert<Assignable<Omit<Approval, 'kind'> & { kind: 'access' }, SessionAsk> extends false ? true : false>;
type WrongAccess = Assert<Assignable<Omit<Access, 'kind'> & { kind: 'question' }, SessionAsk> extends false ? true : false>;

test('kind narrowing exposes exactly the required matching payload', () => {
  const ask: SessionAsk = {
    id: 'question:synthetic', kind: 'question', session_id: 'synthetic', surface_session_id: 'synthetic',
    agent_name: null, request_id: 'synthetic', title: 'Synthetic', asked_at: '', expires_at: null,
    question: { questions: null },
  };
  const valid: [MissingQuestion, MissingPermission, MissingApproval, MissingAccess, WrongQuestion, WrongPermission, WrongApproval, WrongAccess] = [true, true, true, true, true, true, true, true];
  expect(valid.every(Boolean)).toBe(true);
  expect(ask.question.questions).toBeNull();
});
