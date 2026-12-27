/**
 * Sandbox provider names, order and labels. Platinum is the only provider.
 * Daytona keeps its label: billing rows, session costs and old builds still
 * name it.
 */

const PROVIDER_LABEL: Record<string, string> = {
  platinum: 'Platinum',
  daytona: 'Daytona',
  e2b: 'E2B',
};

/** Sort key: Platinum first. */
export function sandboxProviderRank(provider: string): number {
  return provider === 'platinum' ? 0 : 1;
}

export function sortSandboxProviders<T extends string>(providers: readonly T[]): T[] {
  return [...providers].sort((a, b) => sandboxProviderRank(a) - sandboxProviderRank(b));
}

export function formatSandboxProvider(provider: string): string {
  return PROVIDER_LABEL[provider] ?? provider;
}

/** `Platinum`, `Platinum and Daytona` (a history row). */
export function formatSandboxProviders(providers: readonly string[]): string {
  const names = sortSandboxProviders(providers).map(formatSandboxProvider);
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}
