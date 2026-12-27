import { appendFileSync } from 'node:fs';
import { createDb, type Database } from '@kortix/db';
import { config } from '../config';
import { contextualDatabase } from './db-context';
import { beginStage } from '../lib/server-timing';
import { trackDbOperation } from './db-holders';

const globalForDb = globalThis as typeof globalThis & {
  __kortixApiDb?: Database;
  __kortixApiDbUrl?: string;
};

/**
 * Database availability flag.
 * Check this before importing any DB-dependent modules.
 */
export const hasDatabase: boolean = !!config.DATABASE_URL;

/** postgres.js `debug` hook for `KORTIX_SQL_TRACE`: one whitespace-normalized statement per line. */
function sqlTraceTo(file: string) {
  return (_connection: number, query: string) => appendFileSync(file, `${query.replace(/\s+/g, ' ').trim()}\n`);
}

/**
 * Database connection.
 *
 * In local mode without DATABASE_URL, this throws on first use.
 * All DB-dependent routes are only loaded when DATABASE_URL is set
 * (see index.ts conditional imports), so this is safe.
 *
 * Typed as non-null Database to avoid null-check noise in every consumer.
 * The runtime guard catches misconfiguration if it ever happens.
 */
function getDb(): Database {
  if (!config.DATABASE_URL) {
    return new Proxy({} as Database, {
      get(_, prop) {
        throw new Error(
          `DATABASE_URL is not configured. Cannot access db.${String(prop)}. ` +
          `This route requires a database connection.`,
        );
      },
    }) as Database;
  }

  if (globalForDb.__kortixApiDb && globalForDb.__kortixApiDbUrl === config.DATABASE_URL) {
    return globalForDb.__kortixApiDb;
  }

  // Every statement on the request pool feeds `Server-Timing: db;dur=…;desc="n=…"`
  // (lib/server-timing.ts; a no-op outside a request) and the pool-holder log
  // (shared/db-holders.ts; requests and background work alike).
  const trace = config.KORTIX_SQL_TRACE;
  globalForDb.__kortixApiDb = createDb(config.DATABASE_URL, trace ? { debug: sqlTraceTo(trace) } : undefined, {
    onQuery: (kind) => {
      const endStage = beginStage('db');
      const release = trackDbOperation(kind);
      return () => {
        endStage();
        release();
      };
    },
  });
  globalForDb.__kortixApiDbUrl = config.DATABASE_URL;
  return globalForDb.__kortixApiDb;
}

export const { db, transaction: withDbTransaction, afterCommit: afterDbCommit } = contextualDatabase(getDb());
