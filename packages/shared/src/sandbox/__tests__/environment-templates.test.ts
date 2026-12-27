import { expect, test } from 'bun:test';
import { extractSandboxDefault, extractSandboxTemplates } from '../dockerfile-layer';

const manifest = {
  default_environment: 'ml',
  environments: {
    ml: { name: 'ML', dockerfile_inline: 'FROM ubuntu:24.04\nRUN apt-get update\n', cpu: 4, network: { allow: ['pypi.org'], residential_proxy: { country: 'de' } } },
    py: { image: 'python:3.12-slim' },
    locked: { network: { allow: [] }, setup: ['make'] },
    empty: null,
  },
};

test('only an environment with an image or machine key is built, named as the environment', () => {
  expect(extractSandboxTemplates(manifest)).toEqual([
    { slug: 'ml', name: 'ML', dockerfile: undefined, dockerfileInline: 'FROM ubuntu:24.04\nRUN apt-get update\n', image: undefined, spec: { cpu: 4 }, residentialProxy: { country: 'de' } },
    { slug: 'py', name: undefined, dockerfile: undefined, dockerfileInline: undefined, image: 'python:3.12-slim', spec: {} },
  ]);
});

test('default_environment is a template slug only when that environment builds an image', () => {
  expect(extractSandboxDefault(manifest)).toBe('ml');
  expect(extractSandboxDefault({ ...manifest, default_environment: 'locked' })).toBeNull();
  expect(extractSandboxDefault({ ...manifest, default_environment: 'default' })).toBeNull();
});
