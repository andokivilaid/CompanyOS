// `/health/ready` is the load balancer's check: a new API task takes traffic
// only once it answers 200. It must wait for boot (`bootServices`, the
// session-path warm included), not only for the schema, so the first sessions
// on a new task find it warm, and for one logged-in read to have gone through,
// so a task that booted but cannot serve one never takes traffic.
import { expect, mock, test } from 'bun:test';
import * as realPoolProbe from '../replica/pool-probe';

let poolUp = true;
mock.module('../replica/pool-probe', () => ({ ...realPoolProbe, poolAnswers: async () => poolUp }));

const { app } = await import('../index');
const { markSchemaReady, markServicesBooted, markServingPathProven } = await import('../bootstrap');
const url = (path: string) => `http://localhost${path}`;

test('readiness answers 503 until boot finished, then 200', async () => {
  markSchemaReady();
  const starting = await app.request(url('/health/ready'));
  expect(starting.status).toBe(503);
  expect(await starting.json()).toEqual({ status: 'starting', reason: 'boot not finished' });
  expect((await app.request(url('/v1/health/ready'))).status).toBe(503);

  markServicesBooted();
  // Booted, but no logged-in read has gone through yet (replica/serving-path-check.ts).
  const booted = await app.request(url('/health/ready'));
  expect(booted.status).toBe(503);
  expect(await booted.json()).toEqual({ status: 'starting', reason: 'no logged-in read has gone through yet' });
  expect((await app.request(url('/v1/health/ready'))).status).toBe(503);

  markServingPathProven();
  expect((await app.request(url('/health/ready'))).status).toBe(200);
  expect((await app.request(url('/v1/health/ready'))).status).toBe(200);
});

test('a ready task whose database pool stops answering reports 503 until it answers again', async () => {
  markSchemaReady();
  markServicesBooted();
  markServingPathProven();
  poolUp = false;
  const down = await app.request(url('/health/ready'));
  expect(down.status).toBe(503);
  expect(await down.json()).toEqual({ status: 'unavailable', reason: 'the database pool did not answer' });
  poolUp = true;
  expect((await app.request(url('/health/ready'))).status).toBe(200);
});
