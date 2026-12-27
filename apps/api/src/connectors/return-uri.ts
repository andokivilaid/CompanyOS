import { HTTPException } from 'hono/http-exception';
import { config } from '../config';

/**
 * Where a connector sign-in may send the browser when it ends: a page of the
 * web app, or the Kortix app's `kortix:` scheme (mobile and desktop). One rule
 * for every sign-in start, Kortix's own OAuth and Composio's hosted page alike,
 * so no start is an open redirect after consent.
 *
 * The configured web origin takes any path. The other Kortix web origins take
 * only this workspace's pages.
 */
export function connectorReturnUri(value: string | undefined, projectId: string): string | undefined {
  if (!value) return undefined;
  let uri: URL;
  try {
    uri = new URL(value);
  } catch {
    throw new HTTPException(400, { message: 'redirect URI is invalid' });
  }
  if (uri.protocol === 'kortix:') return uri.href;
  const configuredOrigin = new URL(config.FRONTEND_URL).origin;
  const allowedOrigins = new Set([
    configuredOrigin,
    'https://kortix.com',
    'https://www.kortix.com',
    'https://dev.kortix.com',
    'https://staging.kortix.com',
  ]);
  if (!allowedOrigins.has(uri.origin)) throw new HTTPException(400, { message: 'redirect URI origin is not allowed' });
  const workspacePage = [`/projects/${projectId}`, `/workspaces/${projectId}`].some(
    (prefix) => uri.pathname === prefix || uri.pathname.startsWith(`${prefix}/`),
  );
  if (!workspacePage && uri.origin !== configuredOrigin) {
    throw new HTTPException(400, { message: 'redirect URI path is not allowed' });
  }
  return uri.href;
}

/** The return pages a sign-in start's body names, each checked by `connectorReturnUri`. */
export function connectorReturnUris(
  body: { success_redirect_uri?: unknown; error_redirect_uri?: unknown } | null | undefined,
  projectId: string,
): { success?: string; error?: string } | undefined {
  const success = typeof body?.success_redirect_uri === 'string' ? body.success_redirect_uri : undefined;
  const error = typeof body?.error_redirect_uri === 'string' ? body.error_redirect_uri : undefined;
  if (!success && !error) return undefined;
  return { success: connectorReturnUri(success, projectId), error: connectorReturnUri(error, projectId) };
}
