'use client';

/**
 * Agentation: the click-to-annotate toolbar for local UI testing with an agent.
 *
 * Local only, twice over: the root layout imports this only when
 * `NODE_ENV === 'development'`, so a production build ships none of it, and it
 * renders only on a loopback host, so a dev server reached through a
 * tunnel or a LAN address shows nothing. Annotations go to the
 * `agentation-mcp` server on port 4747 (`npx agentation-mcp server`).
 */

import dynamic from 'next/dynamic';
import { useSyncExternalStore } from 'react';

const Agentation = dynamic(() => import('agentation').then((mod) => mod.Agentation), {
  ssr: false,
});

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

const subscribe = () => () => {};
const isLoopbackHost = () => LOCAL_HOSTS.has(window.location.hostname);
const onServer = () => false;

export function AgentationDev() {
  const local = useSyncExternalStore(subscribe, isLoopbackHost, onServer);
  if (!local) return null;
  return <Agentation endpoint="http://localhost:4747" />;
}
