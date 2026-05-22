import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { cookies } from 'next/headers';
import { verifySession, SESSION_COOKIE } from '@/lib/session';
import { enhanceVideoPrompt, type PlatformTarget } from '@/lib/video-prompt';

const AIMLAPI_BASE = 'https://api.aimlapi.com';
const PRIMARY_MODEL = 'wan-2.2-plus';
const FALLBACK_MODEL = 'minimax/video-01';

function db() {
  return createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);
}

function phoneVariants(p: string): string[] {
  return p.startsWith('+') ? [p, p.slice(1)] : [p, `+${p}`];
}

function planLimit(plan: string): number {
  return plan === 'pro' || plan === 'agency' ? 50 : 5;
}

async function submitAimlapi(model: string, prompt: string, negative_prompt: string) {
  const res = await fetch(`${AIMLAPI_BASE}/v2/video/generations`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.AIMLAPI_KEY!}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model,
      prompt,
      negative_prompt,
      aspect_ratio: '9:16',
      duration: 5,
    }),
  });
  const data = await res.json().catch(() => ({} as Record<string, unknown>));
  return { status: res.status, data: data as { id?: string; [k: string]: unknown } };
}

export async function POST(req: NextRequest) {
  const jar     = await cookies();
  const token   = jar.get(SESSION_COOKIE)?.value;
  const session = token ? await verifySession(token) : null;
  if (!session) return NextResponse.json({ error: 'unauthorized' }, { status: 401 });

  const body = await req.json().catch(() => null) as {
    prompt?: string;
    platform_targets?: PlatformTarget[];
  } | null;

  if (!body?.prompt?.trim() || !Array.isArray(body.platform_targets) || body.platform_targets.length === 0) {
    return NextResponse.json({ error: 'prompt and platform_targets required' }, { status: 400 });
  }

  const supabase = db();
  const variants = phoneVariants(session.phone);
  const month    = new Date().toISOString().slice(0, 7);

  const { data: profile } = await supabase
    .from('user_profiles')
    .select('plan, aimlapi_credits_used, aimlapi_credits_reset')
    .in('whatsapp_phone', variants)
    .maybeSingle();

  const plan  = profile?.plan ?? 'free';
  const limit = planLimit(plan);

  let used = profile?.aimlapi_credits_used ?? 0;
  if ((profile?.aimlapi_credits_reset ?? '') !== month) {
    used = 0;
    await supabase
      .from('user_profiles')
      .update({ aimlapi_credits_used: 0, aimlapi_credits_reset: month })
      .in('whatsapp_phone', variants);
  }

  if (used >= limit) {
    return NextResponse.json({ error: 'monthly_limit_reached', remaining: 0, limit }, { status: 403 });
  }

  const { prompt, negative_prompt } = enhanceVideoPrompt(body.prompt, body.platform_targets);

  const { data: row, error: insertErr } = await supabase
    .from('video_generations')
    .insert({
      whatsapp_phone:   session.phone,
      prompt:           body.prompt,
      enhanced_prompt:  prompt,
      platform_targets: body.platform_targets,
      status:           'pending',
      model_used:       PRIMARY_MODEL,
    })
    .select('id')
    .single();

  if (insertErr || !row) {
    return NextResponse.json({ error: 'db_insert_failed' }, { status: 500 });
  }

  let attempt = await submitAimlapi(PRIMARY_MODEL, prompt, negative_prompt);
  let model   = PRIMARY_MODEL;

  if (!attempt.data?.id && attempt.status !== 429) {
    attempt = await submitAimlapi(FALLBACK_MODEL, prompt, negative_prompt);
    model   = FALLBACK_MODEL;
  }

  if (attempt.status === 429) {
    await supabase
      .from('video_generations')
      .update({ status: 'failed', error_message: 'queue_full' })
      .eq('id', row.id);
    return NextResponse.json({ error: 'generation_queue_full', retry_after: 60 }, { status: 503 });
  }

  if (!attempt.data?.id) {
    await supabase
      .from('video_generations')
      .update({
        status: 'failed',
        error_message: JSON.stringify(attempt.data).slice(0, 500),
      })
      .eq('id', row.id);
    return NextResponse.json({ error: 'aimlapi_submit_failed' }, { status: 500 });
  }

  await supabase
    .from('video_generations')
    .update({
      generation_id: attempt.data.id,
      status:        'generating',
      model_used:    model,
      credits_used:  1,
    })
    .eq('id', row.id);

  await supabase
    .from('user_profiles')
    .update({ aimlapi_credits_used: used + 1, aimlapi_credits_reset: month })
    .in('whatsapp_phone', variants);

  return NextResponse.json({
    generation_id: attempt.data.id,
    db_id:         row.id,
    status:        'generating',
    remaining:     limit - (used + 1),
    limit,
  });
}
