/**
 * `environments`, `default_environment` and `agents.<name>.environment`: what
 * validates, what each mistake names, and that a running project never runs an
 * agent in a looser environment than the one it names. Synthetic manifests only.
 */
import { describe, expect, test } from 'bun:test';
import { resolveAgentEnvironment } from '../environments.ts';
import { usableManifest, validateManifest } from '../index.ts';

const check = (text: string) => {
  const result = validateManifest(text);
  return {
    ...result,
    errors: result.issues.filter((i) => i.severity === 'error').map((i) => `${i.path}: ${i.message}`),
    warnings: result.issues.filter((i) => i.severity === 'warning').map((i) => i.path),
  };
};
const agent = (extra = '') => `agents:\n  a:\n    prompt: x\n    tools: "*"\n${extra}`;

describe('environments: the shape', () => {
  test('every key validates and is read as written', () => {
    const text = [
      'default_environment: research',
      'environments:',
      '  research:',
      '    name: Research',
      '    image: python:3.12-slim',
      '    cpu: 2',
      '    memory: 4',
      '    disk: 20',
      '    network:',
      '      allow: [pypi.org, "*.githubusercontent.com", 203.0.113.0/24]',
      '    repos:',
      '      - { path: /workspace/app, sparse: [src] }',
      '    setup:',
      '      - pnpm install',
      '      - { run: make seed, cwd: app }',
      '  scraper:',
      '    network: { deny: [10.0.0.0/8] }',
      '  plain:',
      agent('    environment: scraper\n'),
    ].join('\n');
    const result = check(text);
    expect(result.errors).toEqual([]);
    expect(result.warnings).toEqual([]);
    expect(resolveAgentEnvironment(result.parsed!, 'a')).toEqual({ name: 'scraper', environment: { network: { deny: ['10.0.0.0/8'] } } });
  });

  test('an agent that names none runs in default_environment, else the Kortix image', () => {
    const parsed = check(`environments:\n  r: { cpu: 2 }\ndefault_environment: r\n${agent()}`).parsed!;
    expect(resolveAgentEnvironment(parsed, 'a')?.name).toBe('r');
    expect(resolveAgentEnvironment(check(agent()).parsed!, 'a')).toBeNull();
    expect(resolveAgentEnvironment(check(agent('    environment: default\n')).parsed!, 'a')).toBeNull();
  });

  test('a Dockerfile can be inline', () => {
    const ok = check('environments:\n  ml:\n    dockerfile_inline: |\n      # base\n      ARG V=24.04\n      FROM ubuntu:${V}\n      RUN apt-get update\n');
    expect(ok.errors).toEqual([]);
    expect(check('environments:\n  ml:\n    dockerfile_inline: |\n      RUN apt-get update\n').errors).toEqual([
      'environments.ml.dockerfile_inline: must start with a `FROM` line (comments and `ARG` may come before it).',
    ]);
  });

  test('one image source at most', () => {
    expect(check('environments:\n  x:\n    image: python:3.12-slim\n    dockerfile: Dockerfile\n').errors).toEqual([
      'environments.x: set at most one of `image`, `dockerfile` or `dockerfile_inline` (this sets image, dockerfile).',
    ]);
  });

  test('each wrong value names its path', () => {
    const result = check([
      'environments:',
      '  default: { cpu: 2 }',
      '  Bad_Name: {}',
      '  x:',
      '    image: ubuntu',
      '    cpu: 0',
      '    dockerfile: ../Dockerfile',
      '    container_runtime: yes',
      '    netwrk: {}',
      '    repos: [{ path: /etc }, { path: /workspace }, { path: /workspace/ }]',
      '    setup: ["", { run: make, cwd: ../up }, { exec: x }]',
    ].join('\n'));
    expect(result.errors.map((e) => e.split(':')[0])).toEqual([
      'environments.default',
      'environments.Bad_Name',
      'environments.x.netwrk',
      'environments.x',
      'environments.x.image',
      'environments.x.dockerfile',
      'environments.x.cpu',
      'environments.x.container_runtime',
      'environments.x.repos[0].path',
      'environments.x.repos[2].path',
      'environments.x.setup[0]',
      'environments.x.setup[1].cwd',
      'environments.x.setup[2].exec',
      'environments.x.setup[2].run',
    ]);
    expect(result.errors.find((e) => e.startsWith('environments.x.netwrk'))).toContain('Did you mean "network"?');
  });

  test('an agent may name a dashboard template (a warning); default_environment must name a declared one', () => {
    const agentRef = check(`environments:\n  research: {}\n${agent('    environment: reserch\n')}`);
    expect(agentRef.errors).toEqual([]);
    expect(agentRef.issues.find((i) => i.path === 'agents.a.environment')?.message).toBe(
      '`reserch` is not declared under `environments`. Did you mean "research"? Declared: research. It works only as the name of a sandbox template made in the dashboard, with open internet.',
    );
    expect(check('default_environment: nope\n').errors).toEqual(['default_environment: `nope` is not declared under `environments`.']);
  });

  test('the old keys are rewritten, not errors', () => {
    const result = check(`sandbox:\n  templates:\n    - slug: py\n      image: python:3.12-slim\n${agent('    sandbox: py\n')}`);
    expect(result.errors).toEqual([]);
    expect(result.issues.filter((i) => i.fix === 'environments').map((i) => i.path)).toEqual(['sandbox', 'agents.a.sandbox']);
  });
});

describe('environments.<name>.network', () => {
  const network = (value: string) => check(`environments:\n  n:\n    network: ${value}\n`);

  test('allow, deny and residential_proxy validate', () => {
    expect(network('{ allow: [] }').errors).toEqual([]);
    expect(network('{ allow: [api.example.com, "*.example.com", 198.51.100.7] }').errors).toEqual([]);
    expect(network('{ deny: [10.0.0.0/8, 192.168.0.0/16] }').errors).toEqual([]);
    expect(network('{ residential_proxy: { country: de } }').warnings).toEqual(['environments.n.network.residential_proxy']);
  });

  test('mistakes are refused with the fix', () => {
    expect(network('{ allow: ["https://api.example.com"] }').errors).toEqual([
      'environments.n.network.allow[0]: write the host only, without a scheme (`api.example.com`, not `https://api.example.com`).',
    ]);
    expect(network('{ allow: [a.example.com], deny: [10.0.0.0/8] }').errors[0]).toContain('not both');
    expect(network('{ deny: [evil.example.com] }').errors[0]).toContain('IPv4 addresses and CIDR ranges only');
    expect(network('{ allow: ["2001:db8::1"] }').errors[0]).toContain('IPv6 is not supported');
    expect(network('{ allow: [api.example.com:22] }').errors[0]).toContain('without a port');
    expect(network('[pypi.org]').errors[0]).toContain('must be a map');
  });
});

describe('a running project never loosens an environment', () => {
  const text = [
    'default_environment: locked',
    'environments:',
    '  locked:',
    '    network: { allow: ["https://typo.example.com"] }',
    '  fine: {}',
    'agents:',
    '  on_default: { prompt: x, tools: "*" }',
    '  named: { prompt: x, tools: "*", environment: locked }',
    '  other: { prompt: x, tools: "*", environment: fine }',
    '',
  ].join('\n');

  test('the broken environment is dropped and every agent that runs in it is off', () => {
    const { parsed, issues } = validateManifest(text);
    const usable = usableManifest(parsed, issues) as { environments: Record<string, unknown>; agents: Record<string, { enabled?: boolean }> };
    expect(Object.keys(usable.environments)).toEqual(['fine']);
    expect(usable.agents.on_default?.enabled).toBe(false);
    expect(usable.agents.named?.enabled).toBe(false);
    expect(usable.agents.other?.enabled).toBeUndefined();
  });
});

describe('imports', () => {
  test('an imported file may declare environments', () => {
    const result = validateManifest({ environments: { r: { cpu: 2 } }, agents: { a: { prompt: 'x', tools: '*', environment: 'r' } } });
    expect(result.valid).toBe(true);
  });
});
