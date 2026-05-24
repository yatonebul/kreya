import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { cookies } from 'next/headers';
import { verifySession, SESSION_COOKIE } from '@/lib/session';

function db() {
  return createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);
}

function phoneVariants(p: string): string[] {
  return p.startsWith('+') ? [p, p.slice(1)] : [p, `+${p}`];
}

export async function GET(req: NextRequest) {
  const jar     = await cookies();
  const token   = jar.get(SESSION_COOKIE)?.value;
  const session = token ? await verifySession(token) : null;
  if (!session) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });

  const url    = new URL(req.url);
  const limit  = Math.min(Number(url.searchParams.get('limit') ?? 20), 100);
  const offset = Math.max(Number(url.searchParams.get('offset') ?? 0), 0);

  const { data: rows } = await db()
    .from('video_generations')
    .select('id, status, video_url, thumbnail_url, prompt, platform_targets, model_used, created_at')
    .in('whatsapp_phone', phoneVariants(session.phone))
    .order('created_at', { ascending: false })
    .range(offset, offset + limit - 1);

  const items = (rows ?? []).map(r => ({
    ...r,
    prompt: r.prompt && r.prompt.length > 80 ? `${r.prompt.slice(0, 80)}…` : r.prompt,
  }));

  const month = new Date().toISOString().slice(0, 7);
  const { data: profile } = await db()
    .from('user_profiles')
    .select('plan, aimlapi_credits_used, aimlapi_credits_reset')
    .in('whatsapp_phone', phoneVariants(session.phone))
    .maybeSingle();

  const planLimit = profile?.plan === 'pro' || profile?.plan === 'agency' ? 50 : 5;
  const used = profile?.aimlapi_credits_reset === month ? (profile?.aimlapi_credits_used ?? 0) : 0;

  return NextResponse.json({
    items,
    credits: { used, limit: planLimit, remaining: Math.max(planLimit - used, 0), plan: profile?.plan ?? 'free' },
  });
}
