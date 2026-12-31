/**
 * The weight draft as numbers. Every draft key is saved, a blank or invalid
 * entry as 0; only the allowed providers share the traffic, in their order.
 */
export function providerWeights(draft: Record<string, string>, allowed: readonly string[]) {
  const weights: Record<string, number> = {};
  for (const provider in draft) weights[provider] = Number(draft[provider]) || 0;
  const total = allowed.reduce((sum, provider) => sum + (weights[provider] ?? 0), 0);
  const shares = allowed.map((provider) => ({
    provider,
    pct: total > 0 ? Math.round(((weights[provider] ?? 0) / total) * 100) : 0,
  }));
  return { weights, shares };
}
