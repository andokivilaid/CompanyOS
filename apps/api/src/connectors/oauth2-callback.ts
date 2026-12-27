import { type OpenAPIHono, z } from '@hono/zod-openapi';
import { config } from '../config';
import { nativeOAuth2ClientUrls } from './oauth2-callback-url';
import { clientMetadataDocument } from './oauth2-client-metadata';
import { readBrowserBindingCookie } from './oauth2-browser-binding';
import { handleNativeOAuth2Callback } from './oauth2-store';

import { makeOpenApiApp } from '../openapi';

export const nativeOAuth2CallbackApp = makeOpenApiApp();

export function registerNativeOAuth2CallbackRoutes(app: OpenAPIHono): void {
  app.openAPIRegistry.registerPath({
    method: 'get',
    path: '/client-metadata.json',
    operationId: 'connectors.oauth2.client_metadata.get',
    'x-kortix-action': 'none',
    'x-kortix-exposure': 'internal',
    tags: ['connectors'],
    summary: 'Read the public OAuth client metadata document',
    security: [],
    responses: {
      200: {
        description: 'Public client metadata, without credentials',
        content: {
          'application/json': {
            schema: z.object({
              client_id: z.string(),
              client_name: z.string(),
              client_uri: z.string(),
              redirect_uris: z.array(z.string()),
              grant_types: z.array(z.string()),
              response_types: z.array(z.string()),
              token_endpoint_auth_method: z.string(),
            }),
          },
        },
      },
    },
  });
}

nativeOAuth2CallbackApp.get('/callback', async (c) => {
  // Completes only in the browser that launched the sign-in (oauth2-browser-binding.ts).
  const result = await handleNativeOAuth2Callback(c.req.url, (state) => readBrowserBindingCookie(c, state));
  if ('location' in result) return c.redirect(result.location, 302);
  return c.text(result.body, result.status);
});

/** Kortix's OAuth Client ID Metadata Document (CIMD): public, no secrets. */
nativeOAuth2CallbackApp.get('/client-metadata.json', (c) => {
  const urls = nativeOAuth2ClientUrls(
    c.req.url,
    config.KORTIX_OAUTH_CALLBACK_ORIGIN || config.KORTIX_URL,
  );
  c.header('cache-control', 'public, max-age=300');
  return c.json(clientMetadataDocument(urls.clientMetadataUrl, urls.callbackUrl));
});
