import { describe, expect, test } from 'bun:test';

import { starterKinds } from './bot-starters';
import { BOT_TEMPLATES } from './bot-templates';
import en from '../../../../../apps/web/translations/en.json';

const all = { goals: true, artifacts: true };

describe('starterKinds', () => {
  test('without a template: a goal, a document and a regular check', () => {
    expect(starterKinds(all)).toEqual(['goal', 'document', 'check']);
  });
  test('a template puts its own work first; without goals an engineering one makes an app, any other a document', () => {
    expect(starterKinds({ ...all, template: { group: 'market' } })).toEqual(['role', 'goal', 'check']);
    expect(starterKinds({ goals: false, artifacts: true, template: { group: 'market' } })).toEqual(['role', 'document', 'check']);
    expect(starterKinds({ goals: false, artifacts: true, template: { group: 'engineering' } })).toEqual(['role', 'app', 'check']);
  });
  test('a kind the workspace does not have is left out, and three rows always show', () => {
    expect(starterKinds({ goals: false, artifacts: true })).toEqual(['document', 'app', 'check']);
    expect(starterKinds({ goals: false, artifacts: false })).toEqual(['app', 'check', 'ideas']);
  });
  test('every template has its own card', () => {
    const roles = en.botPage.chat.starters.role as Record<string, unknown>;
    expect(Object.keys(roles).sort()).toEqual(BOT_TEMPLATES.map((template) => template.id).sort());
  });
});
