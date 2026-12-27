/**
 * The origins the Kortix web app is served from: what CORS trusts
 * (middleware/cors.ts) and what may frame an App on its Kortix host
 * (apps/public-proxy-status.ts). Exact origins only: Apps and sandbox
 * previews are served under the same domains, so no wildcard belongs here.
 */
const CLOUD_ORIGINS = [
  'https://www.kortix.com',
  'https://kortix.com',
  'https://dev.kortix.com',
  'https://staging.kortix.com',
  'https://kortix.cloud',
  'https://www.kortix.cloud',
];

const LOCAL_ORIGINS = [
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  'http://localhost:3010',
  'http://127.0.0.1:3010',
];

/** The web app origins the API trusts: the cloud and local hosts, and `extraOrigins`. */
export function trustedWebOrigins(extraOrigins: readonly string[]): Set<string> {
  return new Set([...CLOUD_ORIGINS, ...LOCAL_ORIGINS, ...extraOrigins.map((origin) => origin.trim()).filter(Boolean)]);
}
