import { beforeEach, describe, expect, test } from 'bun:test';

import { draftFileName, parseDraft } from './draft-document';
import { signupChatKickoff } from './kickoff';
import { answersBefore, companyAnswer, currentStep, heardFromLeft, useSignupChatStore } from './signup-chat-store';
import { toolsFor } from './tools';

const chat = () => useSignupChatStore.getState();
const WORK = { useCase: 'sales', label: 'Sales' } as const;
const DRAFT = '# Rival brief\n1. Who they are\n2. **Where** they win\n3. Prices\n4. What to do\n\n## Who they are\nTwo rivals.\n\n| A | B |\n|---|---|\n| 1 | 2 |';

beforeEach(() => chat().stop());

describe('the draft', () => {
  test('gives its title and outline before part one is written, then its text', () => {
    expect(parseDraft('# Rival brief\n1. Who they are\n2. Where')).toEqual({ title: 'Rival brief', parts: ['Who they are', 'Where'], body: '' });
    const doc = parseDraft(DRAFT);
    expect(doc.parts).toEqual(['Who they are', 'Where they win', 'Prices', 'What to do']);
    expect(doc.body).toStartWith('Two rivals.');
    expect(doc.body).toContain('| 1 | 2 |');
  });
  test('without an outline the whole text is the document', () => {
    expect(parseDraft('Just text.\n1. a list item')).toEqual({ title: '', parts: [], body: 'Just text.\n1. a list item' });
  });
  test('names its file in any script', () => {
    expect(draftFileName('Rival brief: Q1/2')).toBe('rival-brief-q1-2.md');
    expect(draftFileName('競合ブリーフ')).toBe('競合ブリーフ.md');
    expect(draftFileName('../../')).toBe('draft.md');
  });
});

describe('the steps', () => {
  test('a work email answers the company question, until the person says it is not theirs', () => {
    chat().start('u1', 'contoso.example');
    expect(currentStep(chat())).toBe('work');
    chat().answer('work', WORK);
    expect(companyAnswer(chat())).toEqual({ audience: 'company', site: 'contoso.example', label: '' });
    expect(currentStep(chat())).toBe('job');
    chat().rejectEmailCompany();
    expect(currentStep(chat())).toBe('company');
  });
  test('a personal email gets the company question', () => {
    chat().start('u1', null);
    chat().answer('work', WORK);
    expect(currentStep(chat())).toBe('company');
  });
  test('Change forgets the answer and the later ones, and a new tool keeps the document', () => {
    chat().start('u1', null);
    chat().setWorkspace('p1', 'a1');
    chat().answer('work', WORK);
    chat().answer('company', { audience: 'personal', site: '', label: 'Just me' });
    chat().answer('job', { text: 'Plan a trip', suggested: true });
    chat().answer('tools', { picked: ['gmail'], label: 'Gmail' });
    chat().setDraft({ state: 'done', text: DRAFT });
    chat().rewind('tools');
    expect(chat().draft?.state).toBe('done');
    expect(currentStep(chat())).toBe('tools');
    chat().rewind('job');
    expect(chat().draft).toBeNull();
    expect(Object.keys(chat().answers)).toEqual(['work', 'company']);
    expect(chat().projectId).toBe('p1');
    expect(answersBefore({ work: WORK }, 'work')).toEqual({});
  });
});

describe('Finish this document', () => {
  const t = (key: string) => key;
  const toCard = () => {
    chat().start('u1', 'contoso.example');
    chat().setWorkspace('p1', 'a1');
    chat().answer('work', WORK);
    chat().answer('job', { text: 'Research rivals', suggested: true });
    chat().setDraft({ state: 'done', text: DRAFT });
    chat().goToCard();
  };
  test('goes to the card, and what it passed by is asked later', () => {
    toCard();
    expect(currentStep(chat())).toBe('pay');
    expect(heardFromLeft('p1')).toBe(true);
    expect(heardFromLeft('another')).toBe(false);
    expect(signupChatKickoff('p1', t)!.text.split('\n')).toEqual(['job', 'company', 'finish', 'askTools', 'invite']);
    chat().answer('heard_from', { id: 'youtube', label: 'YouTube' });
    expect(heardFromLeft('p1')).toBe(false);
  });
  test('Change brings the questions back', () => {
    toCard();
    chat().rewind('job');
    chat().answer('job', { text: 'Plan a launch', suggested: true });
    expect(currentStep(chat())).toBe('tools');
    expect(heardFromLeft('p1')).toBe(false);
  });
  test('tools already picked are not asked again', () => {
    toCard();
    chat().answer('tools', { picked: ['gmail'], label: '' });
    expect(signupChatKickoff('p1', t)!.text).not.toContain('askTools');
  });
});

describe('the tools', () => {
  test('six for every kind of work', () => {
    for (const useCase of ['founder', 'engineering', 'product_design', 'sales', 'marketing', 'support', 'finance_ops', 'hr_recruiting', 'other', undefined] as const) {
      expect(toolsFor(useCase, false)).toHaveLength(6);
    }
    expect(toolsFor('sales', true)[0]!.slug).toBe('gmail');
  });
});

describe('the first message after the card', () => {
  const t = (key: string, values?: Record<string, string>) => `${key}:${Object.values(values ?? {}).join()}`;
  test('continues the document, connects the tools and invites the team', async () => {
    chat().start('u1', 'contoso.example');
    chat().setWorkspace('p1', 'a1');
    chat().answer('work', WORK);
    chat().answer('job', { text: 'Research rivals', suggested: false });
    chat().answer('tools', { picked: ['gmail', 'hubspot'], label: '' });
    chat().setDraft({ state: 'done', text: DRAFT });
    const kickoff = signupChatKickoff('p1', t)!;
    expect(kickoff.text.split('\n')).toEqual(['job:Research rivals', 'company:contoso.example', 'finish:Where they win; Prices; What to do', 'tools:Gmail, HubSpot', 'invite:']);
    const [file] = kickoff.files;
    if (file?.kind !== 'local') throw new Error('no file');
    expect(file.file.name).toBe('rival-brief.md');
    expect(await file.file.text()).toBe(DRAFT);
    expect(signupChatKickoff('another', t)).toBeNull();
  });
  test('without a draft it asks for the job itself, and a person alone invites nobody', () => {
    chat().start('u1', null);
    chat().setWorkspace('p1', 'a1');
    chat().answer('work', WORK);
    chat().answer('company', { audience: 'personal', site: '', label: '' });
    chat().answer('job', { text: 'Plan a trip', suggested: true });
    chat().setDraft({ state: 'failed', text: '' });
    expect(signupChatKickoff('p1', t)).toEqual({ text: 'job:Plan a trip', files: [] });
  });
  test('no job, no kickoff', () => {
    chat().start('u1', null);
    chat().setWorkspace('p1', 'a1');
    expect(signupChatKickoff('p1', t)).toBeNull();
  });
});
