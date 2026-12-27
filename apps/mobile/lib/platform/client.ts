/**
 * Platform API Client for Kortix Computer Mobile
 *
 * Provides sandbox URL helpers and shared sandbox types for runtime session
 * operations proxied through `{BACKEND_URL}/p/{sandboxId}/{containerPort}`.
 */

import {
  getSandboxUrlForExternalId,
  type SandboxProviderName,
} from '@kortix/sdk';

const KORTIX_MASTER_PORT = 8000;

export type { SandboxProviderName } from '@kortix/sdk';

export interface SandboxInfo {
  sandbox_id: string;
  external_id: string;
  name: string;
  provider: SandboxProviderName;
  base_url: string;
  status: string;
  version?: string | null;
  metadata?: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

/**
 * Build the runtime URL for a sandbox.
 * Pattern: {BACKEND_URL}/p/{externalId}/8000
 */
export function getSandboxUrl(sandboxExternalId: string): string {
  return getSandboxUrlForExternalId(sandboxExternalId, KORTIX_MASTER_PORT);
}

/**
 * Build a URL to any port on the sandbox.
 */
export function getSandboxPortUrl(sandboxExternalId: string, port: string): string {
  return getSandboxUrlForExternalId(sandboxExternalId, Number(port));
}
