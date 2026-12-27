/** Fresh workspace scripts act as My Kortix; task images keep their sandbox agent. */
export function scriptAgent(fresh: boolean, sandboxAgent: string): string {
  return fresh ? 'mykortix' : sandboxAgent;
}
