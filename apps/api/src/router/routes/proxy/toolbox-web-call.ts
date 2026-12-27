/**
 * Kortix Toolbox's web tools (search, scrape, map, images) run through this
 * router's Kortix-key path, billed to the workspace's account. Installed into
 * Toolbox (connectors/kortix-agent/toolbox.ts) when the proxy routes register:
 * a service never imports the http layer.
 */
import { HTTPException } from 'hono/http-exception';
import { getProxyServices } from '../../config/proxy-services';
import { accountKeyOfWorkspace } from '../../../workspaces/rows';
import { installToolboxWebCall, type WebCall } from '../../../connectors/kortix-agent/toolbox';
import { ToolInputError } from '../../../connectors/kortix-agent/tool';
import { callKortixProxy } from './handlers';

const toolboxWebCall: WebCall = async ({ projectId, service, path, body }) => {
  // Read fresh: a workspace moved to another account bills the new one at once.
  const accountId = await accountKeyOfWorkspace(projectId);
  if (!accountId) throw new ToolInputError('this workspace has no billing account');
  let response: Response;
  try {
    response = await callKortixProxy({
      service: getProxyServices()[service]!,
      accountId,
      method: 'POST',
      subPath: path,
      headers: new Headers({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(body),
    });
  } catch (error) {
    // No credits (402), a busy billing store (503), a refused URL (400): the agent can act on each.
    if (error instanceof HTTPException) throw new ToolInputError(`${error.status === 402 ? 'not enough credits' : 'refused'}: ${error.message}`);
    throw error;
  }
  const text = await response.text();
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    // not JSON: the status and text below
  }
  if (!response.ok) {
    const message = (json as { message?: string; error?: string } | null)?.message ?? (json as { error?: string } | null)?.error ?? text.slice(0, 300);
    throw new ToolInputError(`${service} answered ${response.status}: ${message}`);
  }
  return json;
};

export function installToolboxWebCallFromRouter(): void {
  installToolboxWebCall(toolboxWebCall);
}
