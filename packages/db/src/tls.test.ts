import { describe, expect, test } from 'bun:test';
import { X509Certificate } from 'node:crypto';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { SUPABASE_ROOT_CAS } from './supabase-ca';
import { requiresTls, supabaseTls, verifiedSupabaseUrl } from './tls';

describe('requiresTls', () => {
  test('Supabase direct and pooler hosts require TLS', () => {
    expect(requiresTls('postgresql://postgres:pw@db.abcdefghijklmnop.supabase.co:5432/postgres')).toBe(true);
    expect(requiresTls('postgresql://u:pw@aws-0-eu-west-2.pooler.supabase.com:6543/postgres')).toBe(true);
  });

  test('an explicit sslmode in the URL wins', () => {
    expect(requiresTls('postgresql://postgres:pw@db.abcdefghijklmnop.supabase.co:5432/postgres?sslmode=disable')).toBe(false);
  });

  test('local and self-hosted databases are unchanged', () => {
    expect(requiresTls('postgresql://postgres:postgres@127.0.0.1:54322/postgres')).toBe(false);
    expect(requiresTls('postgresql://postgres:postgres@postgres:5432/kortix')).toBe(false);
    expect(requiresTls('not a url')).toBe(false);
  });
});

describe('Supabase server certificate check (CASA 4.1.2)', () => {
  test('every pinned root parses and is a Supabase root CA', () => {
    expect(SUPABASE_ROOT_CAS.length).toBe(2);
    for (const pem of SUPABASE_ROOT_CAS) {
      const cert = new X509Certificate(pem);
      expect(cert.subject).toContain('CN=Supabase Root 2021 CA');
      expect(cert.ca).toBe(true);
    }
  });

  test('postgres.js gets the pinned roots and refuses an unverified server', () => {
    expect(supabaseTls()).toEqual({ ca: [...SUPABASE_ROOT_CAS], rejectUnauthorized: true });
  });

  test('pg (the migration runner) reads the same check from the URL', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tls-test-'));
    const caFile = join(dir, 'root.pem');
    writeFileSync(caFile, SUPABASE_ROOT_CAS.join(''));
    const url = verifiedSupabaseUrl('postgresql://u:pw@aws-0-eu-central-1.pooler.supabase.com:5432/postgres', caFile);
    // The same parse the runner's pg.Client does: verify-full plus the CA file.
    const client = new pg.Client({ connectionString: url }) as unknown as { connectionParameters: { ssl: { ca?: string; rejectUnauthorized?: boolean } } };
    expect(client.connectionParameters.ssl.ca).toBe(SUPABASE_ROOT_CAS.join(''));
    expect(client.connectionParameters.ssl.rejectUnauthorized).not.toBe(false);
    expect(verifiedSupabaseUrl('postgresql://h/db?application_name=x', caFile)).toContain('?application_name=x&sslmode=verify-full&sslrootcert=');
  });
});
