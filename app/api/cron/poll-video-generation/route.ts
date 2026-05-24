import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { sendText, sendVideoMessage } from '@/lib/whatsapp-send';
import { generateVideoCaptions, type PlatformTarget } from '@/lib/video-prompt';

const AIMLAPI_BASE = 'https://api.aimlapi.com';

function db() {
  return createClient(process.env.SUPABASE_URL!, process.env.SUPABASE_SERVICE_ROLE_KEY!);
}

export async function GET(request: NextRequest) {
  const auth = request.headers.get('authorization');
  if (auth !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const supabase = db();
  const { data: generating } = await supabase
    .from('video_generations')
    .select('id, generation_id, whatsapp_phone, prompt, platform_targets, model_used')
    .eq('status', 'generating')
    .not('generation_id', 'is', null)
    .limit(20);

  if (!generating?.length) {
    return NextResponse.json({ ok: true, checked: 0 });
  }

  const results: { id: string; outcome: string }[] = [];

  for (const job of generating) {
    try {
      const res = await fetch(
        `${AIMLAPI_BASE}/v2/video/generations?generation_id=${encodeURIComponent(job.generation_id)}`,
        { headers: { Authorization: `Bearer ${process.env.AIMLAPI_KEY!}` } },
      );
      const data = await res.json().catch(() => ({}));

      if (data?.status === 'completed' && data?.video?.url) {
        const captions = await generateVideoCaptions(
          job.prompt,
          (job.platform_targets ?? ['instagram']) as PlatformTarget[],
        ).catch(() => ({}));

        await supabase
          .from('video_generations')
          .update({
            video_url:    data.video.url,
            captions,
            status:       'completed',
            completed_at: new Date().toISOString(),
          })
          .eq('id', job.id);

        if (job.whatsapp_phone) {
          await sendVideoMessage(job.whatsapp_phone, data.video.url);

          const igCaption = (captions as Record<string, { caption?: string; hashtags?: string[] }>)?.instagram;
          if (igCaption?.caption) {
            const hashtags = (igCaption.hashtags ?? []).map((h: string) => `#${h.replace(/^#/, '')}`).join(' ');
            await sendText(job.whatsapp_phone, `🎬 *Your AI video is ready!*\n\n📝 Suggested caption:\n${igCaption.caption}\n\n${hashtags}\n\nSend me a photo or voice note to create a post with this video, or type *hi* to start fresh.`);
          } else {
            await sendText(job.whatsapp_phone, '🎬 *Your AI video is ready!* ☝️\n\nType *hi* to start your next post.');
          }
        }

        results.push({ id: job.id, outcome: 'completed' });
      } else if (data?.status === 'failed') {
        await supabase
          .from('video_generations')
          .update({ status: 'failed', error_message: JSON.stringify(data).slice(0, 500) })
          .eq('id', job.id);

        await supabase
          .from('user_profiles')
          .update({
            aimlapi_credits_used: Math.max(0,
              ((await supabase.from('user_profiles').select('aimlapi_credits_used').eq('whatsapp_phone', job.whatsapp_phone).maybeSingle()).data?.aimlapi_credits_used ?? 1) - 1
            ),
          })
          .eq('whatsapp_phone', job.whatsapp_phone);

        if (job.whatsapp_phone) {
          await sendText(job.whatsapp_phone, '⚠️ Video generation failed. Your credit has been refunded — try again anytime.').catch(() => {});
        }
        results.push({ id: job.id, outcome: 'failed' });
      } else {
        results.push({ id: job.id, outcome: 'still_generating' });
      }
    } catch (err) {
      console.error('[poll-video-generation]', job.id, err instanceof Error ? err.message : err);
      results.push({ id: job.id, outcome: 'error' });
    }
  }

  return NextResponse.json({ ok: true, checked: generating.length, results });
}
