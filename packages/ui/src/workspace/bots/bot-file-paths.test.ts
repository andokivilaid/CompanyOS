import { describe, expect, test } from 'bun:test';

import { boxPathOf, uploadFolderOf } from './bot-file-paths';

const folders = { personalFolder: '/Users/sam', agentFolder: '/Agents/designer' };

describe('boxPathOf', () => {
  test('a file in the sender folder maps to /drives/me', () => {
    expect(boxPathOf('/Users/sam/notes/x.pdf', folders)).toBe('/drives/me/notes/x.pdf');
  });

  test('a file in the Agent folder maps to /drives/agent', () => {
    expect(boxPathOf('/Agents/designer/brief.md', folders)).toBe('/drives/agent/brief.md');
  });

  test('a trailing slash on a folder does not matter', () => {
    expect(boxPathOf('/Users/sam/a.txt', { personalFolder: '/Users/sam/' })).toBe('/drives/me/a.txt');
  });

  test('a file in another folder is not mounted', () => {
    expect(boxPathOf('/Users/other/a.txt', folders)).toBeNull();
    expect(boxPathOf('/Shared/a.txt', folders)).toBeNull();
  });

  test('a name that only starts with the folder name is not inside it', () => {
    expect(boxPathOf('/Users/samantha/a.txt', folders)).toBeNull();
  });

  test('the folder itself and a path that climbs out are not files in it', () => {
    expect(boxPathOf('/Users/sam/', folders)).toBeNull();
    expect(boxPathOf('/Users/sam/../other/a.txt', folders)).toBeNull();
  });

  test('no known folder maps nothing', () => {
    expect(boxPathOf('/Users/sam/a.txt', {})).toBeNull();
    expect(boxPathOf('/Users/sam/a.txt', { personalFolder: null, agentFolder: null })).toBeNull();
  });
});

describe('uploadFolderOf', () => {
  test('one folder per send under Uploads, with no colons', () => {
    expect(uploadFolderOf('/Users/sam', new Date('2026-12-15T10:20:30.456Z'))).toBe('/Users/sam/Uploads/2026-12-15T10-20-30-456Z');
  });
});
