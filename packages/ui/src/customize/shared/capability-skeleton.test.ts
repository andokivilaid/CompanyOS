import { describe, expect, test } from 'bun:test';

import { sectionSkeletonFrame } from './capability-skeleton';

describe('sectionSkeletonFrame', () => {
  test('Code draws the repository browser on both of its addresses', () => {
    expect(sectionSkeletonFrame('/workspaces/w/settings/code').shape).toBe('files');
    expect(sectionSkeletonFrame('/workspaces/w/admin/repo').shape).toBe('files');
  });

  test('a settings page draws its own section in the settings column', () => {
    expect(sectionSkeletonFrame('/workspaces/w/settings/git')).toMatchObject({ shape: 'form', width: 'max-w-2xl' });
    expect(sectionSkeletonFrame('/workspaces/w/settings/people')).toMatchObject({ shape: 'list', width: 'max-w-5xl' });
    expect(sectionSkeletonFrame('/workspaces/w/settings/notifications')).toMatchObject({ shape: 'form', width: 'max-w-2xl' });
  });

  test('an unknown path and a page below a section keep the neutral frame', () => {
    expect(sectionSkeletonFrame('/workspaces/w/settings/nope').shape).toBe('list');
    expect(sectionSkeletonFrame('/workspaces/w/admin/repo/x').shape).toBe('list');
  });
});
