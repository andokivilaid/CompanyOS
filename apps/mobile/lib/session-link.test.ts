import { describe, expect, test } from 'bun:test';
import { isWorkspaceWebUrl, sessionLinkFromUrl } from './session-link';

const LINK = { projectId: 'proj-1', sessionId: 'ses-1' };

describe('sessionLinkFromUrl', () => {
  test('reads the web session page on every Kortix host', () => {
    expect(sessionLinkFromUrl('https://kortix.com/workspaces/proj-1/sessions/ses-1')).toEqual(LINK);
    expect(sessionLinkFromUrl('https://www.kortix.com/workspaces/proj-1/sessions/ses-1')).toEqual(LINK);
    expect(sessionLinkFromUrl('https://Staging.kortix.com/workspaces/proj-1/sessions/ses-1/')).toEqual(LINK);
  });

  test('ignores the query and the fragment', () => {
    expect(sessionLinkFromUrl('https://kortix.com/workspaces/proj-1/sessions/ses-1?x=1#m2')).toEqual(LINK);
  });

  test('reads the custom scheme', () => {
    expect(sessionLinkFromUrl('kortix://workspaces/proj-1/sessions/ses-1')).toEqual(LINK);
    expect(sessionLinkFromUrl('kortix:///workspaces/proj-1/sessions/ses-1')).toEqual(LINK);
  });

  test('returns null for every other URL', () => {
    expect(sessionLinkFromUrl('https://kortix.com/workspaces/proj-1/sessions')).toBeNull();
    expect(sessionLinkFromUrl('https://kortix.com/workspaces/proj-1/sessions/ses-1/extra')).toBeNull();
    expect(sessionLinkFromUrl('https://kortix.com/workspaces/proj-1')).toBeNull();
    expect(sessionLinkFromUrl('https://kortix.com/share/abc')).toBeNull();
    expect(sessionLinkFromUrl('https://example.com/workspaces/proj-1/sessions/ses-1')).toBeNull();
    expect(sessionLinkFromUrl('http://kortix.com/workspaces/proj-1/sessions/ses-1')).toBeNull();
    expect(sessionLinkFromUrl('kortix://projects/proj-1')).toBeNull();
    expect(sessionLinkFromUrl('/projects/proj-1')).toBeNull();
    expect(sessionLinkFromUrl('https://kortix.com/workspaces/%E0%A4%A/sessions/ses-1')).toBeNull();
  });

  test('rejects ids that decode to path syntax', () => {
    expect(sessionLinkFromUrl('kortix://workspaces/proj-1/sessions/..%2Fleave%23x')).toBeNull();
    expect(sessionLinkFromUrl('https://kortix.com/workspaces/proj-1/sessions/ses%3Fa%3D1')).toBeNull();
    expect(sessionLinkFromUrl('https://kortix.com/workspaces/..%2F..%2Fx/sessions/ses-1')).toBeNull();
    expect(sessionLinkFromUrl('https://kortix.com/workspaces/proj-1/sessions/..')).toBeNull();
  });
});

describe('isWorkspaceWebUrl', () => {
  test('matches every workspace page on a Kortix host', () => {
    expect(isWorkspaceWebUrl('https://kortix.com/workspaces/proj-1/sessions/')).toBe(true);
    expect(isWorkspaceWebUrl('https://kortix.com/workspaces/proj-1/sessions/ses-1/extra')).toBe(true);
  });

  test('ignores other hosts and paths', () => {
    expect(isWorkspaceWebUrl('https://example.com/workspaces/proj-1')).toBe(false);
    expect(isWorkspaceWebUrl('https://kortix.com/workspacesx')).toBe(false);
    expect(isWorkspaceWebUrl('https://kortix.com/share/abc')).toBe(false);
  });
});
