import { HostBoundaryError, submitDemoRequest } from '@kortix/sdk';
import { NextRequest, NextResponse } from 'next/server';

import { isValidEmailAddress } from '@/lib/personal-email';
import { clientIp, consumeRateLimit } from '@/lib/seo/rate-limit';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

// ---------------------------------------------------------------------------
// POST /api/demo-request — public lead capture for the /contact qualifier and
// the careers form.
//
// The API stores the submission (POST /v1/system/demo-request: one row in
// kortix.contact_forms and its Sales outbox event, in one transaction) and then
// sends the internal notification email, best effort. Success needs the stored
// row: a submission the API refuses (400, for example a booking lead on a personal
// email domain) answers 400, anything else 503 so the visitor retries.

function backendUrl() {
  return (
    process.env.BACKEND_URL ||
    process.env.KORTIX_PUBLIC_BACKEND_URL ||
    process.env.NEXT_PUBLIC_BACKEND_URL ||
    'http://localhost:8008/v1'
  ).replace(/\/$/, '');
}

/** Store the submission through the API: 200 only when the API confirms the stored row. */
async function store(
  body: Record<string, unknown>,
  userAgent: string | null,
): Promise<200 | 400 | 503> {
  try {
    const result = (await submitDemoRequest(
      { ...body, email: String(body.email ?? '').trim(), user_agent: userAgent ?? undefined },
      { backendUrl: backendUrl(), signal: AbortSignal.timeout(10_000) },
    )) as { persisted?: unknown } | null;
    return result?.persisted === true ? 200 : 503;
  } catch (err) {
    if (err instanceof HostBoundaryError && err.status === 400) return 400;
    console.error('[api/demo-request] not stored:', (err as Error).message);
    return 503;
  }
}

const MAX_BODY_BYTES = 8 * 1024;
const MAX_FIELD_CHARS = 2000;
const SUBMISSIONS_PER_MINUTE = 5;
// The only keys the forms send. Anything else is dropped, never stored.
const STRING_FIELDS = [
  'name',
  'email',
  'company_name',
  'company_size',
  'goal',
  'source',
  'opening',
  'owned',
  'link',
] as const;

export async function POST(request: NextRequest) {
  const rate = consumeRateLimit(`demo-request:${clientIp(request)}`, SUBMISSIONS_PER_MINUTE);
  if (!rate.allowed) {
    return NextResponse.json(
      { error: 'Too many requests' },
      {
        status: 429,
        headers: { 'Retry-After': String(Math.max(1, Math.ceil((rate.resetsAt - Date.now()) / 1000))) },
      },
    );
  }

  const declared = Number(request.headers.get('content-length') ?? 0);
  if (declared > MAX_BODY_BYTES) {
    return NextResponse.json({ error: 'Body too large' }, { status: 413 });
  }
  let raw: Record<string, unknown>;
  try {
    const text = await request.text();
    if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) {
      return NextResponse.json({ error: 'Body too large' }, { status: 413 });
    }
    raw = JSON.parse(text);
  } catch {
    return NextResponse.json({ error: 'Invalid body' }, { status: 400 });
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return NextResponse.json({ error: 'Invalid body' }, { status: 400 });
  }
  const body: Record<string, unknown> = {};
  for (const key of STRING_FIELDS) {
    if (typeof raw[key] === 'string') body[key] = (raw[key] as string).slice(0, MAX_FIELD_CHARS);
  }
  if (typeof raw.qualified === 'boolean') body.qualified = raw.qualified;

  if (!isValidEmailAddress(String(body.email ?? '').trim())) {
    return NextResponse.json({ error: 'Invalid email' }, { status: 400 });
  }

  const status = await store(body, request.headers.get('user-agent')?.slice(0, 500) ?? null);
  if (status === 400) {
    return NextResponse.json({ error: 'Submission refused' }, { status });
  }
  if (status === 503) {
    return NextResponse.json({ error: 'Unable to save submission; please retry' },
      { status, headers: { 'Retry-After': '5' } });
  }
  return NextResponse.json({ ok: true, persisted: true });
}
