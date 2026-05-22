import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { cookies } from 'next/headers';
import { verifySession, SESSION_COOKIE } from '@/lib/session';
import { generateVideoCaptions, type PlatformTarget } from '@/lib/video-prompt';

const AIMLAPI_BASE = 'https://api.aimlapi.com';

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

  const dbId = new URL(req.url).searchParams.get('db_id');
  if (!dbId) return NextResponse.json({ error: 'db_id required' }, { status: 400 });

  const supabase = db();
  const { data: row } = await supabase
    .from('video_generations')
    .select('*')
    .eq('id', dbId)
    .maybeSingle();

  if (!row) return NextResponse.json({ error: 'not_found' }, { status: 404 });
  if (!phoneVariants(session.phone).includes(row.whatsapp_phone)) {
    return NextResponse.json({ error: 'forbidden' }, { status: 403 });
  }

  if (row.status === 'completed' || row.status === 'failed') {
    return NextResponse.json({
      status:           row.status,
      video_url:        row.video_url,
      captions:         row.captions,
      platform_targets: row.platform_targets,
      model_used:       row.model_used,
      created_at:       row.created_at,
    });
  }

  if (!row.generation_id) {
    return NextResponse.json({
      status:           row.status,
      platform_targets: row.platform_targets,
      model_used:       row.model_used,
      created_at:       row.created_at,
    });
  }

  const res = await fetch(
    `${AIMLAPI_BASE}/v2/video/generations?generation_id=${encodeURIComponent(row.generation_id)}`,
    { headers: { Authorization: `Bearer ${process.env.AIMLAPI_KEY!}` } },
  );
  const data = (await res.json().catch(() => ({}))) as {
    status?: string;
    video?: { url?: string };
  };

  if (data?.status === 'completed' && data?.video?.url) {
    const captions = await generateVideoCaptions(
      row.prompt,
      row.platform_targets as PlatformTarget[],
    ).catch(() => ({}));

    await supabase
      .from('video_generations')
      .update({
        video_url:    data.video.url,
        captions,
        status:       'completed',
        completed_at: new Date().toISOString(),
      })
      .eq('id', dbId);

    try {
      await supabase.from('social_audit_log').insert({
        action: 'video_generated',
        status: 'success',
        details: {
          db_id:          dbId,
          model:          row.model_used,
          platforms:      row.platform_targets,
          whatsapp_phone: session.phone,
        },
      });
    } catch {}

    return NextResponse.json({
      status:           'completed',
      video_url:        data.video.url,
      captions,
      platform_targets: row.platform_targets,
      model_used:       row.model_used,
      created_at:       row.created_at,
    });
  }

  if (data?.status === 'failed') {
    await supabase
      .from('video_generations')
      .update({ status: 'failed', error_message: JSON.stringify(data).slice(0, 500) })
      .eq('id', dbId);
    return NextResponse.json({ status: 'failed' });
  }

  return NextResponse.json({
    status:           'generating',
    platform_targets: row.platform_targets,
    model_used:       row.model_used,
    created_at:       row.created_at,
  });
}
