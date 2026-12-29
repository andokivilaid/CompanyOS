/** Serialize config read starts through a token bucket with the given burst and refill rate. */
export function configReadPacer(
  perSecond: number,
  burst: number,
  now = () => performance.now(),
  sleep = (ms: number) => Bun.sleep(ms),
): () => Promise<void> {
  let tokens = burst;
  let at = now();
  let chain: Promise<void> = Promise.resolve();
  const take = async () => {
    for (;;) {
      const time = now();
      tokens = Math.min(burst, tokens + ((time - at) / 1000) * perSecond);
      at = time;
      if (tokens >= 1) {
        tokens -= 1;
        return;
      }
      await sleep(Math.ceil(((1 - tokens) / perSecond) * 1000));
    }
  };
  return () => (chain = chain.then(take, take));
}
