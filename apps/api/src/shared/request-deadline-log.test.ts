import { expect, mock, test } from 'bun:test';
import { OpenAPIHono } from '@hono/zod-openapi';
import { HTTPException } from 'hono/http-exception';
import { RequestDeadlineHTTPException } from '../middleware/request-deadline';

const lines: { level: string; message: string }[] = [];
const record = (level: string) => (message: string) => { lines.push({ level, message }); };
mock.module('../lib/logger', () => ({
  logger: { debug: record('debug'), info: record('info'), warn: record('warn'), error: record('error'), localError: record('error'), localWarn: record('warn'), flush: async () => {} },
  isLoggingTransportError: () => false,
}));
const { installHttpErrors } = await import('../http-errors');

test('a typed launch deadline preserves its retry response and warning, not an error line', async () => {
  lines.length = 0;
  const app = new OpenAPIHono();
  installHttpErrors(app);
  app.post('/v1/workspaces/synthetic/session-browser/launch', () => { throw new RequestDeadlineHTTPException(); });
  const response = await app.request('/v1/workspaces/synthetic/session-browser/launch', { method: 'POST' });
  expect(response.status).toBe(503);
  expect(response.headers.get('retry-after')).toBe('10');
  expect((await response.json()).code).toBe('request_deadline');
  expect(lines.filter((line) => line.level === 'error')).toEqual([]);
  expect(lines.some((line) => line.level === 'warn' && line.message.includes('server processing deadline'))).toBe(true);
});

test('an untyped 503 with the same message remains an error', async () => {
  lines.length = 0;
  const app = new OpenAPIHono();
  installHttpErrors(app);
  app.post('/unavailable', () => { throw new HTTPException(503, { message: 'Request exceeded the 25s server processing deadline' }); });
  const response = await app.request('/unavailable', { method: 'POST' });
  expect(response.status).toBe(503);
  expect(lines.some((line) => line.level === 'error')).toBe(true);
});
