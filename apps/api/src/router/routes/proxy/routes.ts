import { proxy, services } from './app';
import { installToolboxWebCallFromRouter } from './toolbox-web-call';
import { handleProxy } from './handlers';

export function registerProxyRoutes(): void {
  // Toolbox's web tools use the same Kortix-key path in-process.
  installToolboxWebCallFromRouter();
  for (const [prefix, serviceConfig] of Object.entries(services)) {
    proxy.all(`/${prefix}/*`, (c) => handleProxy(c, serviceConfig, prefix));
    proxy.all(`/${prefix}`, (c) => handleProxy(c, serviceConfig, prefix));
  }
}
