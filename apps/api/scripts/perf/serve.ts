// Only the real Bun HTTP entry, never schema boot, jobs or outbound integrations.
import server from '../../src/index';
import { isUnauditedInbound } from '../../src/shared/audit-scope';

const paths = new Set(['/v1/openapi.json', '/v1/docs', '/health/live', '/v1/health/live']);
if (process.env.DATABASE_URL !== 'postgresql://fixture@127.0.0.1:55432/fixture' ||
    process.env.KORTIX_MODEL_CATALOG_LIVE_ENABLED !== '0' || process.env.KORTIX_MODEL_PRICING_LIVE_ENABLED !== '0') {
  throw Error('Run with the isolated perf fixture');
}
Bun.serve({
  ...server, hostname: '127.0.0.1', port: 37419,
  fetch(req, socket) {
    const path = new URL(req.url).pathname;
    if (req.method !== 'GET' || !paths.has(path) || !isUnauditedInbound('GET', path)) return new Response(null, {status: 403});
    return server.fetch(req, socket);
  },
});
console.log('Loopback performance fixture ready');
