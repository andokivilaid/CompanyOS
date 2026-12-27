import { sql, type SQLWrapper } from 'drizzle-orm';

/** JSON-native projections only. Give each field an explicit SQL alias matching its result key. */
export function jsonRows<T>(query: SQLWrapper & PromiseLike<T[]>) {
  return sql<T[]>`coalesce((select json_agg(item) from (${query.getSQL()}) item), '[]'::json)`;
}
