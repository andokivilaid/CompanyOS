import { describe, expect, test } from 'bun:test';
import {
  isOwnResourceFile,
  isResourceFileStem,
  resourceFileEntry,
  resourceFilePath,
  resourceImportCollection,
  resourceImportEntry,
} from '../index';

describe('one file per resource (AD91): where each entry lives', () => {
  test('each collection names its own file beside the root, connectors in their own folder', () => {
    expect(resourceFilePath('kortix.yaml', 'agents', 'writer')).toBe('agents/writer.yaml');
    expect(resourceFilePath('kortix.yaml', 'connectors', 'synthetic-crm')).toBe('connectors/synthetic-crm/connector.yaml');
    expect(resourceFilePath('kortix.yaml', 'triggers', 'nightly')).toBe('triggers/nightly.yaml');
    expect(resourceFilePath('kortix.yaml', 'apps', 'board')).toBe('app-configs/board.yaml');
    expect(resourceFilePath('kortix.yaml', 'environments', 'build')).toBe('environments/build.yaml');
    expect(resourceFilePath('kortix.yaml', 'tools', 'lookup')).toBe('tools/lookup.yaml');
    expect(resourceFilePath('kortix.yaml', 'commands', 'deploy')).toBe('commands/deploy.yaml');
    expect(resourceFilePath('kortix.yaml', 'extensions', 'linter')).toBe('extensions/linter.yaml');
    expect(resourceFilePath('config/kortix.yaml', 'triggers', 'nightly')).toBe('config/triggers/nightly.yaml');
  });

  test('the root imports a folder per collection, and each connector file by name', () => {
    expect(resourceImportEntry('kortix.yaml', 'triggers', 'nightly')).toBe('triggers/');
    expect(resourceImportEntry('kortix.yaml', 'connectors', 'synthetic-crm')).toBe('connectors/synthetic-crm/connector.yaml');
    expect(resourceImportCollection('kortix.yaml', 'triggers')).toBe('triggers');
    expect(resourceImportCollection('kortix.yaml', 'app-configs')).toBe('apps');
    expect(resourceImportCollection('kortix.yaml', 'connectors/synthetic-crm/connector.yaml')).toBe('connectors');
    expect(resourceImportCollection('kortix.yaml', 'connectors/')).toBeNull();
    expect(resourceImportCollection('kortix.yaml', 'shared/base.yaml')).toBeNull();
    expect(resourceImportCollection('config/kortix.yaml', 'config/triggers')).toBe('triggers');
  });

  test('a file is its entry own only at that exact path (or its .yml spelling); a name that is no file stem has none', () => {
    expect(isOwnResourceFile('kortix.yaml', 'triggers', 'nightly', 'triggers/nightly.yaml')).toBe(true);
    expect(isOwnResourceFile('kortix.yaml', 'triggers', 'nightly', 'triggers/nightly.yml')).toBe(true);
    expect(isOwnResourceFile('kortix.yaml', 'triggers', 'nightly', 'triggers/other.yaml')).toBe(false);
    expect(isOwnResourceFile('kortix.yaml', 'connectors', 'crm', 'connectors/other/connector.yaml')).toBe(false);
    expect(resourceFileEntry('kortix.yaml', 'connectors', 'connectors/crm/connector.yaml')).toBe('crm');
    expect(resourceFileEntry('kortix.yaml', 'connectors', 'connectors/crm/spec.yaml')).toBeNull();
    expect(resourceFileEntry('kortix.yaml', 'triggers', 'triggers/deep/nightly.yaml')).toBeNull();
    expect(isResourceFileStem('Bad Name')).toBe(false);
    expect(isResourceFileStem('ok-name_1')).toBe(true);
  });
});
