// Barrel for the billed upstream tool proxy (tavily/serper/firecrawl).
//
// Legacy path. The built-in web tools call Kortix Toolbox through the connector
// gateway (connectors/kortix-agent/toolbox.ts), where the workspace's rules,
// approvals and call log apply; Toolbox bills through the same Kortix-key path
// (`callKortixProxy` in ./proxy/handlers). These routes stay only for sandbox
// boxes on an image from before that change and for project copies a
// `kortix tools eject` made. Remove them when no box runs such an image.
//
// - ./proxy/app      — the `proxy` Hono router instance + shared `services`/types (leaf)
// - ./proxy/helpers  — auth, body/header, reservation & settlement helpers, key injection
// - ./proxy/handlers — the three-mode request handlers + tool billing
// - ./proxy/routes   — registerProxyRoutes() registers every `.all()` route on `proxy`
//
// `proxy` is created in ./proxy/app (a leaf with no route side effects).
// router/index.ts calls registerProxyRoutes() right before it mounts `proxy`.
export { proxy } from './proxy/app';
export { registerProxyRoutes } from './proxy/routes';
