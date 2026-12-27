import { expect, test } from 'bun:test';
import { grantRequestTitle } from './grant-requests';

const ask = { requesterType: 'agent', agentName: 'product-designer', resourceType: 'permission', level: '' } as const;

test('a permission ask names the agent and what it wants to do, not a permission id', () => {
  expect(grantRequestTitle({ ...ask, resourceId: 'project.review.submit' })).toBe('Product designer asks to send work to Review');
  expect(grantRequestTitle({ ...ask, resourceId: 'workspace.artifact.write' })).toBe('Product designer asks to create and edit artifacts');
});

test('a permission without plain words keeps its id, so the person sees what they grant', () => {
  expect(grantRequestTitle({ ...ask, resourceId: 'project.gitops.push' })).toBe('Product designer asks for permission project.gitops.push');
});
