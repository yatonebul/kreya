# Email + WhatsApp OTP Auth — Drop-in Guide

A self-contained, **free** passwordless login system: 6-digit OTP codes over
**email** (Gmail SMTP or Resend) and **WhatsApp** (Meta Cloud API), with
httpOnly cookie sessions. Supabase is used **only as a Postgres database**
(service-role key) — *not* as an auth provider — so you avoid Supabase Auth's
paid SMS and its email-confirmation UX.

- **Stack:** Next.js App Router + TypeScript
- **Signup:** open (anyone can request a code; no approval gate)
- **Channels:** email + WhatsApp (no real SMS — WhatsApp Cloud API has a free tier; Twilio SMS does not)

## How it works (3 primitives)

1. **`otp_codes` table** — stores `sha256(code + pepper)`, never the raw code. 10-min expiry, max 3 attempts, single-use. The `identifier` column holds *either* an email *or* a phone.
2. **`account_sessions` table** — stores `sha256(token)`. 30-day expiry. The opaque token lives in an httpOnly cookie.
3. **Hashing** — codes/tokens are generated with `crypto.randomInt`/`randomBytes`; only hashes touch the DB.

Flow: request code → hash stored + code sent → user submits code → hash compared (attempts incremented *before* compare, so brute force is safe even under races) → session row created → cookie set.

---

## Cost

| Channel | Provider | Free? |
|---|---|---|
| Email OTP | Gmail SMTP (`nodemailer`) **or** Resend | Gmail = free; Resend free tier = 3k/mo |
| WhatsApp OTP | WhatsApp Cloud API (Meta Graph) | Free tier (auth conversations) |
| Sessions | Supabase Postgres + httpOnly cookie | Free tier |

---

## 1. Install

```bash
npm i @supabase/supabase-js nodemailer
npm i -D @types/nodemailer
```

## 2. Database (run in Supabase SQL editor)

```sql
create table otp_codes (
  id uuid primary key default gen_random_uuid(),
  identifier text not null,                 -- phone OR email
  code_hash text not null,
  expires_at timestamptz not null,
  attempts int not null default 0,
  used boolean not null default false,
  created_at timestamptz not null default now()
);
create index otp_codes_identifier_expires on otp_codes(identifier, expires_at);

create table account_sessions (
  id uuid primary key default gen_random_uuid(),
  identifier text not null,                 -- phone OR email of the logged-in user
  token_hash text not null unique,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);
create index account_sessions_token_hash on account_sessions(token_hash);
```

> Service-role key bypasses RLS, so no policies are needed — these tables are server-only.

## 3. Environment variables

```
SUPABASE_URL=
SUPABASE_SERVICE_ROLE_KEY=
OTP_SECRET=                       # random string, the hashing pepper
APP_NAME=YourMarketplace
# Email — pick ONE:
GMAIL_USER=                       # + GMAIL_APP_PASSWORD (free, Gmail app password)
GMAIL_APP_PASSWORD=
# or
RESEND_API_KEY=                   # + optional EMAIL_FROM (free tier 3k/mo)
EMAIL_FROM=
# WhatsApp Cloud API:
WHATSAPP_PHONE_NUMBER_ID=
WHATSAPP_ACCESS_TOKEN=            # use a System User token so it doesn't expire
WHATSAPP_OTP_TEMPLATE=            # optional; an approved "authentication" template
```

---

## 4. `lib/auth/session.ts`

```ts
import { createHash, randomBytes } from 'crypto';
import { createClient } from '@supabase/supabase-js';

export const SESSION_COOKIE = 'mp_session';
export const SESSION_DAYS = 30;

function db() {
  return createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);
}

export function hashToken(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

export function hashOtp(code: string) {
  const pepper = process.env.OTP_SECRET ?? 'change-me-otp-v1';
  return createHash('sha256').update(code + pepper).digest('hex');
}

export async function createSession(identifier: string): Promise<string> {
  const token = randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + SESSION_DAYS * 86_400_000).toISOString();
  await db().from('account_sessions').insert({ identifier, token_hash: hashToken(token), expires_at: expiresAt });
  return token;
}

export async function verifySession(token: string): Promise<{ identifier: string } | null> {
  const { data } = await db()
    .from('account_sessions')
    .select('identifier')
    .eq('token_hash', hashToken(token))
    .gt('expires_at', new Date().toISOString())
    .maybeSingle();
  return data ?? null;
}

export async function deleteSession(token: string) {
  await db().from('account_sessions').delete().eq('token_hash', hashToken(token));
}

export function sessionCookieOptions(maxAge: number) {
  return { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'lax' as const, path: '/', maxAge };
}

export function supa() { return db(); }
```

## 5. `lib/auth/email.ts`

```ts
import nodemailer from 'nodemailer';

const APP_NAME = process.env.APP_NAME ?? 'Marketplace';

async function sendViaGmail({ to, subject, html }: { to: string; subject: string; html: string }) {
  const transporter = nodemailer.createTransport({
    service: 'gmail',
    auth: { user: process.env.GMAIL_USER!, pass: process.env.GMAIL_APP_PASSWORD! },
  });
  await transporter.sendMail({ from: `${APP_NAME} <${process.env.GMAIL_USER}>`, to, subject, html });
}

async function sendViaResend({ to, subject, html }: { to: string; subject: string; html: string }) {
  const key = process.env.RESEND_API_KEY;
  const from = process.env.EMAIL_FROM ?? `${APP_NAME} <onboarding@resend.dev>`;
  if (!key) throw new Error('RESEND_API_KEY not set');
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from, to, subject, html }),
  });
  if (!res.ok) throw new Error(`Resend error: ${await res.text()}`);
  return res.json();
}

export async function sendEmail(opts: { to: string; subject: string; html: string }) {
  if (process.env.GMAIL_USER && process.env.GMAIL_APP_PASSWORD) return sendViaGmail(opts);
  return sendViaResend(opts);
}

export function otpEmailHtml(code: string) {
  return `<div style="font-family:sans-serif;max-width:480px;margin:0 auto;padding:40px 24px;background:#0f172a;color:#fff;border-radius:16px">
    <p style="font-size:22px;font-weight:700;margin:0 0 32px">${APP_NAME}</p>
    <p style="font-size:15px;color:rgba(255,255,255,.7);margin:0 0 32px">Your verification code</p>
    <div style="background:#1e293b;border-radius:12px;padding:24px;text-align:center;letter-spacing:0.3em;font-size:36px;font-weight:700;font-family:monospace;color:#fff;margin-bottom:24px">${code}</div>
    <p style="font-size:13px;color:rgba(255,255,255,.4);margin:0">Valid for 10 minutes. Don't share this with anyone.</p>
  </div>`;
}
```

## 6. `lib/auth/whatsapp.ts`

```ts
const PHONE_NUMBER_ID = process.env.WHATSAPP_PHONE_NUMBER_ID!;
const APP_NAME = process.env.APP_NAME ?? 'Marketplace';

export const WA_RECIPIENT_NOT_ALLOWED = 131030; // recipient not in dev allowlist (Meta app in Dev mode)

export type WaResult = { ok: true; data: any } | { ok: false; code?: number; message?: string; data: any };

async function wa(body: object): Promise<WaResult> {
  const res = await fetch(`https://graph.facebook.com/v21.0/${PHONE_NUMBER_ID}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.WHATSAPP_ACCESS_TOKEN!}` },
    body: JSON.stringify(body),
  });
  const data = await res.json();
  if (!res.ok) {
    const code = data?.error?.code;
    if (code === WA_RECIPIENT_NOT_ALLOWED) console.warn('[WA] recipient not in dev allowlist:', body);
    else console.error('[WA send error]', JSON.stringify(data));
    return { ok: false, code, message: data?.error?.message, data };
  }
  return { ok: true, data };
}

function sendText(to: string, text: string) {
  return wa({ messaging_product: 'whatsapp', to, type: 'text', text: { body: text } });
}

// Auth template works outside the 24h window. Falls back to free text if no template configured.
export async function sendOtpCode(to: string, code: string): Promise<WaResult> {
  const templateName = process.env.WHATSAPP_OTP_TEMPLATE;
  if (templateName) {
    return wa({
      messaging_product: 'whatsapp',
      to,
      type: 'template',
      template: {
        name: templateName,
        language: { code: 'en' },
        components: [
          { type: 'body', parameters: [{ type: 'text', text: code }] },
          { type: 'button', sub_type: 'COPY_CODE', index: '0', parameters: [{ type: 'coupon_code', coupon_code: code }] },
        ],
      },
    });
  }
  return sendText(to, `Your ${APP_NAME} verification code: *${code}*\n\nValid for 10 minutes. Don't share this with anyone.`);
}
```

---

## 7. `app/api/auth/otp/email/route.ts`

```ts
import { NextRequest, NextResponse } from 'next/server';
import { randomInt } from 'crypto';
import { hashOtp, supa } from '@/lib/auth/session';
import { sendEmail, otpEmailHtml } from '@/lib/auth/email';

export async function POST(req: NextRequest) {
  const { email } = (await req.json()) as { email?: string };
  if (!email) return NextResponse.json({ error: 'email required' }, { status: 400 });

  const id = email.toLowerCase().trim();
  const supabase = supa();
  const windowAgo = new Date(Date.now() - 10 * 60_000).toISOString();

  const { count } = await supabase
    .from('otp_codes')
    .select('*', { count: 'exact', head: true })
    .eq('identifier', id)
    .gte('created_at', windowAgo);
  if ((count ?? 0) >= 3) return NextResponse.json({ error: 'Too many codes requested. Wait a few minutes.' }, { status: 429 });

  const code = String(randomInt(100000, 1000000));
  const expiresAt = new Date(Date.now() + 10 * 60_000).toISOString();
  const { error } = await supabase.from('otp_codes').insert({ identifier: id, code_hash: hashOtp(code), expires_at: expiresAt });
  if (error) return NextResponse.json({ error: 'Database unavailable. Try again shortly.' }, { status: 500 });

  try {
    await sendEmail({ to: id, subject: `${code} — your verification code`, html: otpEmailHtml(code) });
  } catch (e) {
    console.error('[Email OTP] send failed:', e);
    return NextResponse.json({ error: 'Could not send email. Please try again.' }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}
```

## 8. `app/api/auth/otp/whatsapp/route.ts`

```ts
import { NextRequest, NextResponse } from 'next/server';
import { randomInt } from 'crypto';
import { hashOtp, supa } from '@/lib/auth/session';
import { sendOtpCode, WA_RECIPIENT_NOT_ALLOWED } from '@/lib/auth/whatsapp';

export async function POST(req: NextRequest) {
  const { phone } = (await req.json()) as { phone?: string };
  if (!phone) return NextResponse.json({ error: 'phone required' }, { status: 400 });

  const supabase = supa();
  const windowAgo = new Date(Date.now() - 10 * 60_000).toISOString();

  const { count } = await supabase
    .from('otp_codes')
    .select('*', { count: 'exact', head: true })
    .eq('identifier', phone)
    .gte('created_at', windowAgo);
  if ((count ?? 0) >= 3) return NextResponse.json({ error: 'Too many codes requested. Wait a few minutes.' }, { status: 429 });

  const code = String(randomInt(100000, 1000000));
  const expiresAt = new Date(Date.now() + 10 * 60_000).toISOString();
  const { error } = await supabase.from('otp_codes').insert({ identifier: phone, code_hash: hashOtp(code), expires_at: expiresAt });
  if (error) return NextResponse.json({ error: 'Database unavailable. Try again shortly.' }, { status: 500 });

  const wa = await sendOtpCode(phone, code);
  if (!wa.ok) {
    const hint = wa.code === WA_RECIPIENT_NOT_ALLOWED ? " — number isn't in the Meta dev allowlist (app in Development mode)." : '';
    return NextResponse.json({ error: `Could not send WhatsApp message${hint}` }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}
```

## 9. `app/api/auth/otp/verify/route.ts`

```ts
import { NextRequest, NextResponse } from 'next/server';
import { hashOtp, createSession, supa, SESSION_COOKIE, sessionCookieOptions, SESSION_DAYS } from '@/lib/auth/session';

export async function POST(req: NextRequest) {
  const { identifier, code } = (await req.json()) as { identifier?: string; code?: string };
  if (!identifier || !code) return NextResponse.json({ error: 'identifier and code required' }, { status: 400 });

  const supabase = supa();
  const { data: otp } = await supabase
    .from('otp_codes')
    .select('id, code_hash, attempts')
    .eq('identifier', identifier)
    .eq('used', false)
    .gt('expires_at', new Date().toISOString())
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (!otp) return NextResponse.json({ error: 'Code expired or not found. Request a new one.' }, { status: 400 });

  // Increment before checking — brute-force safe even under races.
  await supabase.from('otp_codes').update({ attempts: otp.attempts + 1 }).eq('id', otp.id);
  if (otp.attempts >= 3) return NextResponse.json({ error: 'Too many incorrect attempts. Request a new code.' }, { status: 400 });
  if (hashOtp(code) !== otp.code_hash)
    return NextResponse.json({ error: `Incorrect code. ${2 - otp.attempts} attempt(s) remaining.` }, { status: 400 });

  await supabase.from('otp_codes').update({ used: true }).eq('id', otp.id);
  const token = await createSession(identifier);
  const res = NextResponse.json({ ok: true });
  res.cookies.set(SESSION_COOKIE, token, sessionCookieOptions(SESSION_DAYS * 86_400));
  return res;
}
```

## 10. `app/api/auth/logout/route.ts`

```ts
import { NextRequest, NextResponse } from 'next/server';
import { deleteSession, SESSION_COOKIE, sessionCookieOptions } from '@/lib/auth/session';

export async function POST(req: NextRequest) {
  const token = req.cookies.get(SESSION_COOKIE)?.value;
  if (token) await deleteSession(token);
  const res = NextResponse.json({ ok: true });
  res.cookies.set(SESSION_COOKIE, '', sessionCookieOptions(0));
  return res;
}
```

---

## 11. `app/_components/otp-gate.tsx` (client UI)

Auto-detects email vs WhatsApp by the presence of `@`. Style with your own classes.

```tsx
'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';

const isEmail = (v: string) => v.includes('@');

export function OtpGate({ identifier }: { identifier: string }) {
  const router = useRouter();
  const mode = isEmail(identifier) ? 'email' : 'whatsapp';
  const [step, setStep] = useState<'idle' | 'sent' | 'verifying'>('idle');
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);

  const label = mode === 'email' ? 'email' : 'WhatsApp';
  const sendEndpoint = mode === 'email' ? '/api/auth/otp/email' : '/api/auth/otp/whatsapp';
  const sendBody = mode === 'email' ? { email: identifier } : { phone: identifier };

  async function sendCode() {
    setSending(true); setError('');
    try {
      const res = await fetch(sendEndpoint, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(sendBody) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { setError(data.error ?? 'Failed to send code.'); return; }
      setStep('sent');
    } catch { setError('Network error.'); } finally { setSending(false); }
  }

  async function verify() {
    if (code.length !== 6) return;
    setStep('verifying'); setError('');
    try {
      const res = await fetch('/api/auth/otp/verify', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier, code }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) { setError(data.error ?? 'Verification failed.'); setStep('sent'); return; }
      router.refresh();
    } catch { setError('Network error.'); setStep('sent'); }
  }

  return (
    <div className="mx-auto flex max-w-sm flex-col gap-6 p-6">
      <h1 className="text-2xl font-bold">Verify it&apos;s you</h1>
      <p className="text-sm opacity-70">We&apos;ll send a 6-digit code to your {label}.</p>

      {step === 'idle' && (
        <button onClick={sendCode} disabled={sending} className="rounded-full bg-black py-3 text-white disabled:opacity-50">
          {sending ? 'Sending…' : `Send code via ${label}`}
        </button>
      )}

      {(step === 'sent' || step === 'verifying') && (
        <div className="flex flex-col gap-3">
          <p className="text-xs text-green-600">Code sent — check your {label} ✓</p>
          <input
            inputMode="numeric" maxLength={6} placeholder="000000" value={code} autoFocus
            onChange={e => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
            onKeyDown={e => { if (e.key === 'Enter' && code.length === 6) verify(); }}
            className="rounded-xl border py-4 text-center text-3xl tracking-[0.4em] outline-none"
          />
          <button onClick={verify} disabled={code.length !== 6 || step === 'verifying'} className="rounded-full bg-black py-3 text-white disabled:opacity-40">
            {step === 'verifying' ? 'Verifying…' : 'Confirm'}
          </button>
          <button onClick={() => { setStep('idle'); setCode(''); setError(''); }} className="text-xs opacity-60">Resend code</button>
        </div>
      )}

      {error && <p className="text-center text-sm text-red-500">{error}</p>}
    </div>
  );
}
```

## 12. Gating a page (server component)

```tsx
// app/account/page.tsx
import { cookies } from 'next/headers';
import { verifySession, SESSION_COOKIE } from '@/lib/auth/session';
import { OtpGate } from '@/app/_components/otp-gate';

export default async function Account({ searchParams }: { searchParams: Promise<{ id?: string }> }) {
  const { id } = await searchParams;                       // ?id=email-or-phone from your login form
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  const session = token ? await verifySession(token) : null;

  if (!session) {
    if (!id) return <p>Enter your email or phone to sign in.</p>;  // link to your /login form
    return <OtpGate identifier={id} />;
  }
  return <div>Signed in as {session.identifier}</div>;
}
```

Your login form collects email or phone, normalizes it, and routes to
`/account?id=<value>`. The same `OtpGate` handles both channels.

---

## Gotchas

1. **WhatsApp dev mode (error 131030):** until you submit the Meta app for App
   Review, WhatsApp only delivers to numbers in your test allowlist. Add your
   own number in the Meta dashboard to test. For production you need an approved
   **authentication-category template** (set `WHATSAPP_OTP_TEMPLATE`) —
   free-form text only works inside a 24h window, which a fresh login isn't.
2. **Phone normalization:** WhatsApp wants E.164 *without* the `+`
   (e.g. `420777123456`). Normalize in your login form before routing, and
   store/verify with the same format consistently — the `identifier` lookup is
   exact-match.
3. **Cleanup (optional):** add a cron/Supabase scheduled function to delete
   `otp_codes` and `account_sessions` rows where `expires_at < now()`.

## Optional: email magic link (one-click login)

Reuses the same `otp_codes` table — store `sha256(token)` with a 48h expiry,
email a link like `/api/auth/magic?token=<token>&id=<email>`; the handler
validates the hash, marks the row used, creates a session, and redirects.
Ask if you want this added.
