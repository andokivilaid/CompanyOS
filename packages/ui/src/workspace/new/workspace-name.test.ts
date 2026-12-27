// packages/ui/src/workspace/new/workspace-name.test.ts
import { describe, expect, test } from 'bun:test';

import {
  WORKSPACE_NAME_MAX_LENGTH,
  suggestWorkspaceName,
  validateWorkspaceName,
  workspaceNameMessage,
} from './workspace-name';

describe('validateWorkspaceName', () => {
  test('accepts letters, numbers, spaces, hyphens, underscores and dots', () => {
    expect(validateWorkspaceName('my-agi_company.v2 3')).toEqual({
      ok: true,
      name: 'my-agi_company.v2 3',
    });
  });

  test('trims surrounding whitespace before validating', () => {
    expect(validateWorkspaceName('  suna-web  ')).toEqual({ ok: true, name: 'suna-web' });
  });

  test('rejects an empty or whitespace-only name', () => {
    expect(validateWorkspaceName('')).toEqual({ ok: false, error: 'Name is required' });
    expect(validateWorkspaceName('   ')).toEqual({ ok: false, error: 'Name is required' });
  });

  test('rejects characters the API rejects', () => {
    expect(validateWorkspaceName('my/agi')).toEqual({
      ok: false,
      error: 'Use only letters, numbers, spaces, hyphens, underscores or dots',
    });
    expect(validateWorkspaceName('café')).toEqual({
      ok: false,
      error: 'Use only letters, numbers, spaces, hyphens, underscores or dots',
    });
  });

  test('rejects a name longer than the API ceiling', () => {
    const tooLong = 'a'.repeat(WORKSPACE_NAME_MAX_LENGTH + 1);
    expect(validateWorkspaceName(tooLong)).toEqual({
      ok: false,
      error: `Name must be ${WORKSPACE_NAME_MAX_LENGTH} characters or fewer`,
    });
  });

  test('accepts a name exactly at the ceiling', () => {
    const exact = 'a'.repeat(WORKSPACE_NAME_MAX_LENGTH);
    expect(validateWorkspaceName(exact)).toEqual({ ok: true, name: exact });
  });
});

describe('workspaceNameMessage', () => {
  const t = (key: 'validation.nameRequired' | 'validation.nameCharacters' | 'validation.nameTooLong', vars?: { max: number }) =>
    key === 'validation.nameTooLong' ? `tooLong:${vars?.max}` : key;

  test('a valid name renders no message', () => {
    expect(workspaceNameMessage(validateWorkspaceName('Amber Atlas'), false, t)).toBeNull();
    expect(workspaceNameMessage(validateWorkspaceName('Amber Atlas'), true, t)).toBeNull();
  });

  test('an illegal character reports itself live, before the field is left', () => {
    // KRTX-4627: the error disables submit the moment it exists, so the
    // message must be there when the button goes dark.
    expect(workspaceNameMessage(validateWorkspaceName('bad/name!'), false, t)).toBe(
      'validation.nameCharacters',
    );
  });

  test('a too-long name reports itself live with the limit', () => {
    expect(
      workspaceNameMessage(validateWorkspaceName('a'.repeat(WORKSPACE_NAME_MAX_LENGTH + 1)), false, t),
    ).toBe(`tooLong:${WORKSPACE_NAME_MAX_LENGTH}`);
  });

  test('"required" waits for the field to be left once', () => {
    expect(workspaceNameMessage(validateWorkspaceName(''), false, t)).toBeNull();
    expect(workspaceNameMessage(validateWorkspaceName('   '), true, t)).toBe('validation.nameRequired');
  });
});

describe('suggestWorkspaceName', () => {
  test('names the workspace after the owner\'s first name (KRTX-5734)', () => {
    expect(suggestWorkspaceName({ full_name: 'Ada Lovelace' })).toBe('Ada workspace');
    expect(suggestWorkspaceName({ name: '  grace hopper ' })).toBe('Grace workspace');
  });

  test('keeps only the characters the API accepts in a name', () => {
    expect(suggestWorkspaceName({ full_name: 'Zoë Example' })).toBe('Zoe workspace');
    expect(suggestWorkspaceName({ full_name: "Jean-Luc O'Example" })).toBe('Jean-Luc workspace');
  });

  test('falls back to a neutral name without a usable profile name, never the email', () => {
    for (const metadata of [undefined, {}, { full_name: '' }, { full_name: '   ' }, { name: 42 }, { full_name: '李雷' }, { full_name: '...' }]) {
      expect(suggestWorkspaceName(metadata)).toBe('My workspace');
    }
  });

  test('every suggestion is a valid name, so /new never opens on "Name is required"', () => {
    for (const metadata of [undefined, { full_name: 'Ada Lovelace' }, { full_name: 'Zoë' }, { full_name: 'x'.repeat(500) }]) {
      const name = suggestWorkspaceName(metadata);
      expect(validateWorkspaceName(name)).toEqual({ ok: true, name });
    }
  });
});
