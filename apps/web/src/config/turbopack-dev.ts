/**
 * Turbopack settings of `next dev` alone; `next build` gets none of them.
 *
 * Server rendering compiled every `import()` target together with the page that names it. With
 * `turbopackLazyDynamicImportsSSR` a target compiles when the server first reaches it. The `dev` script also
 * caps the compiler at 4 threads, because the peak grows with the thread count.
 *
 * Do not set `turbopackPluginRuntimeStrategy: 'workerThreads'` on Next 16.5.3. All its worker pools share one queue of
 * starting workers, so two pools that start a worker at the same time can swap them: the PostCSS worker then gets an
 * icon module, the icon loader gets a stylesheet, and the page answers 500. Next 16.6 canary numbers each worker
 * before it starts. The default, one process per worker, has no such queue.
 *
 * Do not add the client flag `turbopackLazyDynamicImports` before Next fixes it: on 16.5.3 two routes that share a
 * lazy target write the same chunk and Turbopack panics ("gave up applying effects after 4 retries", 9 log lines in
 * 6 restarts; none without the flag). It did not lower the peak further.
 *
 * `KORTIX_TURBOPACK_LAZY=off` restores the upstream defaults.
 */
export function turbopackDevSettings(isDevServer: boolean, raw = process.env.KORTIX_TURBOPACK_LAZY) {
  if (!isDevServer || raw === 'off' || raw === 'false') return {};
  if (raw && raw !== 'on' && raw !== 'true') {
    console.warn(`[next.config.ts] Ignoring KORTIX_TURBOPACK_LAZY=${JSON.stringify(raw)}: expected 'on' or 'off'. Using 'on'.`);
  }
  return { turbopackLazyDynamicImportsSSR: true } as const;
}
