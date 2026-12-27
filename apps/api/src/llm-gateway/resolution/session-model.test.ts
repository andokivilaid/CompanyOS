import { describe, expect, test } from 'bun:test';
import { resolveSessionManagedModel } from './session-model';
// The caller (session-model-repoint.ts) asks only for a RETIRED stored id.
// The retired model's named replacement while served (Kimi K3.1 Pro → Amazon
// Ergo), then the project default, then the platform default (the configured
// model when Platinum serves it, else the automatic choice).
describe('resolveSessionManagedModel', () => {
  test('a retired id moves to the project default', () => {
    expect(resolveSessionManagedModel('kimi-k3', 'glm-5.3-flash', 'deepseek-v4.1-flash')).toEqual({
      kind: 'repoint', to: 'glm-5.3-flash', reason: 'project_default',
    });
  });

  // The reason must NOT say `project_default` when the project never set one:
  // an audit row that claims it did sends the reader to the wrong setting.
  test('with no project default it moves to the platform default, named as such', () => {
    expect(resolveSessionManagedModel('glm-5.2', null, 'deepseek-v4.1-flash')).toEqual({
      kind: 'repoint', to: 'deepseek-v4.1-flash', reason: 'platform_default',
    });
  });

  test('with no default at all it is kept: the turn error names the real cause', () => {
    // The floor is supplied by the CALLER; the pure decision never invents one.
    expect(resolveSessionManagedModel('glm-5.2', null)).toEqual({ kind: 'kept' });
  });

  test('a retired id with a served replacement moves there before any default: the person picked that model', () => {
    expect(resolveSessionManagedModel('kimi-k3.1-pro', 'glm-5.3-flash', 'deepseek-v4.1-flash', 'ergo-1.0')).toEqual({
      kind: 'repoint', to: 'ergo-1.0', reason: 'replacement',
    });
    expect(resolveSessionManagedModel('kimi-k3.1-pro', 'glm-5.3-flash', 'deepseek-v4.1-flash', null)).toEqual({
      kind: 'repoint', to: 'glm-5.3-flash', reason: 'project_default',
    });
  });

  test('never re-points a retired id onto itself', () => {
    expect(resolveSessionManagedModel('grok-4.6', 'grok-4.6')).toEqual({ kind: 'kept' });
    expect(resolveSessionManagedModel('grok-4.6', null, 'grok-4.6')).toEqual({ kind: 'kept' });
  });
});
