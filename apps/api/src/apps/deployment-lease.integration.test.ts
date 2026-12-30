import { afterAll, beforeAll, expect, test } from 'bun:test';
import { appDeployments, apps } from '@kortix/db';
import { accountsView, projectsView, insertAccountRow, insertProjectRow, deleteAccountRows, deleteProjectRows } from '../workspaces/rows';
import { eq } from 'drizzle-orm';
import { db } from '../shared/db';
import { renewLease } from './deployment-worker';

const accountId = crypto.randomUUID();
const projectId = crypto.randomUUID();
const appId = crypto.randomUUID();
const deploymentId = crypto.randomUUID();
const owner = 'local-worker';

beforeAll(async () => {
  await insertAccountRow({ accountId, name: 'Lease fixture' });
  await insertProjectRow({ projectId, accountId, name: 'Lease fixture', repoUrl: 'https://example.test/lease.git' });
  await db.insert(apps).values({ appId, accountId, projectId, name: 'Lease fixture', slug: 'lease-fixture', routeKey: appId.replaceAll('-', '').slice(0, 16) });
  await db.insert(appDeployments).values({ deploymentId, appId, version: 1, status: 'checking', sourceKind: 'oci_image', runtimeVersion: 'fixture', createdBy: projectId, leaseOwner: owner });
});
afterAll(async () => {
  await db.delete(appDeployments).where(eq(appDeployments.deploymentId, deploymentId));
  await db.delete(apps).where(eq(apps.appId, appId));
  await deleteProjectRows(eq(projectsView.projectId, projectId));
  await deleteAccountRows(eq(accountsView.accountId, accountId));
});

test('renewing after activation releases the heartbeat instead of reporting lease loss', async () => {
  await db.update(appDeployments).set({ status: 'ready', leaseOwner: null, leaseExpiresAt: null }).where(eq(appDeployments.deploymentId, deploymentId));
  expect(await renewLease(deploymentId, owner)).toBe('released');
  const [row] = await db.select().from(appDeployments).where(eq(appDeployments.deploymentId, deploymentId));
  expect(row).toBeDefined();
  expect(row?.leaseExpiresAt).toBeNull();
});

test('a live owned deployment renews, but another worker owning it remains an error', async () => {
  await db.update(appDeployments).set({ status: 'checking', leaseOwner: owner }).where(eq(appDeployments.deploymentId, deploymentId));
  expect(await renewLease(deploymentId, owner)).toBe('renewed');
  await db.update(appDeployments).set({ leaseOwner: 'other-worker' }).where(eq(appDeployments.deploymentId, deploymentId));
  await expect(renewLease(deploymentId, owner)).rejects.toThrow('lost deployment lease');
  await db.update(appDeployments).set({ status: 'failed', leaseOwner: null }).where(eq(appDeployments.deploymentId, deploymentId));
  await expect(renewLease(deploymentId, owner)).rejects.toThrow('lost deployment lease');
  await expect(renewLease(crypto.randomUUID(), owner)).rejects.toThrow('lost deployment lease');
});
