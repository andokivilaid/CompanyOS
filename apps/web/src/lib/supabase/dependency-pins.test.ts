import { describe, expect, test } from 'bun:test';

import webPackage from '../../../package.json';
import ssrPackage from '@supabase/ssr/package.json';
import supabasePackage from '@supabase/supabase-js/package.json';

const EXACT_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

const pinned = [
  ['@supabase/ssr', ssrPackage.version],
  ['@supabase/supabase-js', supabasePackage.version],
] as const;

describe('web Supabase auth dependencies are pinned', () => {
  for (const [name, installed] of pinned) {
    test(`${name} has an exact version specifier, never a floating range`, () => {
      const specifier = webPackage.dependencies[name];
      expect(specifier).toMatch(EXACT_VERSION);
      expect(specifier).toBe(installed);
    });
  }
});
