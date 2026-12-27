/** Quiesce this user's mounted recorders before sign-out deletes their clips. */
const recorders = new Map<symbol, { userId: string; stop: () => Promise<void> }>();
const releasedUsers = new Set<string>();

export function registerDictation(userId: string, stop: () => Promise<void>): () => void {
  const id = Symbol();
  releasedUsers.delete(userId);
  recorders.set(id, { userId, stop });
  return () => { recorders.delete(id); };
}

export function dictationReleased(userId: string): boolean {
  return releasedUsers.has(userId);
}

export async function releaseDictation(userId: string): Promise<void> {
  releasedUsers.add(userId);
  await Promise.all([...recorders.values()].filter((r) => r.userId === userId).map((r) => r.stop()));
}
