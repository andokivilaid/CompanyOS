import { describe, expect, mock, test } from 'bun:test';

// The single-agent compile, as compile-agent-config.ts throws it for an agent the manifest no longer runs.
const actual = await import('./compile-agent-config');
let selected: (agent: string) => Promise<string | null> = async () => null;
mock.module('./compile-agent-config', () => ({
  ...actual,
  resolveSelectedAgentConfigForSession: (_project: unknown, agent: string) => selected(agent),
}));
const { sessionGovernance } = await import('./session-governance');
const { CompileAgentConfigError, EMPTY_GOVERNANCE } = actual;

const project = { projectId: 'p', repoUrl: 'https://git.example.test/r.git', defaultBranch: 'main', manifestPath: 'kortix.yaml', gitAuthToken: null };
const session = (agentName: string) => ({ sessionId: null, agentName, repositoryAccess: false });

describe('sessionGovernance', () => {
  test('an agent the manifest no longer runs boots with no agent instead of failing', async () => {
    for (const message of ['Agent "ghost" is not declared.', 'Agent "ghost" is disabled.', 'Agent "ghost" is off. bad prompt']) {
      selected = async (agent) => {
        throw new CompileAgentConfigError(message, agent);
      };
      expect(await sessionGovernance(project, session('ghost'), 'main')).toBe(EMPTY_GOVERNANCE);
    }
  });

  test("a runtime built-in's compile failure still fails: its config release compiles it and fails the same way", async () => {
    selected = async (agent) => {
      throw new CompileAgentConfigError(`Agent "${agent}" is not declared.`, agent);
    };
    await expect(sessionGovernance(project, session('compaction'), 'main')).rejects.toThrow('Agent "compaction" is not declared.');
  });

  test('any other compile failure still fails', async () => {
    selected = async () => {
      throw new CompileAgentConfigError('kortix.yaml is not valid', undefined);
    };
    await expect(sessionGovernance(project, session('ghost'), 'main')).rejects.toThrow('kortix.yaml is not valid');
    selected = async () => {
      throw new Error('git read failed');
    };
    await expect(sessionGovernance(project, session('ghost'), 'main')).rejects.toThrow('git read failed');
  });
});
