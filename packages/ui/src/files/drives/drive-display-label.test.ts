import { expect, test } from 'bun:test';
import { driveDisplayLabel, driveLocationLabel, driveMountHint } from './drive-display-label';

const copy: Record<string, string> = { projectFiles: 'Project files', users: 'Users', allFiles: 'All files' };
const t = (key: string, values?: { name: string }) => (key === 'namedFolder' ? `${values?.name} (folder)` : (copy[key] ?? key));

test('the project folder has one name, and its session path stands beside it', () => {
  expect(driveDisplayLabel('/Project', t)).toBe('Project files');
  expect(driveDisplayLabel('Project', t)).toBe('Project files');
  expect(driveMountHint('/Project')).toBe('/drives/project');
  expect(driveMountHint('Project/studio/cuts')).toBe('/drives/project/studio/cuts');
});

test('a folder someone made never reads as the project folder or as a session path', () => {
  expect(driveDisplayLabel('/Project files', t)).toBe('Project files (folder)');
  expect(driveDisplayLabel('/Workspace', t)).toBe('Workspace (folder)');
  for (const path of ['/Projects', '/Company', '/Company/Project', '/']) {
    expect(driveDisplayLabel(path, t)).toBeUndefined();
    expect(driveMountHint(path)).toBeNull();
  }
});

test('a location reads in the names the folder tree shows', () => {
  expect(driveLocationLabel('/', t)).toBe('All files');
  expect(driveLocationLabel('/Project/studio', t)).toBe('Project files / studio');
  expect(driveLocationLabel('/Users/ana', t)).toBe('Users / ana');
  expect(driveLocationLabel('/Workspace/drafts', t)).toBe('Workspace (folder) / drafts');
});
