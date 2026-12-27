/** A signed, live synthetic browser session for HTTP integration fixtures. */
import { createHmac, randomUUID } from 'node:crypto';
import { config } from '../../config';
import { PgClient } from './pg-client';

export async function browserSession(userId: string, aal: 'aal1' | 'aal2' = 'aal2') {
  const admin = new PgClient({ connectionString: process.env.TEST_DATABASE_SUPERUSER_URL });
  const sessionId = randomUUID();
  const previousSecret = config.SUPABASE_JWT_SECRET;
  config.SUPABASE_JWT_SECRET ||= randomUUID();
  await admin.query(`insert into auth.users (id, email, raw_app_meta_data) values ($1, $2, '{"provider":"email"}'::jsonb) on conflict (id) do nothing`, [userId, `${userId}@example.test`]);
  await admin.query('insert into auth.sessions (id, user_id, aal) values ($1, $2, $3)', [sessionId, userId, aal]);
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const body = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({ sub: userId, session_id: sessionId, aal, exp: Math.floor(Date.now() / 1000) + 3600 })}`;
  const token = `${body}.${createHmac('sha256', config.SUPABASE_JWT_SECRET).update(body).digest('base64url')}`;
  return {
    token,
    async dispose() {
      await admin.query('delete from auth.sessions where id = $1', [sessionId]);
      await admin.query('delete from auth.users where id = $1', [userId]);
      await admin.end();
      config.SUPABASE_JWT_SECRET = previousSecret;
    },
  };
}
