/**
 * MCP servers whose authorization server publishes an RFC 7591
 * `registration_endpoint` but registers only clients the vendor approved.
 * Their metadata looks like one-click sign-in; every registration from
 * Kortix is refused. Kortix lists none of them as an MCP way to connect.
 *
 *   Figma   `POST /v1/oauth/mcp/register` answers 403 `provider_error`.
 *           Figma's remote-server docs: only clients in the Figma MCP
 *           catalog can connect. New clients join a waitlist. Figma stays
 *           connectable through its API connector.
 *
 * Remove an entry once the vendor approves Kortix and a live sign-in works.
 */
interface ClosedRegistrationServer {
  vendor: string;
  mcpUrl: string;
  registrationEndpoint: string;
}

const CLOSED_REGISTRATION: readonly ClosedRegistrationServer[] = [
  {
    vendor: 'Figma',
    mcpUrl: 'https://mcp.figma.com/mcp',
    registrationEndpoint: 'https://api.figma.com/v1/oauth/mcp/register',
  },
];

/** `https://Mcp.Figma.com/mcp/` and `https://mcp.figma.com/mcp` are one URL. */
function urlKey(url: string): string | null {
  try {
    const parsed = new URL(url.trim());
    return `${parsed.protocol}//${parsed.host.toLowerCase()}${parsed.pathname.replace(/\/+$/, '')}`;
  } catch {
    return null;
  }
}

function find(url: string | null | undefined, field: 'mcpUrl' | 'registrationEndpoint') {
  const key = url ? urlKey(url) : null;
  return key ? (CLOSED_REGISTRATION.find((server) => urlKey(server[field]) === key) ?? null) : null;
}

/** The vendor whose MCP server at `url` refuses Kortix's registration, or null. */
export function closedRegistrationVendorForMcpUrl(url: string | null | undefined): string | null {
  return find(url, 'mcpUrl')?.vendor ?? null;
}

/** The vendor whose registration endpoint refuses Kortix, or null. */
export function closedRegistrationVendor(registrationEndpoint: string | null | undefined): string | null {
  return find(registrationEndpoint, 'registrationEndpoint')?.vendor ?? null;
}

/** What the person reads when a vendor registers only approved clients. */
export function closedRegistrationMessage(vendor: string): string {
  return `${vendor} lets only MCP clients it approved sign in to its MCP server, and Kortix is not approved yet. Connect ${vendor} through its API connector instead.`;
}
