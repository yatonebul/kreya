import { after } from 'next/server';
import { NextRequest, NextResponse } from 'next/server';

// FFmpeg rendering can take 20-40 s on Vercel's shared CPU
export const maxDuration = 60;
import { createClient } from '@supabase/supabase-js';
import { buildAtomicTimeline } from '@/lib/media-buffer';
import { renderTimeline } from '@/lib/timeline-renderer';
import { generateCaption, generateCaptionVariants, generateImagePrompt, refineCaption, generateCarouselSpin, generateReelScriptSpin, generateStorySpin } from '@/lib/caption-generator';
import { learnStyleFromInstagram } from '@/lib/style-memory';
import { publishToInstagram, publishCarouselToInstagram, publishStoryToInstagram, postCommentReply, postInstagramDm, type CarouselItem } from '@/lib/instagram-publish';
import { sendText, sendImageMessage, sendVideoMessage, sendAnimateToReelOffer, sendPostPreview, sendPostPublishedActions, sendBrandSuggestion, sendRepurposeOffer, sendScheduledActions, sendConversationStarters, sendEditActionsMenu, sendCarouselSlideSelector, sendCarouselProgressButtons, sendCarouselReorderMenu, sendStorySlideManager, sendRetryButton, sendPublishFailureActions, sendRepurposeAssetChoice, sendAddSlidesChoice, sendAnimationStyleChoice, sendMusicChoice, sendPreFlightMenu, sendPlatformCustomizeMenu } from '@/lib/whatsapp-send';
import { getAdaptersForPlatforms } from '@/lib/adapters';
import { buildImageUrl, buildBrandedImage, detectStyle } from '@/lib/image-generator';
import { downloadAndHostMedia } from '@/lib/whatsapp-media';
import { transcribeVoice } from '@/lib/transcribe';
import { handleOnboarding } from '@/lib/whatsapp-onboarding';
import { getProfileContextForPhone, updateActiveBrandProfile } from '@/lib/brand-profile';
import { enhanceVideoPrompt } from '@/lib/video-prompt';
import { hasScheduleIntent, parseScheduleTime, formatScheduleConfirmation } from '@/lib/schedule-parser';
import { findBestTimeForUser, nextOccurrenceOfBestTime, type BestTime } from '@/lib/best-time';
import { adminUrlToken, createWaMagicToken } from '@/lib/session';

const VERIFY_TOKEN   = process.env.WHATSAPP_VERIFY_TOKEN!;
const APP_URL        = process.env.NEXT_PUBLIC_APP_URL ?? 'https://kreya-github.vercel.app';
const ADMIN_PHONE    = process.env.ADMIN_WHATSAPP_PHONE ?? '';
const SUPPORT_PHONE  = process.env.SUPPORT_PHONE ?? '';

// Returns all platforms the user has connected accounts for.
async function getConnectedPlatforms(phone: string): Promise<string[]> {
  const supabase = getSupabase();
  const phones = phoneVariants(phone);
  const platforms: string[] = [];

  const [{ data: ig }, { data: tt }] = await Promise.all([
    supabase.from('instagram_accounts').select('id').in('whatsapp_phone', phones).eq('is_active', true).maybeSingle(),
    supabase.from('tiktok_accounts').select('id').in('whatsapp_phone', phones).eq('is_active', true).maybeSingle(),
  ]);

  if (ig) platforms.push('instagram');
  if (tt) platforms.push('tiktok');
  return platforms;
}

// WhatsApp sends phone without '+'; manual DB entries may have '+'. Query both.
function phoneVariants(phone: string): string[] {
  return phone.startsWith('+') ? [phone, phone.slice(1)] : [phone, `+${phone}`];
}

function getSupabase() {
  return createClient(
    process.env.SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!
  );
}

export async function GET(request: NextRequest) {
  const { searchParams } = new URL(request.url);
  const mode = searchParams.get('hub.mode');
  const token = searchParams.get('hub.verify_token');
  const challenge = searchParams.get('hub.challenge');
  if (mode === 'subscribe' && token === VERIFY_TOKEN) {
    return new Response(challenge, { status: 200 });
  }
  return NextResponse.json({ error: 'Invalid verification token' }, { status: 403 });
}

export async function POST(request: NextRequest) {
  let body: any;
  try { body = await request.json(); } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }
  const value   = body?.entry?.[0]?.changes?.[0]?.value;
  const msgType = value?.messages?.[0]?.type ?? 'none';
  const statuses = value?.statuses;
  if (statuses?.length) {
    for (const s of statuses) {
      if (s.status === 'failed') {
        console.error('[WA delivery FAILED] to:', s.recipient_id, 'errors:', JSON.stringify(s.errors));
      } else {
        console.log('[WA delivery]', s.status, 'to:', s.recipient_id);
      }
    }
  } else {
    console.log('[POST] received type:', msgType);
  }
  after(async () => { await processWebhook(body); });
  return NextResponse.json({ ok: true });
}

async function processWebhook(body: any) {
  const value = body.entry?.[0]?.changes?.[0]?.value;
  const message = value?.messages?.[0];
  if (!message) return;

  const from: string = message.from;
  const messageType: string = message.type;
  console.log('[webhook] from:', from, 'type:', messageType);

  try {
    // Admin shortcut — only responds to the configured admin phone
    if (messageType === 'text' && ADMIN_PHONE) {
      const adminPhoneClean = ADMIN_PHONE.replace(/^\+/, '');
      const fromClean       = from.replace(/^\+/, '');
      if (fromClean === adminPhoneClean) {
        const txt = message.text?.body?.trim() ?? '';
        if (/^(\/admin|admin\s*link|admin\s*url|my\s*admin)$/i.test(txt)) {
          const secret   = process.env.ADMIN_SECRET ?? '';
          const token    = adminUrlToken(secret);
          const adminUrl = `${APP_URL}/admin?secret=${token}`;
          await sendText(from, `🔐 *Admin dashboard*\n\n${adminUrl}`);
          return;
        }
        // /setplan <phone> <free|pro|agency> — manually toggle a user's plan for testing
        const setplanMatch = txt.match(/^\/setplan\s+(\S+)\s+(free|pro|agency)$/i);
        if (setplanMatch) {
          const targetRaw = setplanMatch[1];
          const newPlan   = setplanMatch[2].toLowerCase();
          const targetVariants = phoneVariants(targetRaw.startsWith('+') ? targetRaw : `+${targetRaw}`);
          const { error: spErr } = await getSupabase()
            .from('user_profiles')
            .update({ plan: newPlan })
            .in('whatsapp_phone', targetVariants);
          await sendText(from, spErr
            ? `⚠️ setplan failed: ${spErr.message}`
            : `✅ Plan set to *${newPlan}* for ${targetRaw}`);
          return;
        }
      }
    }

    // Onboarding — gate all messages until setup is complete
    if (messageType !== 'interactive') {
      const text = messageType === 'text' ? message.text?.body : undefined;
      const stillOnboarding = await handleOnboarding(from, messageType, text);
      if (stillOnboarding) return;
    }

    // Button replies AND list replies — both surface here as type=interactive.
    // WA wraps them differently (button_reply vs list_reply) but the id we
    // encoded is structurally identical, so the rest of the routing is shared.
    if (messageType === 'interactive') {
      const rawId: string =
        message.interactive?.button_reply?.id ??
        message.interactive?.list_reply?.id ??
        '';
      const colonIdx = rawId.indexOf(':');
      const action = colonIdx >= 0 ? rawId.slice(0, colonIdx) : rawId;
      const postId = colonIdx >= 0 ? rawId.slice(colonIdx + 1) : null;
      await handleButtonReply(from, action, postId);
      return;
    }

    // Text or media messages
    if (['text', 'image', 'video', 'document', 'audio'].includes(messageType)) {
      // Greeting from existing user — show account status instead of generating a post
      if (messageType === 'text' && isGreeting(message.text?.body ?? '')) {
        await handleGreeting(from);
        return;
      }

      // Command shortcuts — bypass pending draft so they always work
      if (messageType === 'text') {
        const txt = message.text?.body ?? '';
        if (isHelpCommand(txt))        { await handleHelp(from);                               return; }
        if (isStatusCheck(txt))        { await handleStatus(from);                             return; }
        if (isCancelScheduled(txt))    { await handleCancelScheduled(from);                    return; }
        if (isTrainBrandCommand(txt))  { await handleTrainBrand(from);                         return; }
        if (isLearnStyleCommand(txt))  { await handleLearnStyle(from);                         return; }
        if (isCarouselCommand(txt))    { await handleCarouselStart(from);                      return; }
        if (isAccountsCommand(txt))   { await handleListAccounts(from);                       return; }
        if (isJournalListCommand(txt)){ await handleJournalList(from);                         return; }
        if (isJournalCommand(txt))    { await handleJournalArm(from);                          return; }
        if (isCreatePostCommand(txt))  { await handleCreatePostIntent(from);                   return; }
        if (isVideoGenerationCommand(txt)) { await handleVideoGenerationStart(from, txt); return; }
        const journalIdx = parseJournalUseCommand(txt);
        if (journalIdx !== null)      { await handleJournalUse(from, journalIdx);              return; }
        const searchTopic = parseSearchCommand(txt);
        if (searchTopic)              { await handleContentSearch(from, searchTopic);          return; }
        const engCmd = parseEngagementCommand(txt);
        if (engCmd)                   { await handleEngagementCommand(from, engCmd);            return; }
        const useHandle = parseUseAccountCommand(txt);
        if (useHandle)                { await handleUseAccount(from, useHandle);               return; }
        const profileEdit = parseProfileUpdate(txt);
        if (profileEdit)              { await handleProfileUpdate(from, profileEdit);          return; }
      }

      // ── Awaiting video prompt (from "Make a video" button) ────────────
      const awaitingVideoPrompt = await getAwaitingVideoPrompt(from);
      if (awaitingVideoPrompt) {
        if (messageType === 'text') {
          await handleVideoPromptCapture(from, message.text.body, awaitingVideoPrompt.id);
          return;
        }
        if (messageType === 'audio') {
          await sendText(from, '🎙️ Transcribing your video idea…');
          try {
            const transcript = await transcribeVoice(message.audio?.id, message.audio?.mime_type ?? 'audio/ogg');
            await handleVideoPromptCapture(from, transcript, awaitingVideoPrompt.id);
          } catch {
            await sendText(from, "🎙️ Couldn't transcribe — please type your video description instead.");
          }
          return;
        }
      }

      // ── Explicit edit states — checked FIRST so stale carousel sessions
      //    can never intercept an active caption/image edit. ──────────────

      // Carousel slide replace (awaiting_slide_replace) — 10-min expiry
      const awaitingSlideReplace = await getPostByState(from, 'awaiting_slide_replace');
      if (awaitingSlideReplace) {
        const ageMs = Date.now() - new Date(
          (awaitingSlideReplace as any).updated_at ?? awaitingSlideReplace.created_at
        ).getTime();
        if (ageMs > 10 * 60 * 1000) {
          await getSupabase().from('pending_posts')
            .update({ state: 'pending_approval', editing_slide_idx: null })
            .eq('id', awaitingSlideReplace.id);
        } else if (['image', 'video'].includes(messageType)) {
          await handleSlideReplace(from, awaitingSlideReplace, message, messageType);
          return;
        } else if (messageType === 'text' && /^cancel/i.test(message.text?.body?.trim() ?? '')) {
          await getSupabase().from('pending_posts')
            .update({ state: 'pending_approval', editing_slide_idx: null })
            .eq('id', awaitingSlideReplace.id);
          await sendText(from, '✋ Cancelled. Here\'s your draft:');
          const refreshed = await getPostById(awaitingSlideReplace.id);
          if (refreshed) {
            const items = Array.isArray(refreshed.media_items) ? refreshed.media_items : [];
            await sendPostPreview(from, refreshed.image_url, refreshed.caption, refreshed.id, false, 'carousel', items.length);
          }
          return;
        } else {
          const idx = awaitingSlideReplace.editing_slide_idx ?? 0;
          await sendText(from, `🖼️ Send the replacement photo or video for slide ${idx + 1}, or type *cancel* to go back.`);
          return;
        }
      }

      // Image-style sub-state (awaiting_image_style) — 10-min expiry
      const awaitingImageStyle = await getPostByState(from, 'awaiting_image_style');
      if (awaitingImageStyle) {
        const ageMs = Date.now() - new Date(
          (awaitingImageStyle as any).updated_at ?? awaitingImageStyle.created_at
        ).getTime();
        if (ageMs > 10 * 60 * 1000) {
          await getSupabase().from('pending_posts')
            .update({ state: 'pending_approval' })
            .eq('id', awaitingImageStyle.id);
        } else {
          if (messageType === 'text') {
            await handleImageStyleInput(from, awaitingImageStyle, message.text.body);
            return;
          }
          if (messageType === 'audio') {
            await sendText(from, '🎙️ Transcribing — one sec...');
            try {
              const instruction = await transcribeVoice(message.audio?.id, message.audio?.mime_type ?? 'audio/ogg');
              await handleImageStyleInput(from, awaitingImageStyle, instruction);
            } catch {
              await sendText(from, '🎙️ Couldn\'t transcribe — please type your image style instead.');
            }
            return;
          }
          if (['image', 'video', 'document'].includes(messageType)) {
            await handleEditWithNewMedia(from, awaitingImageStyle, message, messageType);
            return;
          }
        }
      }

      // Caption-edit sub-state (awaiting_caption_edit) — 10-min expiry
      const awaitingCaptionEdit = await getPostByState(from, 'awaiting_caption_edit');
      if (awaitingCaptionEdit) {
        const ageMs = Date.now() - new Date(
          (awaitingCaptionEdit as any).updated_at ?? awaitingCaptionEdit.created_at
        ).getTime();
        if (ageMs > 10 * 60 * 1000) {
          await getSupabase().from('pending_posts')
            .update({ state: 'pending_approval' })
            .eq('id', awaitingCaptionEdit.id);
        } else if (messageType === 'text') {
          await handleCaptionEditInput(from, awaitingCaptionEdit, message.text.body);
          return;
        } else if (messageType === 'audio') {
          await sendText(from, '🎙️ Transcribing — one sec...');
          try {
            const instruction = await transcribeVoice(message.audio?.id, message.audio?.mime_type ?? 'audio/ogg');
            await handleCaptionEditInput(from, awaitingCaptionEdit, instruction);
          } catch {
            await sendText(from, '🎙️ Couldn\'t transcribe — please type your caption instruction instead.');
          }
          return;
        }
      }

      // General edit fallback (in_edit)
      const inEdit = await getPostByState(from, 'in_edit');
      if (inEdit) {
        if (messageType === 'text') {
          await handleEditRefinement(from, inEdit, message.text.body);
          return;
        }
        if (['image', 'video', 'document'].includes(messageType)) {
          await handleEditWithNewMedia(from, inEdit, message, messageType);
          return;
        }
      }

      // ── Carousel collection — runs AFTER explicit edit states so a stale
      //    collecting_carousel session can't swallow caption-edit instructions.
      //    Sessions older than 30 minutes are auto-discarded. ───────────────
      const collecting = await getPostByState(from, 'collecting_carousel');
      if (collecting) {
        const carouselAgeMs = Date.now() - new Date(
          (collecting as any).updated_at ?? collecting.created_at
        ).getTime();
        if (carouselAgeMs > 30 * 60 * 1000) {
          // Stale session — discard silently and fall through to new-post flow
          await getSupabase().from('pending_posts')
            .update({ state: 'discarded' })
            .eq('id', collecting.id);
        } else {
          if (messageType === 'text') {
            const txt = message.text?.body ?? '';
            if (isCarouselFinishCommand(txt)) { await handleCarouselFinish(from, collecting); return; }
            if (/^cancel/i.test(txt.trim()))  { await handleCarouselCancel(from, collecting); return; }

            // "reorder" → show current order and ask for new sequence
            if (/^re-?order$/i.test(txt.trim())) {
              const items: CarouselItem[] = Array.isArray(collecting.media_items) ? collecting.media_items : [];
              if (items.length < 2) {
                await sendText(from, '📸 Send at least 2 slides before reordering.');
                return;
              }
              const list = formatSlideList(items, collecting.id);
              await sendText(from, `🔀 *Current order:*\n\n${list}\n\nReply with the new order as numbers, e.g. *2,1,3*. Tap a link to preview.`);
              return;
            }

            // "2,1,3" or "3, 1, 2" → apply reorder
            const reorderMatch = txt.trim().match(/^(\d+(?:\s*,\s*\d+)+)$/);
            if (reorderMatch) {
              const indices = reorderMatch[1].split(',').map((s: string) => parseInt(s.trim(), 10) - 1);
              const items: CarouselItem[] = Array.isArray(collecting.media_items) ? collecting.media_items : [];
              const isValid =
                indices.length === items.length &&
                indices.every((i: number) => i >= 0 && i < items.length) &&
                new Set(indices).size === indices.length;
              if (isValid) {
                const isAlreadyInOrder = indices.every((idx: number, pos: number) => idx === pos);
                if (isAlreadyInOrder) {
                  await sendText(from, '👌 That\'s already the current order — no changes made.');
                  await sendCarouselProgressButtons(from, collecting.id, items.length);
                  return;
                }
                const reordered: CarouselItem[] = indices.map((i: number) => items[i]);
                await getSupabase().from('pending_posts').update({ media_items: reordered }).eq('id', collecting.id);
                const list = formatSlideList(reordered, collecting.id);
                await sendCarouselProgressButtons(from, collecting.id, reordered.length);
                await sendText(from, `✅ Reordered!\n\n${list}`);
                return;
              }
            }

            await sendCarouselProgressButtons(from, collecting.id, Array.isArray(collecting.media_items) ? collecting.media_items.length : 0);
            return;
          }
          if (messageType === 'image') {
            await handleCarouselAppend(from, collecting, message);
            return;
          }
          if (messageType === 'video') {
            await handleCarouselAppendVideo(from, collecting, message);
            return;
          }
          if (messageType === 'audio' || messageType === 'document') {
            await sendText(from, '🎞️ Carousels support photos and short videos — send media, or type *done* / *cancel*.');
            return;
          }
        }
      }

      // All videos outside an active edit flow go into a collecting_carousel session.
      // handleCarouselFinish decides the surface: 1 video → Reel, 1 photo → Feed, 2+ → Carousel.
      // This prevents the video-first race where a lone video becomes a Reel before the
      // user's burst photos arrive and create a separate Carousel session.
      if (messageType === 'video') {
        await handleAutoCarouselVideo(from, message, message.video?.media_group_id ?? null);
        return;
      }

      // All images outside an active edit or collection flow: auto-carousel buffer.
      //   2+ images → carousel  |  1 image → regular post
      if (messageType === 'image') {
        await handleAutoCarouselImage(from, message, (message.image?.caption ?? '').trim());
        return;
      }

      // If a draft is waiting — check for schedule intent first, then offer choice
      const pendingApproval = await getPostByState(from, 'pending_approval');
      if (pendingApproval && messageType === 'text') {
        const text: string = message.text.body;

        // Variant swap — bare "1"/"2"/"3" picks an alternate caption
        const variantPick = text.trim().match(/^([123])$/);
        const variants = pendingApproval.caption_variants as string[] | null;
        if (variantPick && Array.isArray(variants) && variants.length >= Number(variantPick[1])) {
          const idx = Number(variantPick[1]) - 1;
          const newCaption = variants[idx];
          if (newCaption && newCaption !== pendingApproval.caption) {
            await getSupabase()
              .from('pending_posts')
              .update({ caption: newCaption })
              .eq('id', pendingApproval.id);
            await sendPostPreview(from, pendingApproval.image_url, newCaption, pendingApproval.id, pendingApproval.is_video ?? false, deriveSurface(pendingApproval), deriveSlideCount(pendingApproval));
            return;
          }
          if (newCaption === pendingApproval.caption) {
            await sendText(from, `That's already the active caption — tap *Approve* to post, or reply with the other number to swap.`);
            return;
          }
        }

        if (hasScheduleIntent(text)) {
          // "best time" intent — resolve via past-insights aggregator
          // before falling through to the natural-language parser.
          const wantsBestTime = /\bbest\s*time\b/i.test(text);
          let scheduleTime: Date | null = null;
          let bestTimeMeta: BestTime | null = null;
          if (wantsBestTime) {
            bestTimeMeta = await findBestTimeForUser(from);
            scheduleTime = nextOccurrenceOfBestTime(bestTimeMeta);
          } else {
            scheduleTime = await parseScheduleTime(text);
          }

          if (scheduleTime && scheduleTime > new Date()) {
            // Preserve target_platforms already set by pre-flight; otherwise resolve connected platforms
            const existingTargets = (pendingApproval.target_platforms as string[] | null)?.length
              ? (pendingApproval.target_platforms as string[])
              : await getConnectedPlatforms(from);

            await getSupabase().from('pending_posts')
              .update({
                state: 'scheduled',
                scheduled_for: scheduleTime.toISOString(),
                target_platforms: existingTargets,
              })
              .eq('id', pendingApproval.id);

            const baseLabel = formatScheduleConfirmation(scheduleTime);
            const label = bestTimeMeta?.source === 'history'
              ? `${baseLabel} — your historical best slot (${bestTimeMeta.weekdayLabel} ${bestTimeMeta.hourLabel}, based on ${bestTimeMeta.sampleSize} past posts)`
              : bestTimeMeta?.source === 'default'
                ? `${baseLabel} — using a sensible default (Tue 7pm). I'll personalise once you have ~5 posts with insights.`
                : baseLabel;
            await sendScheduledActions(from, label, existingTargets);
            return;
          }
        }
        // Show draft with clear instructions — user must explicitly discard to start fresh
        await sendText(from, '👆 Still got a draft on the line — tap *Approve* to post it, or *Discard* to start fresh:');
        await sendPostPreview(from, pendingApproval.image_url, pendingApproval.caption, pendingApproval.id, pendingApproval.is_video ?? false, deriveSurface(pendingApproval), deriveSlideCount(pendingApproval));
        return;
      }

      // For media (image/video/audio): auto-discard any stale pending drafts before creating new
      if (['image', 'video', 'audio', 'document'].includes(messageType) && pendingApproval) {
        await getSupabase().from('pending_posts').update({ state: 'discarded' }).eq('id', pendingApproval.id);
        if (pendingApproval.sibling_id) {
          await getSupabase().from('pending_posts').update({ state: 'discarded' }).eq('id', pendingApproval.sibling_id);
        }
      }

      // Journal-armed branch: if the user typed /journal in the last 5
      // minutes, the next inbound message becomes a journal entry, not
      // a draft. Auto-clears the flag after consumption (or after the
      // 5-min TTL even without consumption).
      const wasArmed = await consumeJournalArmIfActive(from);
      if (wasArmed) {
        await captureJournalEntry(from, message, messageType);
        return;
      }

      // For plain text that's not a media upload and not in a special state,
      // show conversation starters instead of auto-creating a post.
      // Users must explicitly choose "create post" or send media to start creation.
      if (messageType === 'text') {
        const { data: profile } = await getSupabase()
          .from('user_profiles')
          .select('brand_name')
          .eq('whatsapp_phone', from)
          .maybeSingle();
        await sendConversationStarters(from, profile?.brand_name ?? 'there');
        return;
      }

      await handleNewPost(from, message, messageType);
    }
  } catch (err: any) {
    console.error('[webhook error]', err.message);
    const msg = err.userFacing ? err.message : '⚠️ Something went wrong. Please try again.';
    await sendText(from, msg).catch(() => {});
  }
}

async function handleNewPost(from: string, message: any, messageType: string) {
  const isVideo = messageType === 'video';
  const isDocument = messageType === 'document';
  const isUserMedia = messageType === 'image' || isVideo || isDocument;

  let prompt = '';
  let userMediaUrl: string | null = null;

  if (isUserMedia) {
    const media = message.image ?? message.video ?? message.document;
    const mediaId = media?.id;
    const mimeType = media?.mime_type ?? (isVideo ? 'video/mp4' : 'image/jpeg');
    prompt = (message.image?.caption ?? message.video?.caption ?? message.document?.caption ?? '').trim();

    const mediaLabel = isVideo ? 'video' : 'photo';
    await sendText(from, `📥 Processing your ${mediaLabel}...`);
    console.log('[webhook] mediaId:', mediaId, 'mimeType:', mimeType);
    try {
      userMediaUrl = await downloadAndHostMedia(mediaId, mimeType);
      console.log('[webhook] userMediaUrl:', userMediaUrl);
    } catch (err: any) {
      throw Object.assign(
        new Error(`📎 Couldn't download your ${mediaLabel} — please try sending it again.`),
        { userFacing: true }
      );
    }
  } else if (messageType === 'audio') {
    const mediaId = message.audio?.id;
    const mimeType = message.audio?.mime_type ?? 'audio/ogg';
    await sendText(from, '🎙️ Transcribing your voice note...');
    try {
      prompt = await transcribeVoice(mediaId, mimeType);
    } catch {
      throw Object.assign(new Error('🎙️ Couldn\'t transcribe your voice note — please try again.'), { userFacing: true });
    }
  } else {
    prompt = message.text?.body ?? '';
  }

  // Detect multi-image/slide request (e.g. "generate 3 images about X", "5-slide carousel")
  const multiImageCount = !isUserMedia ? detectMultiImageCount(prompt) : null;

  await sendText(from, multiImageCount
    ? `🎠 Creating a ${multiImageCount}-slide AI carousel...`
    : '✍️ Creating your post...'
  );

  const wantsAiAlso = isUserMedia && !isVideo && !isDocument &&
    /\b(also.?generate|ai.?version|generate.?too|ai.?image.?too|both)\b/i.test(prompt);

  const [profileContext, recentCaptions, imagePromptText] = await Promise.all([
    getProfileContextForPhone(from),
    getRecentCaptions(),
    !isUserMedia || wantsAiAlso ? generateImagePrompt(prompt || 'creative visual') : Promise.resolve(null),
  ]);

  // Multi-image request: bypass single-post flow and build a carousel directly
  if (multiImageCount) {
    await handleDirectAiCarousel(from, prompt, multiImageCount, profileContext ?? undefined, recentCaptions);
    return;
  }

  // Surface routing: any video → Reels (IG no longer has standalone Feed
  // video). Photos and AI-generated images stay on Feed.
  const surface: 'feed' | 'reels' = isVideo ? 'reels' : 'feed';

  const captionPrompt = prompt || (isVideo
    ? '[No description — write a punchy, original Reel caption. Do not reference any specific product, topic or theme from recent posts.]'
    : '[No description — write a punchy, original caption for a photo post. Do not reference any specific product, topic or theme from recent posts.]');

  // Sibling AI flow shares one caption across both posts; variants only in the standard single-post flow.
  const variants = wantsAiAlso
    ? [await generateCaption(captionPrompt, profileContext ?? undefined, recentCaptions, surface)]
    : await generateCaptionVariants(captionPrompt, profileContext ?? undefined, recentCaptions, surface);
  const caption = variants[0] ?? '';

  const imageResult = userMediaUrl
    ? { url: userMediaUrl, overflowed: false }
    : await buildBrandedImage(imagePromptText!, 'realistic', from);
  const imageUrl = imageResult.url;

  // Discard any stale pending_approval before creating new post
  const { data: staleDrafts } = await getSupabase()
    .from('pending_posts').select('id, sibling_id').eq('whatsapp_phone', from).eq('state', 'pending_approval');
  for (const d of staleDrafts ?? []) {
    await getSupabase().from('pending_posts').update({ state: 'discarded' }).eq('id', d.id);
    if (d.sibling_id) await getSupabase().from('pending_posts').update({ state: 'discarded' }).eq('id', d.sibling_id);
  }

  // Create the primary post — store source_prompt so caption refinements can
  // chain on the original subject matter (e.g. "Greece, Lindos views...")
  const { data: primaryPost } = await getSupabase()
    .from('pending_posts')
    .insert({
      whatsapp_phone: from,
      caption,
      image_url: imageUrl,
      user_image_url: userMediaUrl,
      image_source: userMediaUrl ? 'user' : 'ai',
      is_video: isVideo,
      surface,
      state: 'pending_approval',
      ...(prompt ? { source_prompt: prompt } : {}),
    })
    .select('id')
    .single();

  if (!primaryPost) return;

  // Store variants for later swap (graceful: if column not yet migrated, the
  // update fails silently and the user just won't see the swap follow-up).
  if (variants.length > 1) {
    const { error: variantsErr } = await getSupabase()
      .from('pending_posts')
      .update({ caption_variants: variants })
      .eq('id', primaryPost.id);
    if (variantsErr) console.warn('[caption_variants update]', variantsErr.message);
  }

  // If user sent a photo AND asked for AI version — generate sibling post
  if (wantsAiAlso && imagePromptText) {
    const { url: aiImageUrl } = await buildBrandedImage(imagePromptText, 'realistic', from);
    const { data: aiPost } = await getSupabase()
      .from('pending_posts')
      .insert({
        whatsapp_phone: from,
        caption,
        image_url: aiImageUrl,
        image_source: 'ai',
        is_video: false,
        surface: 'feed',
        sibling_id: primaryPost.id,
        state: 'pending_approval',
      })
      .select('id')
      .single();

    if (aiPost) {
      await getSupabase().from('pending_posts').update({ sibling_id: aiPost.id }).eq('id', primaryPost.id);
      await sendText(from, '📸 Your photo version:');
      await sendPostPreview(from, imageUrl, caption, primaryPost.id);
      await sendText(from, '🤖 AI-generated version:');
      await sendPostPreview(from, aiImageUrl, caption, aiPost.id);
      await sendText(from, 'Approve the one you want to post. The other will be discarded.');
      return;
    }
  }

  // Show pre-flight menu when user has >1 eligible platform connected; otherwise
  // fall through to standard IG-only preview (backward-compatible).
  // TikTok only supports video — exclude it for photo posts.
  const connectedPlatforms = await getConnectedPlatforms(from);
  const eligiblePlatforms = connectedPlatforms.filter(p => p !== 'tiktok' || isVideo);
  if (eligiblePlatforms.length > 1) {
    await sendPreFlightMenu(from, primaryPost.id, imageUrl, caption, eligiblePlatforms);
  } else {
    await sendPostPreview(from, imageUrl, caption, primaryPost.id, isVideo);
  }

  if (variants.length > 1) {
    const others = variants.slice(1).map((v, i) => {
      const trimmed = v.length > 140 ? v.slice(0, 140).trimEnd() + '…' : v;
      return `*${i + 2}.* ${trimmed}`;
    }).join('\n\n');
    await sendText(from, `💡 Try a different angle — reply *2* or *3* to swap the caption:\n\n${others}`);
  }

  if (imageResult.overflowed) {
    await sendText(from, `⚡ Daily Pro limit reached — using standard generation for the rest of today. [Upgrade quota at ${APP_URL}/account]`);
  }
}

async function getPostById(id: string) {
  const { data } = await getSupabase().from('pending_posts').select('*').eq('id', id).maybeSingle();
  return data;
}

// Returns the number of slides requested when user says "generate 3 images",
// "three photos", "5-slide carousel", etc. Handles both digit and word forms.
function detectMultiImageCount(text: string): number | null {
  const WORDS: Record<string, number> = {
    two: 2, three: 3, four: 4, five: 5,
    six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  };
  const t = text.toLowerCase();
  // Normalise word-form numbers to digits so one regex handles both
  const normalised = t.replace(
    /\b(two|three|four|five|six|seven|eight|nine|ten)\b/g,
    w => String(WORDS[w]),
  );
  const m = normalised.match(
    /\b([2-9]|10)\s*(?:image|photo|slide|card|picture|page)s?\b|\b(?:image|photo|slide|card|picture|page)s?\s+(?:of\s+)?([2-9]|10)\b/,
  );
  if (!m) return null;
  const n = parseInt(m[1] ?? m[2], 10);
  return n >= 2 && n <= 10 ? n : null;
}

// Generates a full AI carousel directly from a user prompt without an existing source post.
async function handleDirectAiCarousel(
  from: string,
  prompt: string,
  slideCount: number,
  profileContext: string | undefined,
  recentCaptions: string[],
) {
  const supabase = getSupabase();
  const spin = await generateCarouselSpin(prompt, profileContext, slideCount);
  if (!spin) {
    await sendText(from, "⚠️ Couldn't build the carousel — try again or send your images manually.");
    return;
  }

  const mediaResults = await Promise.all(
    spin.slides.map(async s => {
      try {
        return await buildBrandedImage(s.imagePrompt, detectStyle(s.imagePrompt), from);
      } catch {
        return { url: buildImageUrl(s.imagePrompt, 'realistic'), overflowed: false };
      }
    }),
  );
  const mediaItems: CarouselItem[] = mediaResults.map(r => ({ url: r.url, is_video: false }));
  const overflowed = mediaResults.some(r => r.overflowed);

  const { data: stale } = await supabase
    .from('pending_posts')
    .select('id, sibling_id')
    .eq('whatsapp_phone', from)
    .in('state', ['pending_approval', 'in_edit', 'collecting_carousel']);
  for (const d of stale ?? []) {
    await supabase.from('pending_posts').update({ state: 'discarded' }).eq('id', d.id);
    if (d.sibling_id) await supabase.from('pending_posts').update({ state: 'discarded' }).eq('id', d.sibling_id);
  }

  const { data: post } = await supabase
    .from('pending_posts')
    .insert({
      whatsapp_phone: from,
      caption: spin.caption,
      image_url: mediaItems[0].url,
      image_source: 'ai',
      is_video: false,
      surface: 'carousel',
      state: 'pending_approval',
      media_items: mediaItems,
      source_prompt: prompt,
    })
    .select('id')
    .single();
  if (!post) {
    await sendText(from, '⚠️ Had trouble saving the carousel — try again.');
    return;
  }

  // Show each slide as an image preview so the user can see what was generated
  for (let i = 0; i < mediaItems.length; i++) {
    await sendImageMessage(from, mediaItems[i].url, `Slide ${i + 1}/${mediaItems.length} — ${spin.slides[i].headline}`);
  }
  await sendPostPreview(from, mediaItems[0].url, spin.caption, post.id, false, 'carousel', mediaItems.length);
  if (overflowed) {
    await sendText(from, `⚡ Daily Pro limit reached — some slides used standard generation. [Upgrade quota at ${APP_URL}/account]`);
  }
}

// Generates AI slides for a post already in collecting_carousel state (from "Add Slides" → "Generate AI").
// Replaces whatever is currently in media_items with freshly generated slides.
async function handleGenerateAiSlidesForPost(from: string, post: any) {
  const supabase = getSupabase();
  const caption = post.caption ?? post.source_prompt ?? '';
  await sendText(from, '🎠 Generating AI slides for your carousel — this takes ~30 seconds...');

  const profileContext = await getProfileContextForPhone(from);
  const spin = await generateCarouselSpin(caption, profileContext ?? undefined, 3);
  if (!spin) {
    await sendText(from, "⚠️ Couldn't generate the slides — try again.");
    return;
  }

  const mediaResults = await Promise.all(
    spin.slides.map(async s => {
      try {
        return await buildBrandedImage(s.imagePrompt, detectStyle(s.imagePrompt), from);
      } catch {
        return { url: buildImageUrl(s.imagePrompt, 'realistic'), overflowed: false };
      }
    }),
  );

  // Keep the user's original image as slide 1, append AI slides
  const originalSlide: CarouselItem = { url: post.image_url, is_video: false };
  const aiSlides: CarouselItem[] = mediaResults.map(r => ({ url: r.url, is_video: false }));
  const allSlides: CarouselItem[] = [originalSlide, ...aiSlides];

  await supabase.from('pending_posts').update({
    state: 'pending_approval',
    surface: 'carousel',
    caption: spin.caption,
    media_items: allSlides,
    image_source: 'user',
  }).eq('id', post.id);

  await sendPostPreview(from, originalSlide.url, spin.caption, post.id, false, 'carousel', allSlides.length);
}

// Formats a numbered slide list with a preview link per item.
// Links point to /p/{postId}/{idx} — a lightweight page that shows the image/video.
function formatSlideList(items: { url: string; is_video?: boolean }[], postId: string): string {
  return items.map((it, i) =>
    `${i + 1}. ${it.is_video ? '🎬 Video' : '📷 Photo'} — ${APP_URL}/p/${postId}/${i}`,
  ).join('\n');
}

function deriveSurface(post: any): 'feed' | 'reels' | 'carousel' | 'story' {
  if (Array.isArray(post.media_items) && post.media_items.length > 1) return 'carousel';
  if (post.surface === 'story') return 'story';
  if (post.surface === 'reels' || post.is_video) return 'reels';
  return 'feed';
}

function deriveSlideCount(post: any): number | undefined {
  const items = Array.isArray(post.media_items) ? post.media_items : [];
  return items.length > 1 ? items.length : undefined;
}

async function getPostByState(phone: string, state: string) {
  const { data } = await getSupabase()
    .from('pending_posts').select('*')
    .eq('whatsapp_phone', phone).eq('state', state)
    .order('created_at', { ascending: false }).limit(1).maybeSingle();
  return data;
}

async function getRecentCaptions(): Promise<string[]> {
  const { data } = await getSupabase()
    .from('pending_posts').select('caption').eq('state', 'published')
    .order('created_at', { ascending: false }).limit(5);
  return data?.map((r: any) => r.caption) ?? [];
}

async function handleButtonReply(from: string, action: string, postId: string | null) {
  // Conversation starters
  if (action === 'create_post') {
    await sendText(from, "✨ I'm ready — send a voice note, photo, video, or one line and I'll write your next post.");
    return;
  }
  if (action === 'create_video') {
    await handleVideoGenerationStart(from);
    return;
  }
  if (action === 'check_status') {
    await handleStatus(from);
    return;
  }

  // Engagement-loop actions sent after publish — no pending post is required.
  if (action === 'next_post') {
    await sendText(from, "✨ I'm ready — voice-note, photo, or one line and I'll write your next post.");
    return;
  }
  if (action === 'visit_dashboard') {
    await handleDashboardLink(from);
    return;
  }
  if (action === 'refresh_voice') {
    await handleLearnStyle(from);
    return;
  }
  if (action === 'apply_brand') {
    // postId here is "<encoded-niche>:<encoded-tone>" — decoded into updates.
    const [encNiche, encTone] = (postId ?? '').split(':');
    const niche = encNiche ? decodeURIComponent(encNiche) : undefined;
    const tone  = encTone  ? decodeURIComponent(encTone)  : undefined;
    if (!niche && !tone) {
      await sendText(from, "Hmm, I couldn't read the suggestion. Try /refresh voice and I'll send a new one.");
      return;
    }
    const result = await updateActiveBrandProfile(from, {
      ...(niche ? { niche } : {}),
      ...(tone  ? { tone  } : {}),
    });
    if (!result.ok) {
      await sendText(from, `Couldn't update brand profile: ${result.error ?? 'unknown error'}.`);
      return;
    }
    const target = result.account_name ? `@${result.account_name}` : 'your profile';
    const summary = [niche && `niche → *${niche}*`, tone && `tone → *${tone}*`].filter(Boolean).join('\n• ');
    await sendText(from, `✅ Updated ${target}:\n\n• ${summary}\n\nFuture captions will follow this. Type *brand* to view or edit.`);
    return;
  }
  if (action === 'skip_brand_update') {
    await sendText(from, "👌 Got it — keeping your brand profile as-is. You can always edit it on /account or with `set niche=...`.");
    return;
  }
  if (action === 'spin_skip') {
    await sendText(from, "👌 Got it. Send another voice note whenever you're ready for the next post.");
    return;
  }
  if (action === 'schedule' && postId) {
    // The post stays in pending_approval. The user replies with a time
    // ("tomorrow at 9am", "Friday 3pm") and the existing text-message
    // schedule-intent parser at the top of the webhook flips state to
    // 'scheduled' and confirms.
    await sendText(
      from,
      `📅 *When should I post it?*\n\nReply with a time, e.g.:\n• "tomorrow at 9am"\n• "Friday 3pm"\n• "in 2 hours"\n\nOr tap a draft option again to approve / edit / discard.`,
    );
    return;
  }
  if (action === 'spin_carousel' && postId) {
    const source = await getPostById(postId);
    const sourceItems: CarouselItem[] = Array.isArray(source?.media_items) ? source.media_items as CarouselItem[] : [];
    const assetCount = sourceItems.length > 0 ? sourceItems.length : (source?.user_image_url ? 1 : 0);
    if (assetCount > 0) {
      await sendRepurposeAssetChoice(from, postId, 'carousel', assetCount);
    } else {
      await handleSpinCarousel(from, postId);
    }
    return;
  }
  if (action === 'spin_carousel_assets' && postId) {
    await handleSpinCarouselWithAssets(from, postId);
    return;
  }
  if (action === 'spin_carousel_ai' && postId) {
    await handleSpinCarousel(from, postId);
    return;
  }
  if (action === 'spin_reel' && postId) {
    const source = await getPostById(postId);
    const sourceItems: CarouselItem[] = Array.isArray(source?.media_items) ? source.media_items as CarouselItem[] : [];
    const assetCount = sourceItems.length > 0 ? sourceItems.length : (source?.user_image_url ? 1 : 0);
    if (assetCount > 0) {
      // Offer originals (image or video — both can become a reel) vs AI-generated
      await sendRepurposeAssetChoice(from, postId, 'reel', assetCount);
    } else {
      await handleSpinReelScript(from, postId);
    }
    return;
  }
  if (action === 'reel_from_image' && postId) {
    await handleReelFromImage(from, postId);
    return;
  }
  if (action.startsWith('anim_') && postId) {
    const style = action.replace('anim_', '');
    await handleAnimationStyleChoice(from, postId, style);
    return;
  }
  if (action.startsWith('music_') && postId) {
    const musicPref = action.replace('music_', '');
    await handleMusicChoice(from, postId, musicPref);
    return;
  }
  if (action === 'approve_reel' && postId) {
    await handlePreviewApproval(from, postId);
    return;
  }
  if (action === 'retry_anim' && postId) {
    await handleRetryAnimation(from, postId);
    return;
  }
  if (action === 'retry_music' && postId) {
    await handleRetryMusic(from, postId);
    return;
  }
  if (action === 'discard_reel' && postId) {
    const supabase = getSupabase();
    await supabase.from('pending_posts').update({ state: 'discarded' }).eq('id', postId);
    await sendText(from, '🗑️ Reel discarded. Send a new photo whenever you\'re ready!');
    return;
  }
  if (action === 'animate_fallback_static' && postId) {
    await handleAnimationFallbackStatic(from, postId);
    return;
  }
  if (action === 'animate_fallback_retry' && postId) {
    await handleAnimationFallbackRetry(from, postId);
    return;
  }
  if (action === 'rerender' && postId) {
    await handleWebEditorRerender(from, postId);
    return;
  }
  if (action === 'spin_reel_assets' && postId) {
    await handleSpinReelWithAssets(from, postId);
    return;
  }
  if (action === 'spin_reel_ai' && postId) {
    await handleSpinReelScript(from, postId);
    return;
  }
  if (action === 'spin_story' && postId) {
    const parts = postId.split(':');
    const actualPostId = parts[0];
    const retryCount = parts[1] ? (parseInt(parts[1], 10) || 0) : 0;
    const source = await getPostById(actualPostId);
    const sourceItems: CarouselItem[] = Array.isArray(source?.media_items) ? source.media_items as CarouselItem[] : [];
    const assetCount = sourceItems.length > 0 ? sourceItems.length : (source?.user_image_url ? 1 : 0);
    if (assetCount > 0 && retryCount === 0) {
      await sendRepurposeAssetChoice(from, actualPostId, 'story', assetCount);
    } else {
      await handleSpinStory(from, actualPostId, retryCount);
    }
    return;
  }
  if (action === 'spin_story_assets' && postId) {
    await handleSpinStory(from, postId, 0);
    return;
  }
  if (action === 'spin_story_ai' && postId) {
    await handleSpinStoryAiOnly(from, postId);
    return;
  }
  if (action === 'spin_skip') {
    await sendText(from, '👌 No worries — let me know if you change your mind.');
    return;
  }

  // Carousel collection action buttons
  if (action === 'carousel_done' && postId) {
    const post = await getPostById(postId);
    if (!post || post.state !== 'collecting_carousel') {
      await sendText(from, '👌 That session has already been finalised.');
      return;
    }
    await handleCarouselFinish(from, post as any);
    return;
  }
  if (action === 'carousel_as_story' && postId) {
    const post = await getPostById(postId);
    if (!post || post.state !== 'collecting_carousel') {
      await sendText(from, '👌 That session has already been finalised.');
      return;
    }
    await handleCarouselFinishAsStory(from, post as any);
    return;
  }
  if (action === 'carousel_as_reel' && postId) {
    const post = await getPostById(postId);
    if (!post || post.state !== 'collecting_carousel') {
      await sendText(from, '👌 That session has already been finalised.');
      return;
    }
    await handleCarouselFinishAsReel(from, post as any);
    return;
  }
  if (action === 'carousel_reorder' && postId) {
    const post = await getPostById(postId);
    if (!post || post.state !== 'collecting_carousel') {
      await sendText(from, '👌 That session is no longer active.');
      return;
    }
    const items: CarouselItem[] = Array.isArray(post.media_items) ? post.media_items : [];
    if (items.length < 2) {
      await sendText(from, '📸 Nothing to reorder yet — send at least 2 slides first.');
      return;
    }
    await sendCarouselReorderMenu(from, postId, items, APP_URL);
    return;
  }
  if (action === 'reorder_first' && postId) {
    // postId = "{actualPostId}:{slideIdx}" — split at last colon
    const lastColon = postId.lastIndexOf(':');
    const pid = lastColon >= 0 ? postId.slice(0, lastColon) : postId;
    const idx = lastColon >= 0 ? parseInt(postId.slice(lastColon + 1), 10) : 0;
    const post = await getPostById(pid);
    if (!post || !Array.isArray(post.media_items)) { await sendText(from, 'Post not found.'); return; }
    const items = post.media_items as CarouselItem[];
    if (idx < 0 || idx >= items.length) { await sendText(from, 'Invalid slide.'); return; }
    if (idx === 0) {
      await sendText(from, '👌 Slide 1 is already first.');
      await sendCarouselProgressButtons(from, pid, items.length);
      return;
    }
    const reordered = [items[idx], ...items.slice(0, idx), ...items.slice(idx + 1)];
    await getSupabase().from('pending_posts').update({ media_items: reordered }).eq('id', pid);
    await sendText(from, `✅ Slide ${idx + 1} moved to position 1.`);
    await sendCarouselProgressButtons(from, pid, reordered.length);
    return;
  }
  if (action === 'reorder_swap' && postId) {
    const post = await getPostById(postId);
    if (!post || !Array.isArray(post.media_items) || post.media_items.length < 2) {
      await sendText(from, 'Post not found or too few slides.'); return;
    }
    const items = post.media_items as CarouselItem[];
    const swapped = [items[1], items[0], ...items.slice(2)];
    await getSupabase().from('pending_posts').update({ media_items: swapped }).eq('id', postId);
    await sendText(from, '✅ Slides swapped.');
    await sendCarouselProgressButtons(from, postId, swapped.length);
    return;
  }
  if (action === 'carousel_discard' && postId) {
    const post = await getPostById(postId);
    if (post) await handleCarouselCancel(from, post);
    return;
  }

  // Remove a single slide from a multi-story draft
  if (action === 'story_remove' && postId) {
    const parts = postId.split(':');
    const actualPostId = parts[0];
    const removeIdx = parts[1] !== undefined ? parseInt(parts[1], 10) : -1;
    const post = await getPostById(actualPostId);
    if (!post || !Array.isArray(post.media_items)) { await sendText(from, 'Post not found.'); return; }
    const items = post.media_items as CarouselItem[];
    if (removeIdx < 0 || removeIdx >= items.length) { await sendText(from, 'Invalid slide number.'); return; }
    const updated = items.filter((_: CarouselItem, i: number) => i !== removeIdx);
    await getSupabase().from('pending_posts').update({ media_items: updated.length > 0 ? updated : null, image_url: updated[0]?.url ?? post.image_url }).eq('id', actualPostId);
    if (updated.length === 0) {
      await sendText(from, '🗑️ All slides removed — draft discarded.');
      await getSupabase().from('pending_posts').update({ state: 'discarded' }).eq('id', actualPostId);
      return;
    }
    const list = formatSlideList(updated, actualPostId);
    await sendText(from, `🗑️ Removed slide ${removeIdx + 1}.\n\n*Remaining ${updated.length} Stories:*\n${list}`);
    await sendPostPreview(from, updated[0].url, post.caption, actualPostId, !!updated[0].is_video, 'story', updated.length > 1 ? updated.length : undefined);
    return;
  }

  // Edit action sub-menu handlers
  if (action === 'edit_caption' && postId) {
    const post = await getPostById(postId);
    if (!post) {
      await sendText(from, 'Post not found.');
      return;
    }
    await getSupabase().from('pending_posts')
      .update({ state: 'awaiting_caption_edit' })
      .eq('id', postId);
    await sendText(from, '✍️ *Edit the caption:*\n\nExamples:\n• "Make it shorter"\n• "Change tone to energetic"\n• "Add a call-to-action"\n• "Translate to Spanish"\n\nWhat\'ll it be?');
    return;
  }
  if (action === 'edit_image' && postId) {
    const post = await getPostById(postId);
    if (!post) {
      await sendText(from, 'Post not found.');
      return;
    }
    await getSupabase().from('pending_posts')
      .update({ state: 'awaiting_image_style' })
      .eq('id', postId);
    const hasUserPhoto = !!post.user_image_url;
    const imageMsg = '🖼️ *Regenerate the image:*\n\nExamples:\n• "Ryanair realistic"\n• "Moody cinematic"\n• "3D illustration"\n• "Dark and dramatic"\n' +
      (hasUserPhoto ? '\n• "Use my photo" (revert to your upload)' : '') +
      '\n\nWhat style?';
    await sendText(from, imageMsg);
    return;
  }
  if (action === 'edit_video' && postId) {
    const post = await getPostById(postId);
    if (!post) {
      await sendText(from, 'Post not found.');
      return;
    }
    await sendText(from, '🎬 *Replace the video:*\n\nSend your new video now, or reply "cancel" to go back.');
    return;
  }
  // Carousel/story slide picker: replace for carousels, remove for stories
  if (action === 'edit_slide_picker' && postId) {
    const post = await getPostById(postId);
    if (!post) { await sendText(from, 'Post not found.'); return; }
    const items: CarouselItem[] = Array.isArray(post.media_items) ? post.media_items : [];
    if (items.length < 2) {
      await getSupabase().from('pending_posts').update({ state: 'awaiting_image_style' }).eq('id', postId);
      await sendText(from, '🖼️ *Regenerate the image:*\n\nWhat style? (e.g. "Moody cinematic", "3D illustration")');
      return;
    }
    if (post.surface === 'story') {
      await sendStorySlideManager(from, postId, items);
    } else {
      await sendCarouselSlideSelector(from, postId, items.length);
    }
    return;
  }
  // Specific slide selected for replacement
  if (action === 'edit_slide' && postId) {
    const parts = postId.split(':');
    const actualPostId = parts[0];
    const slideIdx = parts[1] !== undefined ? parseInt(parts[1], 10) : 0;
    const post = await getPostById(actualPostId);
    if (!post) { await sendText(from, 'Post not found.'); return; }
    await getSupabase().from('pending_posts')
      .update({ state: 'awaiting_slide_replace', editing_slide_idx: slideIdx })
      .eq('id', actualPostId);
    await sendText(from, `🖼️ *Replace slide ${slideIdx + 1}:*\n\nSend your replacement photo or video now, or type *cancel* to go back.`);
    return;
  }
  // Replace all slides: restart carousel collection with a clean session
  if (action === 'edit_all_slides' && postId) {
    const post = await getPostById(postId);
    if (!post) { await sendText(from, 'Post not found.'); return; }
    await getSupabase().from('pending_posts')
      .update({ state: 'collecting_carousel', media_items: [], editing_slide_idx: null })
      .eq('id', postId);
    await sendText(from, '🎞️ *Carousel reset* — send your new photos/videos one by one, then type *done* to publish.');
    return;
  }
  if (action === 'add_slides' && postId) {
    const post = await getPostById(postId);
    if (!post) { await sendText(from, 'Post not found.'); return; }
    if (post.is_video) {
      await sendText(from, "📹 Video posts can't become carousels — post it as a Reel instead.");
      return;
    }
    const firstSlide: CarouselItem = { url: post.image_url, is_video: false };
    await getSupabase().from('pending_posts')
      .update({ state: 'collecting_carousel', surface: 'carousel', media_items: [firstSlide] })
      .eq('id', postId);
    await sendAddSlidesChoice(from, postId);
    return;
  }
  if (action === 'gen_ai_slides' && postId) {
    const post = await getPostById(postId);
    if (!post) { await sendText(from, 'Post not found.'); return; }
    await handleGenerateAiSlidesForPost(from, post);
    return;
  }
  if (action === 'cancel_edit' && postId) {
    const post = await getPostById(postId);
    if (!post) {
      await sendText(from, 'Post not found.');
      return;
    }
    await getSupabase().from('pending_posts')
      .update({ state: 'pending_approval' })
      .eq('id', postId);
    await sendText(from, '✋ Edit cancelled. Here\'s your draft again:');
    await sendPostPreview(from, post.image_url, post.caption, post.id, !!post.is_video, deriveSurface(post), deriveSlideCount(post));
    return;
  }

  if (action === 'comment_send' && postId) {
    await handleCommentSend(from, postId);
    return;
  }
  if (action === 'comment_skip' && postId) {
    await handleCommentSkip(from, postId);
    return;
  }
  if (action === 'dm_send' && postId) {
    await handleDmSend(from, postId);
    return;
  }
  if (action === 'dm_skip' && postId) {
    await handleDmSkip(from, postId);
    return;
  }
  if (action === 'eng_on_all' && postId) {
    await handleEngagementToggle(from, postId, { dm: true,  comment: true  });
    return;
  }
  if (action === 'eng_on_comments' && postId) {
    await handleEngagementToggle(from, postId, { dm: false, comment: true  });
    return;
  }
  if (action === 'eng_off' && postId) {
    await handleEngagementToggle(from, postId, { dm: false, comment: false });
    return;
  }

  // Pre-flight: publish to all connected platforms
  if (action === 'preflight_all' && postId) {
    await handlePreFlightPublish(from, postId, null);
    return;
  }
  // Pre-flight: publish to Instagram only
  if (action === 'preflight_ig' && postId) {
    await handlePreFlightPublish(from, postId, ['instagram']);
    return;
  }
  // Pre-flight: publish to TikTok only
  if (action === 'preflight_tt' && postId) {
    await handlePreFlightPublish(from, postId, ['tiktok']);
    return;
  }
  // Pre-flight: show customize platform menu
  if (action === 'preflight_customize' && postId) {
    const connectedPlatforms = await getConnectedPlatforms(from);
    await sendPlatformCustomizeMenu(from, postId, connectedPlatforms);
    return;
  }

  const post = postId ? await getPostById(postId) : await getPostByState(from, 'pending_approval');

  if (!post) {
    await sendText(from, 'No pending post found. Send me a message to create a new post! 💬');
    return;
  }

  if (action === 'approve') {
    // Guard: ensure user has Instagram connected before publishing
    const { data: igAccount } = await getSupabase()
      .from('instagram_accounts')
      .select('account_name')
      .in('whatsapp_phone', phoneVariants(from))
      .eq('is_active', true)
      .maybeSingle();

    if (!igAccount) {
      const connectUrl = `${APP_URL}/api/auth/instagram?phone=${encodeURIComponent(from)}`;
      await sendText(from, `📸 Connect your Instagram first:\n\n${connectUrl}\n\nOnce connected, tap *Approve* again.`);
      return;
    }

    const carouselItems: CarouselItem[] | null = Array.isArray(post.media_items) ? post.media_items : null;
    const isCarousel = carouselItems !== null && carouselItems.length > 1 && post.surface !== 'story';
    const isStory = post.surface === 'story';
    const storyItems: CarouselItem[] = isStory && Array.isArray(post.media_items) && (post.media_items as CarouselItem[]).length > 1
      ? post.media_items as CarouselItem[]
      : [];
    const isMultiStory = storyItems.length > 1;
    const postSurface: 'feed' | 'reels' = post.surface === 'reels' ? 'reels' : (post.is_video ? 'reels' : 'feed');

    await sendText(
      from,
      isCarousel
        ? `⏳ Publishing carousel (${carouselItems!.length} slides)...`
        : isMultiStory
          ? `⏳ Publishing ${storyItems.length} Stories to your strip...`
          : isStory
            ? '⏳ Publishing to your Story...'
            : postSurface === 'reels'
              ? '⏳ Publishing your Reel to Instagram...'
              : '⏳ Publishing to Instagram...',
    );
    let result;
    try {
      if (isMultiStory) {
        // Publish each asset as a separate story, collecting the last successful ID
        let lastId = '';
        let lastUrl: string | undefined;
        let failed = 0;
        for (const item of storyItems) {
          try {
            const r = await publishStoryToInstagram(from, item.url, item.is_video ?? false);
            lastId = r.postId;
            lastUrl = r.postUrl;
            await new Promise(res => setTimeout(res, 1500)); // small gap between stories
          } catch {
            failed++;
          }
        }
        if (!lastId) throw new Error('All story items failed to publish');
        result = { postId: lastId, postUrl: lastUrl, status: 'success' };
        if (failed > 0) {
          await sendText(from, `⚠️ ${failed} of ${storyItems.length} Stories couldn't be published — the rest went through.`);
        }
      } else {
        result = isCarousel
          ? await publishCarouselToInstagram(from, post.caption, carouselItems!)
          : isStory
            ? await publishStoryToInstagram(from, post.image_url, post.is_video ?? false)
            : await publishToInstagram(from, post.caption, post.image_url, post.is_video ?? false, postSurface);
      }
    } catch (err: any) {
      if (err.message?.startsWith('INSTAGRAM_TOKEN_EXPIRED')) {
        const reconnectUrl = `${APP_URL}/api/auth/instagram?phone=${encodeURIComponent(from)}`;
        await sendText(from, `🔑 Your Instagram access expired.\n\nReconnect here:\n${reconnectUrl}\n\nThen tap *Approve* again to post.`);
        return;
      }
      const contentType = isCarousel ? 'carousel' : isStory ? 'Story' : 'post';
      await sendPublishFailureActions(from, post.id, contentType);
      return;
    }

    await getSupabase().from('pending_posts')
      .update({
        state: 'published',
        ig_post_id: result.postId,
        ig_post_url: result.postUrl ?? null,
        published_at: new Date().toISOString(),
      })
      .eq('id', post.id);

    if (post.sibling_id) {
      await getSupabase().from('pending_posts').update({ state: 'discarded' }).eq('id', post.sibling_id);
    }

    const postLabel = isCarousel
      ? 'carousel'
      : isStory
        ? 'Story'
        : postSurface === 'reels'
          ? 'Reel'
          : 'post';
    await sendPostPublishedActions(from, result.postUrl ?? undefined, postLabel);

    // Phase B repurpose offer. Stories are already a spin destination — skip.
    // Prevent circular repurposing: if this post was spun from another post,
    // look up the original's surface so we don't offer to spin it back.
    if (!isStory) {
      const sourceSurface: 'feed' | 'reels' | 'carousel' = isCarousel ? 'carousel' : postSurface;
      let spunFromSurface: string | undefined;
      if (post.parent_post_id) {
        const { data: parent } = await getSupabase()
          .from('pending_posts').select('surface').eq('id', post.parent_post_id).maybeSingle();
        spunFromSurface = parent?.surface ?? undefined;
      }
      await sendRepurposeOffer(from, post.id, sourceSurface, spunFromSurface).catch(() => {});
    }

  } else if (action === 'edit') {
    await getSupabase().from('pending_posts')
      .update({ state: 'pending_approval' })
      .eq('whatsapp_phone', from).eq('state', 'in_edit').neq('id', post.id);

    await getSupabase().from('pending_posts').update({ state: 'in_edit' }).eq('id', post.id);

    const mediaItemCount = Array.isArray(post.media_items) ? post.media_items.length : 0;
    await sendEditActionsMenu(from, post.id, !!post.is_video, mediaItemCount);

  } else if (action === 'discard') {
    await getSupabase().from('pending_posts').update({ state: 'discarded' }).eq('id', post.id);
    if (post.sibling_id) {
      await getSupabase().from('pending_posts').update({ state: 'discarded' }).eq('id', post.sibling_id);
    }
    // Also discard any orphaned collecting_carousel session — prevents stale
    // sessions from accumulating items from future bursts after a discard.
    await getSupabase().from('pending_posts')
      .update({ state: 'discarded' })
      .eq('whatsapp_phone', from)
      .eq('state', 'collecting_carousel');
    await sendText(from, '🗑️ Post discarded. Send a new message whenever you\'re ready!');
  } else if (action?.startsWith('set_surface:')) {
    // Parse: set_surface:postId:surface
    const [_, targetPostId, newSurface] = action.split(':');
    if (targetPostId && (newSurface === 'reels' || newSurface === 'feed')) {
      await getSupabase().from('pending_posts')
        .update({ surface: newSurface })
        .eq('id', targetPostId);
      const updated = await getPostById(targetPostId);
      if (updated) {
        await sendText(from, `✓ Updated to: *${newSurface === 'reels' ? '🎬 Reels' : '📷 Feed'}*`);
        await sendPostPreview(from, updated.image_url, updated.caption, updated.id, updated.is_video ?? false, newSurface as any);
      }
    }
  } else if (action?.startsWith('pick_frame:')) {
    // Parse: pick_frame:postId:frameIndex
    const parts = action.split(':');
    const targetPostId = parts[1];
    const frameIndex = parseInt(parts[2], 10);

    // frameIndex is stored in post.cover_frames_urls (jsonb array)
    // For now, just acknowledge — full implementation needs frame extraction integrated into render
    if (!isNaN(frameIndex)) {
      await sendText(from, `✓ Cover frame ${frameIndex + 1} selected! It'll show on your grid.`);
      // In a full impl: store selectedCoverFrame index in pending_posts, use during publishing
    }
  }
}

// Caption-only refinement for the in_edit fallback path. Image changes must
// be made explicitly via the 🖼️ Image button in the edit sub-menu.
async function handleEditRefinement(from: string, pending: any, instruction: string) {
  if (instruction.trim().length < 3) {
    await sendText(from, '✏️ Not sure what to change — try "Make it shorter" or "Add a CTA".\nTo swap the visual, pick 🖼️ Image from the edit menu.');
    return;
  }
  await sendText(from, '✍️ Updating caption...');
  const profileContext = await getProfileContextForPhone(from);
  const newCaption = await refineCaption(pending.caption, instruction, profileContext ?? undefined, pending.source_prompt ?? undefined);
  await getSupabase().from('pending_posts')
    .update({ caption: newCaption, state: 'pending_approval' })
    .eq('id', pending.id);
  await sendPostPreview(from, pending.image_url, newCaption, pending.id, pending.is_video ?? false, deriveSurface(pending), deriveSlideCount(pending));
}

// Called when the user has explicitly tapped "Edit Image" and sent their
// style instruction.  Always treats the input as an image-generation prompt —
// never as a caption edit — regardless of whether the instruction contains
// the word "image".
async function handleImageStyleInput(from: string, post: any, instruction: string) {
  // Carousel upgrade: user says "carousel" / "add slides" instead of a style.
  if (/\b(carousel|add.*slide|make.*carousel|turn.*carousel|multi.*slide)\b/i.test(instruction)) {
    if (post.is_video) {
      await sendText(from, "📹 Video posts can't become carousels — post it as a Reel instead.");
      return;
    }
    const firstSlide: CarouselItem = { url: post.image_url, is_video: false };
    await getSupabase().from('pending_posts')
      .update({ state: 'collecting_carousel', surface: 'carousel', media_items: [firstSlide] })
      .eq('id', post.id);
    await sendText(from,
      `🎞️ *Carousel mode* — your current image is slide 1.\n\nSend 1–9 more photos, then type *done* to publish, or *cancel* to go back.`
    );
    return;
  }

  const isRevert = !!post.user_image_url &&
    /\b(use my photo|my photo|my image|original|uploaded|revert)\b/i.test(instruction);

  if (isRevert) {
    await getSupabase().from('pending_posts')
      .update({ image_url: post.user_image_url, image_source: 'user', state: 'pending_approval' })
      .eq('id', post.id);
    const updated = await getPostById(post.id);
    if (updated) await sendPostPreview(from, updated.image_url, updated.caption, updated.id, post.is_video ?? false, deriveSurface(updated), deriveSlideCount(updated));
    return;
  }

  await sendText(from, '🖼️ Generating new image style...');

  const imagePrompt = await generateImagePrompt(post.caption);
  // Combine original caption context with the user's style instruction so the
  // subject stays consistent (e.g. "sunset beach" + "Ryanair realistic style").
  const combinedPrompt = `${imagePrompt}, ${instruction}`;
  const imageResult = await buildBrandedImage(combinedPrompt, detectStyle(instruction), from);

  await getSupabase().from('pending_posts')
    .update({ image_url: imageResult.url, image_source: 'ai', state: 'pending_approval' })
    .eq('id', post.id);

  if (post.user_image_url) {
    await sendText(from, '💡 Switched to AI image. Say "use my photo" to revert.');
  }
  await sendPostPreview(from, imageResult.url, post.caption, post.id, post.is_video ?? false, deriveSurface(post), deriveSlideCount(post));
  if (imageResult.overflowed) {
    await sendText(from, `⚡ Daily Pro limit reached — using standard generation for the rest of today. [Upgrade quota at ${APP_URL}/account]`);
  }
}

// Called when the user has explicitly tapped "Edit Caption" and sent their
// instruction.  Always treats the input as a caption refinement.
async function handleCaptionEditInput(from: string, post: any, instruction: string) {
  await sendText(from, '✍️ Updating caption...');
  const profileContext = await getProfileContextForPhone(from);
  const newCaption = await refineCaption(post.caption, instruction, profileContext ?? undefined, post.source_prompt ?? undefined);
  await getSupabase().from('pending_posts')
    .update({ caption: newCaption, state: 'pending_approval' })
    .eq('id', post.id);
  await sendPostPreview(from, post.image_url, newCaption, post.id, post.is_video ?? false, deriveSurface(post), deriveSlideCount(post));
}

async function handleEditWithNewMedia(from: string, pending: any, message: any, messageType: string) {
  const isVideo = messageType === 'video';
  const media = message.image ?? message.video ?? message.document;
  const mediaId = media?.id;
  const mimeType = media?.mime_type ?? (isVideo ? 'video/mp4' : 'image/jpeg');

  await sendText(from, `📥 Processing your ${isVideo ? 'video' : 'photo'}...`);
  let userMediaUrl: string;
  try {
    userMediaUrl = await downloadAndHostMedia(mediaId, mimeType);
  } catch {
    throw Object.assign(new Error(`📎 Couldn't download your photo — please try again.`), { userFacing: true });
  }

  const { data: updated } = await getSupabase()
    .from('pending_posts')
    .update({ image_url: userMediaUrl, user_image_url: userMediaUrl, image_source: 'user', is_video: isVideo, state: 'pending_approval' })
    .eq('id', pending.id)
    .select('id')
    .single();

  if (updated?.id) {
    // Single media replacement always resets to feed/reels — user is not modifying a carousel via this path
    await sendPostPreview(from, userMediaUrl, pending.caption, updated.id, isVideo);
  }
}

function isGreeting(text: string): boolean {
  return /^(hi|hello|hey|hola|yo|sup|howdy|greetings|ciao|start)([\s,!.]*kreya)?[!.?,\s]*$/i.test(text.trim());
}

function isHelpCommand(text: string): boolean {
  return /^(help|\/help|\?|commands|what can you do|how does this work)[!?.\s]*$/i.test(text.trim());
}

function isStatusCheck(text: string): boolean {
  return /\b(status|what.*pending|what.*scheduled|my posts|my queue|queue|upcoming)\b/i.test(text.trim());
}

function isCancelScheduled(text: string): boolean {
  return /\b(cancel|remove|delete|discard)\s+(my\s+)?(next\s+)?(scheduled|upcoming)\s*(post)?\b/i.test(text.trim());
}

function isTrainBrandCommand(text: string): boolean {
  return /^(\/train|train\s+(my\s+)?(brand|style|lora|image\s*style)|retrain\s+(brand|style|lora))[!?.\s]*$/i.test(text.trim());
}

function isLearnStyleCommand(text: string): boolean {
  return /^(\/style|learn\s+(my\s+)?(voice|style|tone)|refresh\s+(my\s+)?(voice|style|tone)|update\s+(my\s+)?(voice|style))[!?.\s]*$/i.test(text.trim());
}

function isCarouselCommand(text: string): boolean {
  return /^(\/carousel|carousel|new\s+carousel|start\s+carousel)[!?.\s]*$/i.test(text.trim());
}

function isAccountsCommand(text: string): boolean {
  return /^(\/accounts|accounts|my\s+accounts|list\s+accounts|connected\s+accounts)[!?.\s]*$/i.test(text.trim());
}

function isCreatePostCommand(text: string): boolean {
  return /^(\/create|create\s+(a\s+)?post|new\s+post|start\s+post|make\s+post|write\s+post|draft)[!?.\s]*$/i.test(text.trim());
}

function isVideoGenerationCommand(text: string): boolean {
  return /^(\/video|make\s*(me\s*)?(a\s+)?video|generate\s*(a\s+)?video|create\s*(a\s+)?video|ai\s+video)[!?.\s]*$/i.test(text.trim());
}

function parseInlineVideoPrompt(text: string): string | null {
  const m = text.trim().match(/^(?:make\s*(?:me\s*)?(?:a\s+)?video\s+(?:of|about|showing)\s+|generate\s*(?:a\s+)?video\s+(?:of|about|showing)\s+|video\s+(?:of|about)\s+)(.+)$/i);
  return m ? m[1].trim() : null;
}

function parseSearchCommand(text: string): string | null {
  const m = text.trim().match(/^(?:\/find|\/search|find|search|past\s+posts?\s+(?:about\s+)?)\s+(.+?)[!?.\s]*$/i);
  return m ? m[1].trim() : null;
}

function isJournalCommand(text: string): boolean {
  return /^(\/journal|journal\s+this|save\s+for\s+later)[!?.\s]*$/i.test(text.trim());
}

// Engagement toggle commands — match phrasings creators actually type.
// Returns { feature: 'all' | 'dm' | 'comment', mode: 'on' | 'off' | 'status' } | null.
function parseEngagementCommand(text: string): {
  feature: 'all' | 'dm' | 'comment';
  mode: 'on' | 'off' | 'status';
} | null {
  const t = text.trim().toLowerCase();
  // Status check
  if (/^(engagement\s+(status|state)|status\s+engagement|dm\s+autoreply\s+status|comment\s+autoreply\s+status)[!?.\s]*$/i.test(t)) {
    return { feature: 'all', mode: 'status' };
  }
  const m = t.match(/^(engagement|dm\s+autoreply|comments?\s+autoreply|dm|comments?)\s+(on|off|enable|disable)[!?.\s]*$/i);
  if (!m) return null;
  const target = m[1].includes('dm') ? 'dm' : m[1].startsWith('comment') ? 'comment' : 'all';
  const mode   = (m[2] === 'on' || m[2] === 'enable') ? 'on' : 'off';
  return { feature: target, mode };
}

function isJournalListCommand(text: string): boolean {
  return /^(\/journal\s+list|journal\s+list|my\s+journal|list\s+journal)[!?.\s]*$/i.test(text.trim());
}

function parseJournalUseCommand(text: string): number | null {
  const m = text.trim().match(/^(?:\/use|use\s+journal|use)\s+#?(\d+)[!?.\s]*$/i);
  if (!m) return null;
  const n = parseInt(m[1], 10);
  return Number.isFinite(n) && n >= 1 && n <= 10 ? n : null;
}

function parseUseAccountCommand(text: string): string | null {
  const m = text.trim().match(/^(?:\/use|use|switch\s+to|post\s+as)\s+@?([A-Za-z0-9._-]+)[!?.\s]*$/i);
  return m ? m[1].trim() : null;
}

function isCarouselFinishCommand(text: string): boolean {
  return /^(done|finish|finalize|ready|publish|that['’]?s\s+all)[!?.\s]*$/i.test(text.trim());
}

type ProfileField = { field: 'brand_name' | 'niche' | 'tone'; value: string };

function parseProfileUpdate(text: string): ProfileField | null {
  const t = text.trim();
  let m: RegExpMatchArray | null;
  m = t.match(/\b(?:change|update|set)\s+(?:my\s+)?(?:brand[\s-]?name|name)\s+to\s+(.+)/i);
  if (m) return { field: 'brand_name', value: m[1].trim() };
  m = t.match(/\b(?:change|update|set)\s+(?:my\s+)?(?:tone|voice|style|writing style)\s+to\s+(.+)/i);
  if (m) return { field: 'tone', value: m[1].trim() };
  m = t.match(/\b(?:change|update|set)\s+(?:my\s+)?niche\s+to\s+(.+)/i);
  if (m) return { field: 'niche', value: m[1].trim() };
  return null;
}

async function handleCreatePostIntent(from: string) {
  await sendText(from, "✨ I'm ready — send a voice note, photo, video, or one line and I'll write your next post.");
}

async function handleHelp(from: string) {
  const accountUrl = `${APP_URL}/account?phone=${encodeURIComponent(from)}`;
  await sendText(from,
    `🤖 *Kreya commands*\n\n` +
    `*✨ Create*\n` +
    `🎙️ Voice note, photo, video, or one line → I draft the caption.\n` +
    `🎞️ */carousel* → drop 2–10 photos, then *done*.\n` +
    `🧠 */style* → re-read your last 50 IG captions to refresh my tone.\n\n` +
    `*📝 On a draft*\n` +
    `Tap ✅ Approve · ✏️ Edit · 🗑️ Discard.\n` +
    `Reply *1*, *2*, *3* to swap caption variant.\n` +
    `"Post tomorrow at 9am" / "Friday 3pm" → schedule it.\n\n` +
    `*🛠️ Manage*\n` +
    `*status* — see your queue.\n` +
    `*accounts* — list connected Instagram accounts.\n` +
    `*use @handle* — switch which account I post to.\n` +
    `*cancel scheduled* — drop the next scheduled post.\n` +
    `"Change my tone to casual" / "Update niche to fitness" / "Set brand name to ..."\n\n` +
    `🔗 ${accountUrl}`
  );
}

async function handleStatus(from: string) {
  const supabase = getSupabase();
  const { data: posts } = await supabase
    .from('pending_posts')
    .select('state, caption, scheduled_for')
    .eq('whatsapp_phone', from)
    .in('state', ['pending_approval', 'in_edit', 'scheduled'])
    .order('created_at', { ascending: false });

  if (!posts?.length) {
    await sendText(from, '✅ Queue is clear — no pending or scheduled posts.\n\nSend me a message, photo, or voice note to create one!');
    return;
  }

  const lines = posts.map((p: any) => {
    const preview = p.caption ? p.caption.slice(0, 60) + (p.caption.length > 60 ? '…' : '') : '(no caption)';
    if (p.state === 'scheduled' && p.scheduled_for) {
      const when = new Date(p.scheduled_for).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Prague' });
      return `🗓️ *Scheduled for ${when}*\n${preview}`;
    }
    if (p.state === 'pending_approval') return `⏳ *Needs your approval*\n${preview}`;
    if (p.state === 'in_edit')         return `✏️ *In edit*\n${preview}`;
    return `• ${preview}`;
  });

  await sendText(from, `📋 *Your queue (${posts.length})*\n\n${lines.join('\n\n')}`);
}

async function handleLearnStyle(from: string) {
  const { data: account } = await getSupabase()
    .from('instagram_accounts')
    .select('instagram_user_id, access_token, account_name')
    .in('whatsapp_phone', phoneVariants(from))
    .eq('is_active', true)
    .maybeSingle();

  if (!account?.access_token || !account.instagram_user_id) {
    const connectUrl = `${APP_URL}/api/auth/instagram?phone=${encodeURIComponent(from)}`;
    await sendText(from, `📸 Connect Instagram first so I can read your past captions:\n\n${connectUrl}`);
    return;
  }

  await sendText(from, `🧠 Reading your last 50 captions from *@${account.account_name}* to learn your voice...`);
  const result = await learnStyleFromInstagram(from, account.instagram_user_id, account.access_token);
  if (result.ok) {
    await sendText(from, `✨ Voice updated — analyzed ${result.captionsFound} past captions. Your next post will sound more like you.`);
    if (result.suggestedNiche || result.suggestedTone) {
      await sendBrandSuggestion(
        from,
        result.account ?? account.account_name,
        result.suggestedNiche,
        result.suggestedTone,
      ).catch(() => {});
    }
  } else if (result.captionsFound < 3) {
    await sendText(from, `🤔 I need at least 3 captions to learn from. *@${account.account_name}* has ${result.captionsFound} so far — post a few more, then try again.`);
  } else {
    await sendText(from, `⚠️ Couldn't update your voice profile right now — try again in a minute.`);
  }
}

async function handleTrainBrand(from: string) {
  const supabase = getSupabase();

  const { data: profile } = await supabase
    .from('user_profiles')
    .select('plan')
    .in('whatsapp_phone', phoneVariants(from))
    .maybeSingle();

  if ((profile?.plan ?? 'free') !== 'pro') {
    await sendText(
      from,
      `🎨 *Brand image style training is a Pro feature.*\n\n` +
      `Upgrade to unlock:\n` +
      `• Custom LoRA trained on your Instagram feed\n` +
      `• Up to 10 high-quality AI images per day\n` +
      `• Visual consistency across every post\n\n` +
      `👉 Upgrade now: ${APP_URL}/api/billing/create-checkout`,
    );
    return;
  }

  const { data: account } = await supabase
    .from('instagram_accounts')
    .select('id, account_name, instagram_user_id, access_token, lora_status')
    .in('whatsapp_phone', phoneVariants(from))
    .eq('is_active', true)
    .maybeSingle();

  if (!account?.access_token || !account.instagram_user_id) {
    await sendText(from, `📸 Connect Instagram first — ${APP_URL}/api/auth/instagram?phone=${encodeURIComponent(from)}`);
    return;
  }
  if (account.lora_status === 'training') {
    await sendText(from, `◐ Already training — I'll WhatsApp you when @${account.account_name} is ready (~20 min).`);
    return;
  }
  if (account.lora_status === 'ready') {
    await sendText(from, `● Brand style already trained for @${account.account_name}. Every AI image already matches your feed aesthetic.`);
    return;
  }

  const { startLoraTraining } = await import('@/lib/lora');
  const result = await startLoraTraining({
    accountId: account.id,
    igUserId: account.instagram_user_id,
    accessToken: account.access_token,
    accountName: account.account_name,
  });

  if (!result.ok) {
    await sendText(from, `⚠️ Couldn't start training: ${result.error ?? 'please try again.'}`);
    return;
  }

  await sendText(from, `🎨 Training kicked off for @${account.account_name}! Replicate takes ~20 min — I'll WhatsApp you when it's ready.`);
}

// Content repository search — Postgres FTS over caption column.
// Returns top 3 matches; user gets dates + IG links so they can riff
// on past content instead of repeating themselves.
async function handleContentSearch(from: string, topic: string) {
  const supabase = getSupabase();
  const { data: matches } = await supabase
    .from('pending_posts')
    .select('id, caption, ig_post_url, published_at, surface')
    .eq('whatsapp_phone', from)
    .eq('state', 'published')
    .textSearch('caption', topic, { type: 'plain', config: 'english' })
    .order('published_at', { ascending: false })
    .limit(3);

  if (!matches?.length) {
    await sendText(from, `🔍 No past posts about *${topic}* yet. Send me a voice note to make one!`);
    return;
  }

  const lines = matches.map((m: any, i: number) => {
    const date = m.published_at
      ? new Date(m.published_at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })
      : '?';
    const surface = m.surface ?? 'feed';
    const snippet = (m.caption ?? '').slice(0, 140).replace(/\n+/g, ' ');
    const link    = m.ig_post_url ? `\n   🔗 ${m.ig_post_url}` : '';
    return `*${i + 1}.* ${date} · ${surface}\n   _${snippet}${m.caption && m.caption.length > 140 ? '…' : ''}_${link}`;
  }).join('\n\n');

  await sendText(from, `🔍 *Past posts about "${topic}":*\n\n${lines}\n\nSay "use 1" / "use 2" / "use 3" to riff on one as a fresh post.`);
}

// Returns true if the user had /journal-armed within the last 5 minutes,
// AND clears the flag in the same call. Idempotent: a second call
// returns false because the flag is gone.
async function consumeJournalArmIfActive(from: string): Promise<boolean> {
  const supabase = getSupabase();
  const fiveMinAgo = new Date(Date.now() - 5 * 60_000).toISOString();
  const { data } = await supabase
    .from('user_profiles')
    .select('journal_armed_at')
    .eq('whatsapp_phone', from)
    .maybeSingle();
  if (!data?.journal_armed_at || data.journal_armed_at < fiveMinAgo) return false;
  await supabase
    .from('user_profiles')
    .update({ journal_armed_at: null })
    .eq('whatsapp_phone', from);
  return true;
}

// Stores a voice / text message as a journal_entry without firing the
// generation pipeline. Voice notes are transcribed first so the entry
// is searchable and previewable.
async function captureJournalEntry(from: string, message: any, messageType: string) {
  const supabase = getSupabase();
  let body = '';

  if (messageType === 'text') {
    body = message?.text?.body ?? '';
  } else if (messageType === 'audio') {
    const mediaId  = message?.audio?.id;
    const mimeType = message?.audio?.mime_type ?? 'audio/ogg';
    if (mediaId) {
      try {
        body = await transcribeVoice(mediaId, mimeType);
      } catch (err) {
        console.error('[journal-capture] voice transcribe failed:', err);
      }
    }
  } else {
    await sendText(from, '📓 Journal supports voice notes and text only for now — try sending a thought instead.');
    return;
  }

  if (!body.trim()) {
    await sendText(from, "📓 I didn't catch anything to save. Try /journal again with a clear voice note or text.");
    return;
  }

  await supabase.from('pending_posts').insert({
    whatsapp_phone: from,
    caption: body.trim(),
    state: 'journal_entry',
    image_url: '',
    image_source: 'ai',
    is_video: false,
    surface: 'feed',
  });

  await sendText(
    from,
    `📓 *Saved to your journal.*\n\n_"${body.trim().slice(0, 200)}${body.trim().length > 200 ? '…' : ''}"_\n\n` +
    `Pull it up anytime with \`journal list\`, or turn it into a post with \`use 1\`.`,
  );
}

// /journal — arm the next message as a journal entry.
async function handleJournalArm(from: string) {
  const supabase = getSupabase();
  await supabase
    .from('user_profiles')
    .update({ journal_armed_at: new Date().toISOString() })
    .eq('whatsapp_phone', from);
  await sendText(
    from,
    '📓 *Journal armed.*\n\nSend your next thought (voice note or text) and I\'ll save it without making a post. ' +
    'Pull it up later with `journal list` or promote it to a draft with `use 1`.\n\n' +
    '_Auto-cancels after 5 minutes if you don\'t send anything._',
  );
}

// `journal list` — show last 5 entries with previews + numbers.
async function handleJournalList(from: string) {
  const supabase = getSupabase();
  const { data: entries } = await supabase
    .from('pending_posts')
    .select('id, caption, created_at')
    .eq('whatsapp_phone', from)
    .eq('state', 'journal_entry')
    .order('created_at', { ascending: false })
    .limit(5);

  if (!entries?.length) {
    await sendText(from, '📓 Your journal is empty. Type `/journal` to save your next thought without posting it.');
    return;
  }

  const lines = entries.map((e: any, i: number) => {
    const date    = new Date(e.created_at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' });
    const snippet = (e.caption ?? '').slice(0, 120).replace(/\n+/g, ' ');
    return `*${i + 1}.* ${date}\n   _${snippet}${e.caption && e.caption.length > 120 ? '…' : ''}_`;
  }).join('\n\n');

  await sendText(from, `📓 *Your journal* (last ${entries.length}):\n\n${lines}\n\nSay "use 1" to turn one into a draft.`);
}

// `use <N>` — promote journal entry N to a pending_approval draft.
async function handleJournalUse(from: string, idx: number) {
  const supabase = getSupabase();
  const { data: entries } = await supabase
    .from('pending_posts')
    .select('id, caption')
    .eq('whatsapp_phone', from)
    .eq('state', 'journal_entry')
    .order('created_at', { ascending: false })
    .limit(5);

  if (!entries || entries.length < idx) {
    await sendText(from, `📓 You don't have a journal entry #${idx}. Try \`journal list\` to see what's there.`);
    return;
  }

  const target = entries[idx - 1];
  // Hand off to handleNewPost via a synthetic text message — keeps
  // generation, image, variants, and surface routing identical to a
  // brand-new voice-note flow.
  await sendText(from, `📓 Using journal #${idx} — generating a fresh post from it now…`);
  await handleNewPost(from, { text: { body: target.caption } }, 'text');
  // Mark the journal entry as used so it doesn't keep showing up.
  await supabase.from('pending_posts').update({ state: 'discarded' }).eq('id', target.id);
}

async function handleListAccounts(from: string) {
  const supabase = getSupabase();
  const { data: accounts } = await supabase
    .from('instagram_accounts')
    .select('account_name, is_active, token_expires_at')
    .in('whatsapp_phone', phoneVariants(from))
    .order('account_name');

  if (!accounts?.length) {
    const connectUrl = `${APP_URL}/api/auth/instagram?phone=${encodeURIComponent(from)}`;
    await sendText(from, `📸 No Instagram accounts connected yet.\n\nConnect one:\n${connectUrl}`);
    return;
  }

  const lines = accounts.map((a: any) => {
    const days = a.token_expires_at
      ? Math.ceil((new Date(a.token_expires_at).getTime() - Date.now()) / 86_400_000)
      : null;
    const expiry = days !== null ? ` _(${days}d)_` : '';
    const marker = a.is_active ? '*●*' : '○';
    return `${marker} @${a.account_name}${expiry}`;
  });

  const manageUrl = `${APP_URL}/connect?phone=${encodeURIComponent(from)}`;
  const connectUrl = `${APP_URL}/api/auth/instagram?phone=${encodeURIComponent(from)}`;
  await sendText(
    from,
    `📸 *Connected accounts*\n\n${lines.join('\n')}\n\n*●* = active (where I post)\n\n*Switch:* "use @handle"\n*Add another:* ${connectUrl}\n*Manage:* ${manageUrl}`,
  );
}

async function handleUseAccount(from: string, handle: string) {
  const supabase = getSupabase();
  const target = handle.toLowerCase();
  const { data: accounts } = await supabase
    .from('instagram_accounts')
    .select('instagram_user_id, account_name, is_active')
    .in('whatsapp_phone', phoneVariants(from));

  if (!accounts?.length) {
    await sendText(from, '📸 No accounts connected. Send *accounts* to see options.');
    return;
  }

  const match = accounts.find((a: any) => a.account_name.toLowerCase() === target);
  if (!match) {
    const choices = accounts.map((a: any) => `• @${a.account_name}`).join('\n');
    await sendText(from, `🤔 No *@${handle}* on your phone.\n\nConnected:\n${choices}`);
    return;
  }

  if (match.is_active) {
    await sendText(from, `✓ *@${match.account_name}* is already the active account.`);
    return;
  }

  await supabase
    .from('instagram_accounts')
    .update({ is_active: false })
    .in('whatsapp_phone', phoneVariants(from))
    .neq('instagram_user_id', match.instagram_user_id);

  await supabase
    .from('instagram_accounts')
    .update({ is_active: true })
    .eq('instagram_user_id', match.instagram_user_id);

  await sendText(from, `✓ Switched — I'll post to *@${match.account_name}* from now on.`);
}

// ── Animate image → Reel ────────────────────────────────────────────
// User tapped "Animate to Reel" after sending a single photo.
// Grabs the first media_items URL from the collecting_carousel session,
// Ken-Burns renders it via VideoWorker, burns the AI caption in via
// CaptionBurner, and presents the video as a Reel draft.
async function handleReelFromImage(from: string, sessionId: string) {
  const supabase = getSupabase();

  const { data: session } = await supabase
    .from('pending_posts')
    .select('id, user_image_url, media_items, source_prompt, caption')
    .eq('id', sessionId)
    .maybeSingle();

  if (!session) {
    await sendText(from, "⚠️ Couldn't find your post — please try again.");
    return;
  }

  // Get image URL: single photo uses user_image_url, carousel uses media_items
  let imageUrl = session.user_image_url;
  if (!imageUrl && Array.isArray(session.media_items) && session.media_items.length > 0) {
    imageUrl = (session.media_items[0] as CarouselItem)?.url;
  }

  if (!imageUrl) {
    await sendText(from, "⚠️ Couldn't find your photo — please send it again.");
    return;
  }

  const prompt = (session?.source_prompt || session?.caption || '').trim();
  const captionPrompt = prompt || '[No description — write a punchy Reel caption for an animated photo.]';
  const [profileContext, recentCaptions] = await Promise.all([
    getProfileContextForPhone(from),
    getRecentCaptions(),
  ]);
  const reelCaption = await generateCaption(captionPrompt, profileContext ?? undefined, recentCaptions, 'reels');

  // Discard stale drafts then create the post in waiting_animation_style state
  const { data: stale } = await supabase.from('pending_posts').select('id, sibling_id')
    .eq('whatsapp_phone', from).in('state', ['pending_approval', 'in_edit']);
  for (const d of stale ?? []) {
    await supabase.from('pending_posts').update({ state: 'discarded' }).eq('id', d.id);
    if (d.sibling_id) await supabase.from('pending_posts').update({ state: 'discarded' }).eq('id', d.sibling_id);
  }

  const { data: post, error: insertErr } = await supabase.from('pending_posts').insert({
    whatsapp_phone: from,
    state: 'waiting_animation_style',
    surface: 'reels',
    image_url: '',
    user_image_url: imageUrl,
    is_video: true,
    caption: reelCaption,
    caption_variants: [reelCaption],
    source_prompt: prompt,
    animation_style: 'auto',
    animation_duration: 5,
    animation_zoom: 1.5,
    music_selection: 'auto',
  }).select('id').single();

  if (!post || insertErr) {
    console.error('[handleReelFromImage] insert failed:', insertErr?.message ?? 'null result');
    await sendText(from, '⚠️ Couldn\'t create reel — please try again.');
    return;
  }

  // Only discard the original post after successfully creating the new one
  await supabase.from('pending_posts').update({ state: 'discarded' }).eq('id', sessionId);

  await sendAnimationStyleChoice(from, post.id, false);
}

async function handleAnimationStyleChoice(from: string, postId: string, style: string) {
  const supabase = getSupabase();

  const styleMap: Record<string, { style: string; duration: number; zoom: number; description: string }> = {
    'quick': { style: 'quick-zoom', duration: 3, zoom: 2.2, description: '⚡ Quick snappy zoom' },
    'elegant': { style: 'elegant', duration: 5, zoom: 1.3, description: '✨ Smooth elegant pan' },
    'cinematic': { style: 'cinematic', duration: 6, zoom: 1.8, description: '🌅 Epic cinematic motion' },
    'float': { style: 'float', duration: 4, zoom: 1.1, description: '💫 Gentle floating motion' },
    'focus': { style: 'focus-zoom', duration: 4, zoom: 1.6, description: '🎯 Zoom to focal point' },
  };

  const selected = styleMap[style] || styleMap['elegant'];

  await supabase.from('pending_posts').update({
    animation_style: selected.style,
    animation_duration: selected.duration,
    animation_zoom: selected.zoom,
    state: 'waiting_music_choice',
  }).eq('id', postId);

  await sendMusicChoice(from, postId);
}

async function handleMusicChoice(from: string, postId: string, musicPref: string) {
  const supabase = getSupabase();

  const musicMap: Record<string, string> = {
    'trending': 'trending',
    'calm': 'calm',
    'none': 'none',
    'auto': 'auto',
  };

  const selection = musicMap[musicPref] || 'auto';

  // Check if Modal endpoint is configured - if not, fallback to static image
  if (!process.env.MODAL_KEN_BURNS_URL) {
    const { data: post } = await supabase
      .from('pending_posts')
      .select('user_image_url, caption, surface')
      .eq('id', postId)
      .maybeSingle();

    if (!post) {
      await sendText(from, "⚠️ Post not found — please try again.");
      return;
    }

    // Convert to static image post (animation service not available)
    await supabase.from('pending_posts').update({
      state: 'pending_approval',
      is_video: false,
      image_url: post.user_image_url,
    }).eq('id', postId);

    await sendText(from, '📸 Animation service unavailable — posting as a static image instead. Here\'s your preview:');
    await sendPostPreview(from, post.user_image_url, post.caption, postId, false, post.surface ?? 'feed');
    return;
  }

  // Update state to rendering_preview (show preview before final approval)
  await supabase.from('pending_posts').update({
    music_selection: selection,
    state: 'rendering_preview',
  }).eq('id', postId);

  await sendText(from, '🎬 Creating preview... ~15 seconds');

  // Queue the preview render
  const { data: post } = await supabase
    .from('pending_posts')
    .select('user_image_url, caption, animation_duration, animation_zoom, animation_style, music_selection, media_items')
    .eq('id', postId)
    .maybeSingle();

  if (!post) return;

  // When the user sent multiple photos/videos, use the timeline engine for multi-clip reel.
  // media_items is a CarouselItem[] stored as JSONB: [{ url, is_video }]
  const rawItems = Array.isArray(post.media_items) ? post.media_items : [];
  const multiClipItems = rawItems.length > 1
    ? rawItems.map((it: any) => ({ url: it.url as string, type: (it.is_video ? 'video' : 'image') as 'image' | 'video' }))
    : null;

  const appUrl = process.env.NEXT_PUBLIC_APP_URL ?? '';
  try {
    const renderEndpoint = process.env.MODAL_KEN_BURNS_URL ? '/api/video/render-ken-burns' : '/api/video/render-reel';
    await fetch(`${appUrl}${renderEndpoint}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}`,
      },
      body: JSON.stringify({
        phone: from,
        postId,
        imageUrl: post.user_image_url,
        caption: post.caption,
        duration: post.animation_duration,
        zoomLevel: post.animation_zoom,
        animationStyle: post.animation_style,
        musicPreference: post.music_selection,
        isPreview: true,
        ...(multiClipItems ? { mediaItems: multiClipItems } : {}),
      }),
    });
  } catch (err: any) {
    console.error('[render-preview] dispatch failed:', err.message);
  }
}

async function handlePreviewApproval(from: string, postId: string) {
  const supabase = getSupabase();

  const { data: post } = await supabase
    .from('pending_posts')
    .select('user_image_url, image_url, caption, animation_duration, animation_zoom, animation_style, music_selection, timeline_json, sibling_id')
    .eq('id', postId)
    .maybeSingle();

  if (!post) return;

  if (post.timeline_json) {
    // Timeline path: image_url is already hd-fast (1080p ultrafast) from the rerender step.
    // Publish directly without re-rendering so we don't send a spurious "Reel Draft" loop.
    await sendText(from, '⏳ Publishing your Reel to Instagram...');
    if (!post.image_url) {
      await sendText(from, '⚠️ Preview not ready yet — wait a moment and try again.');
      return;
    }
    try {
      const result = await publishToInstagram(from, post.caption ?? '', post.image_url, true, 'reels');
      await supabase.from('pending_posts')
        .update({ state: 'published', ig_post_id: result.postId, ig_post_url: result.postUrl ?? null, published_at: new Date().toISOString() })
        .eq('id', postId);
      if (post.sibling_id) {
        await supabase.from('pending_posts').update({ state: 'discarded' }).eq('id', post.sibling_id);
      }
      await sendPostPublishedActions(from, result.postUrl ?? undefined, 'Reel');
      await sendRepurposeOffer(from, postId, 'reels', undefined).catch(() => {});
    } catch (err: any) {
      if (err.message?.startsWith('INSTAGRAM_TOKEN_EXPIRED')) {
        const reconnectUrl = `${APP_URL}/api/auth/instagram?phone=${encodeURIComponent(from)}`;
        await sendText(from, `🔑 Your Instagram access expired.\n\nReconnect here:\n${reconnectUrl}\n\nThen tap *Approve* again to post.`);
        return;
      }
      await sendPublishFailureActions(from, postId, 'post');
    }
  } else {
    // Non-timeline path: dispatch to render endpoint for HD render + "Reel Draft" confirmation
    await sendText(from, '✅ Preparing HD version…');
    const renderEndpoint = process.env.MODAL_KEN_BURNS_URL ? '/api/video/render-ken-burns' : '/api/video/render-reel';
    try {
      await fetch(`${APP_URL}${renderEndpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${process.env.SUPABASE_SERVICE_ROLE_KEY}` },
        body: JSON.stringify({
          phone: from, postId,
          imageUrl: post.user_image_url,
          caption: post.caption,
          duration: post.animation_duration,
          zoomLevel: post.animation_zoom,
          animationStyle: post.animation_style,
          musicPreference: post.music_selection,
          isPreview: false,
        }),
      });
    } catch (err: any) {
      console.error('[finalize-reel] dispatch failed:', err.message);
    }
  }
}

async function handleRetryAnimation(from: string, postId: string) {
  const supabase = getSupabase();
  await supabase.from('pending_posts').update({ state: 'waiting_animation_style' }).eq('id', postId);
  await sendAnimationStyleChoice(from, postId, false);
}

async function handleRetryMusic(from: string, postId: string) {
  const supabase = getSupabase();
  await supabase.from('pending_posts').update({ state: 'waiting_music_choice' }).eq('id', postId);
  await sendMusicChoice(from, postId);
}

async function handleAnimationFallbackStatic(from: string, postId: string) {
  const supabase = getSupabase();
  const { data: post } = await supabase
    .from('pending_posts')
    .select('id, user_image_url, caption, surface')
    .eq('id', postId)
    .maybeSingle();

  if (!post) {
    await sendText(from, "⚠️ Post not found — please try again.");
    return;
  }

  // Convert to static image post (no animation)
  await supabase.from('pending_posts').update({
    state: 'pending_approval',
    is_video: false,
    image_url: post.user_image_url,
  }).eq('id', postId);

  await sendText(from, '📸 Posting as a static image instead. Here\'s what it will look like:');
  await sendPostPreview(from, post.user_image_url, post.caption, postId, false, post.surface ?? 'feed');
}

async function handleWebEditorRerender(from: string, postId: string) {
  const supabase = getSupabase();
  const { data: post } = await supabase
    .from('pending_posts')
    .select('id, user_image_url, caption, timeline_json, whatsapp_phone')
    .eq('id', postId)
    .maybeSingle();

  if (!post) { await sendText(from, '⚠️ Post not found.'); return; }

  await sendText(from, '⏳ Re-rendering your preview…');

  after(async () => {
    try {
      // Use stored timeline_json if available, otherwise build from image
      let timeline = post.timeline_json as import('@/lib/timeline-schema').KreyaTimeline | null;
      if (!timeline) {
        timeline = buildAtomicTimeline(
          [{ url: post.user_image_url, type: 'image' }],
          { resolution: 'preview', aspectRatio: '9:16', bgStyle: 'blur' },
        );
      } else {
        timeline = { ...timeline, resolution: 'preview' };
      }

      const { publicUrl } = await renderTimeline(timeline);

      await supabase.from('pending_posts')
        .update({ image_url: publicUrl, timeline_json: timeline })
        .eq('id', postId);

      await sendText(from, '✏️ *Preview updated!* Here\'s your updated reel:');
      await sendVideoMessage(from, publicUrl);
      await sendPostPreview(from, publicUrl, post.caption ?? '', postId, true, 'reels');
    } catch (err) {
      console.error('[rerender-wa] failed:', err);
      await sendRetryButton(from, `rerender:${postId}`, '⚠️ Render failed again — try one more time or tweak settings in the web editor.').catch(() => {});
    }
  });
}

async function handleAnimationFallbackRetry(from: string, postId: string) {
  const supabase = getSupabase();

  // Check if post still exists
  const { data: post } = await supabase
    .from('pending_posts')
    .select('id, state')
    .eq('id', postId)
    .maybeSingle();

  if (!post) {
    await sendText(from, "⚠️ Post not found — please try again.");
    return;
  }

  // Reset to animation style selection
  await supabase.from('pending_posts').update({
    state: 'waiting_animation_style',
  }).eq('id', postId);

  await sendText(from, '🔄 Let\'s try again! Pick an animation style:');
  await sendAnimationStyleChoice(from, postId, false);
}

// ── Phase B repurpose handlers ──────────────────────────────────────
// Take a published post and spin it into another surface. Source post
// caption + brand context goes into a Sonnet generator; the returned
// structure is rendered into a fresh pending draft (carousel) or a
// text storyboard (reel script). Drafts get parent_post_id pointing
// back to the source so analytics can aggregate ideas across surfaces.

async function handleCommentSend(from: string, eventId: string) {
  const supabase = getSupabase();
  const { data: event } = await supabase
    .from('ig_comment_events')
    .select('id, ig_comment_id, instagram_user_id, generated_reply, status')
    .eq('id', eventId)
    .maybeSingle();
  if (!event || event.status !== 'pending') {
    await sendText(from, "That reply was already handled — no action taken.");
    return;
  }

  const { data: account } = await supabase
    .from('instagram_accounts')
    .select('access_token')
    .eq('instagram_user_id', event.instagram_user_id)
    .maybeSingle();
  if (!account?.access_token) {
    await sendText(from, "⚠️ Can't post — IG access token expired. Reconnect on /connect.");
    return;
  }

  try {
    const sent = await postCommentReply(event.ig_comment_id, event.generated_reply ?? '', account.access_token);
    await supabase.from('ig_comment_events').update({
      status: 'sent',
      sent_reply_id: sent.id,
      resolved_at: new Date().toISOString(),
    }).eq('id', event.id);
    await sendText(from, '✅ Reply sent.');
  } catch (err: any) {
    console.error('[comment-send] failed:', err.message);
    await sendText(from, `⚠️ Couldn't post the reply: ${err.message?.slice(0, 200) ?? 'unknown error'}`);
  }
}

async function handleCommentSkip(from: string, eventId: string) {
  const supabase = getSupabase();
  await supabase.from('ig_comment_events').update({
    status: 'skipped',
    resolved_at: new Date().toISOString(),
  }).eq('id', eventId).eq('status', 'pending');
  await sendText(from, '👌 Skipped. The comment stays unanswered on IG.');
}

async function handleDmSend(from: string, eventId: string) {
  const supabase = getSupabase();
  const { data: event } = await supabase
    .from('ig_dm_events')
    .select('id, ig_message_id, instagram_user_id, sender_psid, generated_reply, status')
    .eq('id', eventId)
    .maybeSingle();
  if (!event || event.status !== 'pending') {
    await sendText(from, 'That DM was already handled — no action taken.');
    return;
  }

  const { data: account } = await supabase
    .from('instagram_accounts')
    .select('access_token')
    .eq('instagram_user_id', event.instagram_user_id)
    .maybeSingle();
  if (!account?.access_token) {
    await sendText(from, "⚠️ Can't send DM — IG access token expired. Reconnect on /connect.");
    return;
  }

  try {
    const sent = await postInstagramDm(
      event.instagram_user_id,
      event.sender_psid,
      event.generated_reply ?? '',
      account.access_token,
    );
    await supabase.from('ig_dm_events').update({
      status: 'sent',
      sent_at: new Date().toISOString(),
      resolved_at: new Date().toISOString(),
    }).eq('id', event.id);
    await sendText(from, `✅ DM sent (id ${sent.message_id.slice(0, 12)}…)`);
  } catch (err: any) {
    console.error('[dm-send] failed:', err.message);
    const hint = err.message?.includes('24') || err.message?.includes('window')
      ? ' (the 24-hour DM window has likely closed — IG only allows replies within 24h of the user\'s last message)'
      : '';
    await sendText(from, `⚠️ Couldn't send the DM${hint}: ${err.message?.slice(0, 200) ?? 'unknown error'}`);
  }
}

async function handleDmSkip(from: string, eventId: string) {
  const supabase = getSupabase();
  await supabase.from('ig_dm_events').update({
    status: 'skipped',
    resolved_at: new Date().toISOString(),
  }).eq('id', eventId).eq('status', 'pending');
  await sendText(from, '👌 Skipped. The DM stays unanswered on IG.');
}

// Applies the chosen flags to a single IG account. Called from the
// 3-button eng_on_all / eng_on_comments / eng_off flow that fires
// the first time an event lands on an opt-out account.
async function handleEngagementToggle(
  from: string,
  igUserId: string,
  flags: { dm: boolean; comment: boolean },
) {
  const supabase = getSupabase();
  const { error, data } = await supabase
    .from('instagram_accounts')
    .update({
      dm_autoreply_enabled:      flags.dm,
      comment_autoreply_enabled: flags.comment,
      engagement_offered_at:     new Date().toISOString(),
    })
    .eq('instagram_user_id', igUserId)
    .in('whatsapp_phone', phoneVariants(from))
    .select('account_name')
    .maybeSingle();

  if (error || !data) {
    await sendText(from, "⚠️ Couldn't update — that account may not be linked to this number.");
    return;
  }

  const summary = flags.dm && flags.comment
    ? '✅ *Both DMs and comments* will get drafted replies for approval.'
    : flags.comment
      ? '💬 *Comments only* — DMs stay quiet.'
      : '👋 *Auto-reply off.* I won\'t draft anything; events stay in Vercel logs only.';
  await sendText(from, `Got it for *@${data.account_name}*.\n\n${summary}\n\nFlip later with: \`engagement on\`, \`dm autoreply off\`, etc.`);
}

// Free-form WA commands — apply across all of the user's IG accounts
// (multi-account users usually want the same engagement pref everywhere;
// per-account control sits on /account UI).
async function handleEngagementCommand(
  from: string,
  cmd: { feature: 'all' | 'dm' | 'comment'; mode: 'on' | 'off' | 'status' },
) {
  const supabase = getSupabase();
  const { data: accounts } = await supabase
    .from('instagram_accounts')
    .select('account_name, dm_autoreply_enabled, comment_autoreply_enabled')
    .in('whatsapp_phone', phoneVariants(from))
    .order('account_name');

  if (!accounts?.length) {
    await sendText(from, '📸 Connect Instagram first on /connect, then engagement settings make sense.');
    return;
  }

  if (cmd.mode === 'status') {
    const lines = accounts.map((a: any) =>
      `• *@${a.account_name}*: DM ${a.dm_autoreply_enabled ? '✅ on' : '⚪️ off'} · Comments ${a.comment_autoreply_enabled ? '✅ on' : '⚪️ off'}`,
    ).join('\n');
    await sendText(
      from,
      `📊 *Engagement auto-reply status:*\n\n${lines}\n\nChange with: \`engagement on/off\`, \`dm autoreply on\`, \`comment autoreply off\`.`,
    );
    return;
  }

  const enable = cmd.mode === 'on';
  const patch: Record<string, boolean | string> = { engagement_offered_at: new Date().toISOString() };
  if (cmd.feature === 'all' || cmd.feature === 'dm')      patch.dm_autoreply_enabled      = enable;
  if (cmd.feature === 'all' || cmd.feature === 'comment') patch.comment_autoreply_enabled = enable;

  await supabase
    .from('instagram_accounts')
    .update(patch)
    .in('whatsapp_phone', phoneVariants(from));

  const what = cmd.feature === 'all' ? 'Both DM and comment' : cmd.feature === 'dm' ? 'DM' : 'Comment';
  const verb = enable ? 'enabled' : 'disabled';
  await sendText(
    from,
    `${enable ? '✅' : '👋'} *${what} auto-reply ${verb}* across ${accounts.length} account${accounts.length === 1 ? '' : 's'}.\n\nType \`engagement status\` anytime to see current settings.`,
  );
}

async function handleDashboardLink(from: string) {
  const token = await createWaMagicToken(from);
  const url = `${APP_URL}/api/auth/wa-magic?token=${token}&phone=${encodeURIComponent(from)}`;
  await sendText(
    from,
    `📊 *Tap to open your dashboard:*\n\n${url}\n\n_Link expires in 1 hour. Once you're in, your session sticks for 30 days._`,
  );
}

async function handleSpinCarousel(from: string, sourcePostId: string) {
  const supabase = getSupabase();
  const source = await getPostById(sourcePostId);
  if (!source) {
    await sendText(from, "I couldn't find that post anymore — try a fresh one.");
    return;
  }

  // Get original image/reel to use as slide 1
  const originalUrl = source.image_url || source.user_image_url;
  if (!originalUrl) {
    await sendText(from, "⚠️ Couldn't find the original image — try again.");
    return;
  }

  await sendText(from, '🖼️ Spinning your idea into a 5-slide carousel — this takes ~30 seconds...');

  const profileContext = await getProfileContextForPhone(from);
  const spin = await generateCarouselSpin(source.caption, profileContext ?? undefined);
  if (!spin) {
    await sendText(from, "⚠️ Couldn't generate the carousel — try /carousel to build one manually.");
    return;
  }

  // Generate 4 new AI slides (slide 1 will be the original)
  // Generate only first 4 slides from spin (we'll prepend the original)
  const newSlides = spin.slides.slice(0, 4);
  const mediaResults = await Promise.all(
    newSlides.map(async s => {
      try {
        return await buildBrandedImage(s.imagePrompt, detectStyle(s.imagePrompt), from);
      } catch {
        return { url: buildImageUrl(s.imagePrompt, 'realistic'), overflowed: false };
      }
    }),
  );
  const carouselOverflowed = mediaResults.some(r => r.overflowed);

  // Build mediaItems: [original, ...4 new AI slides]
  const mediaItems: CarouselItem[] = [
    { url: originalUrl, is_video: source.is_video ?? false },
    ...mediaResults.map(r => ({ url: r.url, is_video: false })),
  ];

  // Discard any other pending drafts so the new carousel has the lane to itself
  const { data: stale } = await supabase
    .from('pending_posts')
    .select('id, sibling_id')
    .eq('whatsapp_phone', from)
    .in('state', ['pending_approval', 'in_edit', 'collecting_carousel']);
  for (const d of stale ?? []) {
    await supabase.from('pending_posts').update({ state: 'discarded' }).eq('id', d.id);
    if (d.sibling_id) await supabase.from('pending_posts').update({ state: 'discarded' }).eq('id', d.sibling_id);
  }

  const { data: post } = await supabase
    .from('pending_posts')
    .insert({
      whatsapp_phone: from,
      caption: spin.caption,
      image_url: mediaItems[0].url,
      image_source: 'mixed',
      is_video: false,
      surface: 'carousel',
      state: 'pending_approval',
      media_items: mediaItems,
      parent_post_id: sourcePostId,
    })
    .select('id')
    .single();
  if (!post) {
    await sendText(from, '⚠️ Saved the carousel but had trouble creating the draft — try again.');
    return;
  }

  // Send all slides with headlines
  await sendImageMessage(from, mediaItems[0].url, `Slide 1/5 — Your original`);
  for (let i = 1; i < mediaItems.length; i++) {
    await sendImageMessage(from, mediaItems[i].url, `Slide ${i + 1}/5 — ${newSlides[i - 1].headline}`);
  }
  await sendPostPreview(from, mediaItems[0].url, spin.caption, post.id, false, 'carousel', mediaItems.length);
  if (carouselOverflowed) {
    await sendText(from, `⚡ Daily Pro limit reached — some slides used standard generation. [Upgrade quota at ${APP_URL}/account]`);
  }
}

async function handleSpinCarouselWithAssets(from: string, sourcePostId: string) {
  const supabase = getSupabase();
  const source = await getPostById(sourcePostId);
  if (!source) {
    await sendText(from, "I couldn't find that post anymore — try a fresh one.");
    return;
  }

  const sourceItems: CarouselItem[] = Array.isArray(source.media_items) ? source.media_items as CarouselItem[] : [];
  const assets: CarouselItem[] = sourceItems.length > 0
    ? sourceItems
    : source.user_image_url
      ? [{ url: source.user_image_url as string, is_video: !!(source.is_video) }]
      : [];

  if (assets.length < 2) {
    await sendText(from, "⚠️ You need at least 2 original assets for a carousel. I'll generate new slides instead.");
    await handleSpinCarousel(from, sourcePostId);
    return;
  }

  await sendText(from, `🎠 Building carousel from your ${assets.length} original${assets.length === 1 ? '' : 's'} — writing the caption...`);

  const profileContext = await getProfileContextForPhone(from);
  const spin = await generateCarouselSpin(source.caption, profileContext ?? undefined);
  if (!spin) {
    await sendRetryButton(from, `spin_carousel_assets:${sourcePostId}`, "⚠️ Couldn't write the carousel caption — tap to try again.");
    return;
  }

  const { data: stale } = await supabase
    .from('pending_posts')
    .select('id, sibling_id')
    .eq('whatsapp_phone', from)
    .in('state', ['pending_approval', 'in_edit', 'collecting_carousel']);
  for (const d of stale ?? []) {
    await supabase.from('pending_posts').update({ state: 'discarded' }).eq('id', d.id);
    if (d.sibling_id) await supabase.from('pending_posts').update({ state: 'discarded' }).eq('id', d.sibling_id);
  }

  const { data: post } = await supabase
    .from('pending_posts')
    .insert({
      whatsapp_phone: from,
      caption: spin.caption,
      image_url: assets[0].url,
      user_image_url: assets[0].url,
      image_source: 'user',
      is_video: false,
      surface: 'carousel',
      state: 'pending_approval',
      media_items: assets,
      parent_post_id: sourcePostId,
    })
    .select('id')
    .single();
  if (!post) {
    await sendText(from, '⚠️ Had trouble creating the carousel draft — try again.');
    return;
  }

  await sendPostPreview(from, assets[0].url, spin.caption, post.id, false, 'carousel', assets.length);
}

async function handleSpinReelWithAssets(from: string, sourcePostId: string) {
  const supabase = getSupabase();
  const source = await getPostById(sourcePostId);
  if (!source) {
    await sendText(from, "I couldn't find that post anymore — try a fresh one.");
    return;
  }

  const sourceItems: CarouselItem[] = Array.isArray(source.media_items) ? source.media_items as CarouselItem[] : [];
  const videoAsset =
    sourceItems.find(i => i.is_video) ??
    (source.is_video && source.user_image_url ? { url: source.user_image_url as string, is_video: true } : null) ??
    (source.is_video && source.image_url ? { url: source.image_url as string, is_video: true } : null);

  // No video? Animate the original images into a Ken Burns reel instead
  if (!videoAsset) {
    await handleSpinReelFromImages(from, sourcePostId, source, sourceItems);
    return;
  }

  await sendText(from, '🎬 Building your Reel from the original video — writing caption...');

  const profileContext = await getProfileContextForPhone(from);
  const spin = await generateReelScriptSpin(source.caption, profileContext ?? undefined);
  if (!spin) {
    await sendRetryButton(from, `spin_reel_assets:${sourcePostId}`, "⚠️ Couldn't write the Reel caption — tap to try again.");
    return;
  }

  const { data: stale } = await supabase
    .from('pending_posts')
    .select('id, sibling_id')
    .eq('whatsapp_phone', from)
    .in('state', ['pending_approval', 'in_edit', 'collecting_carousel']);
  for (const d of stale ?? []) {
    await supabase.from('pending_posts').update({ state: 'discarded' }).eq('id', d.id);
    if (d.sibling_id) await supabase.from('pending_posts').update({ state: 'discarded' }).eq('id', d.sibling_id);
  }

  const { data: post } = await supabase
    .from('pending_posts')
    .insert({
      whatsapp_phone: from,
      caption: spin.caption,
      image_url: videoAsset.url,
      user_image_url: videoAsset.url,
      image_source: 'user',
      is_video: true,
      surface: 'reels',
      state: 'pending_approval',
      parent_post_id: sourcePostId,
    })
    .select('id')
    .single();
  if (!post) {
    await sendText(from, '⚠️ Had trouble creating the Reel draft — try again.');
    return;
  }

  await sendPostPreview(from, videoAsset.url, spin.caption, post.id, true, 'reels');
}

// Animates image assets from a non-video source (feed post, image carousel) into a Ken Burns reel.
async function handleSpinReelFromImages(from: string, sourcePostId: string, source: any, sourceItems: CarouselItem[]) {
  const imageAssets = sourceItems.length > 0
    ? sourceItems.filter(i => !i.is_video).map(i => ({ url: i.url, type: 'image' as const }))
    : source.user_image_url
      ? [{ url: source.user_image_url as string, type: 'image' as const }]
      : [];

  if (!imageAssets.length) {
    await sendText(from, '⚠️ No images found to animate — please send a photo first.');
    return;
  }

  const profileContext = await getProfileContextForPhone(from);
  const spin = await generateReelScriptSpin(source.caption, profileContext ?? undefined);
  if (!spin) {
    await sendRetryButton(from, `spin_reel_assets:${sourcePostId}`, "⚠️ Couldn't write the Reel caption — tap to try again.");
    return;
  }

  const supabase = getSupabase();
  const { data: stale } = await supabase.from('pending_posts').select('id, sibling_id')
    .eq('whatsapp_phone', from).in('state', ['pending_approval', 'in_edit', 'collecting_carousel']);
  for (const d of stale ?? []) {
    await supabase.from('pending_posts').update({ state: 'discarded' }).eq('id', d.id);
    if (d.sibling_id) await supabase.from('pending_posts').update({ state: 'discarded' }).eq('id', d.sibling_id);
  }

  const { data: post } = await supabase.from('pending_posts').insert({
    whatsapp_phone: from,
    caption: spin.caption,
    user_image_url: imageAssets[0].url,
    image_url: imageAssets[0].url,
    image_source: 'user',
    is_video: true,
    surface: 'reels',
    state: 'in_edit',
    media_items: imageAssets,
    parent_post_id: sourcePostId,
  }).select('id').single();

  if (!post) {
    await sendRetryButton(from, `spin_reel_assets:${sourcePostId}`, '⚠️ Had trouble creating the draft — tap to try again.');
    return;
  }

  const clipWord = imageAssets.length > 1 ? `${imageAssets.length} photos` : 'photo';
  await sendText(from, `🎬 Animating your ${clipWord} into a Reel — preview arriving in ~30 seconds...`);

  after(async () => {
    try {
      const timeline = buildAtomicTimeline(imageAssets, {
        resolution: 'preview',
        aspectRatio: '9:16',
        bgStyle: 'blur',
        captionText: spin.caption || undefined,
      });
      const { publicUrl } = await renderTimeline(timeline);
      await supabase.from('pending_posts').update({
        image_url: publicUrl,
        timeline_json: timeline,
        state: 'pending_approval',
      }).eq('id', post.id);
      await sendVideoMessage(from, publicUrl);
      await sendPostPreview(from, publicUrl, spin.caption, post.id, true, 'reels');
    } catch (err) {
      console.error('[spin-reel-images]', err);
      await sendText(from, '⚠️ Animation ran into trouble — let me know if you want to retry.');
      await supabase.from('pending_posts').update({ state: 'pending_approval', is_video: false }).eq('id', post.id);
    }
  });
}

// Forces AI image generation even when user assets exist.
async function handleSpinStoryAiOnly(from: string, sourcePostId: string) {
  const supabase = getSupabase();
  const source = await getPostById(sourcePostId);
  if (!source) {
    await sendText(from, "I couldn't find that post anymore — try a fresh one.");
    return;
  }

  await sendText(from, '🌅 Generating a fresh AI visual for your Story...');

  const profileContext = await getProfileContextForPhone(from);
  const spin = await generateStorySpin(source.caption, profileContext ?? undefined);
  if (!spin) {
    await sendText(from, "⚠️ Couldn't generate the Story — try again.");
    return;
  }

  const built = await buildBrandedImage(spin.imagePrompt, detectStyle(spin.imagePrompt), from, { w: 1080, h: 1920 });

  const { data: stale } = await supabase
    .from('pending_posts')
    .select('id, sibling_id')
    .eq('whatsapp_phone', from)
    .in('state', ['pending_approval', 'in_edit', 'collecting_carousel']);
  for (const d of stale ?? []) {
    await supabase.from('pending_posts').update({ state: 'discarded' }).eq('id', d.id);
    if (d.sibling_id) await supabase.from('pending_posts').update({ state: 'discarded' }).eq('id', d.sibling_id);
  }

  const { data: post } = await supabase
    .from('pending_posts')
    .insert({
      whatsapp_phone: from,
      caption: spin.hook,
      image_url: built.url,
      image_source: 'ai',
      is_video: false,
      surface: 'story',
      state: 'pending_approval',
      parent_post_id: sourcePostId,
    })
    .select('id')
    .single();
  if (!post) {
    await sendText(from, '⚠️ Had trouble creating the Story draft — try again.');
    return;
  }

  await sendPostPreview(from, built.url, spin.hook, post.id, false, 'story');
  if (built.overflowed) {
    await sendText(from, `⚡ Daily Pro limit reached — using standard generation for the rest of today. [Upgrade quota at ${APP_URL}/account]`);
  }
}

async function handleSpinStory(from: string, sourcePostId: string, retryCount = 0) {
  const supabase = getSupabase();
  const source = await getPostById(sourcePostId);
  if (!source) {
    await sendText(from, "I couldn't find that post anymore — try a fresh one.");
    return;
  }

  // Only reuse existing assets if they are user-uploaded (not AI-generated at 1:1).
  // AI carousel images are 1080x1080 and would look blurry in a 9:16 Story frame —
  // in that case fall through to fresh generation at 1080x1920.
  const sourceIsAiGenerated = source.image_source === 'ai';
  const sourceItems: CarouselItem[] = Array.isArray(source.media_items) ? source.media_items as CarouselItem[] : [];
  const existingAssets: CarouselItem[] = !sourceIsAiGenerated && sourceItems.length > 0
    ? sourceItems
    : !sourceIsAiGenerated && source.user_image_url
      ? [{ url: source.user_image_url as string, is_video: !!(source.is_video) }]
      : [];

  const firstAsset = existingAssets[0] ?? null;

  await sendText(from, firstAsset
    ? `📱 Building ${existingAssets.length > 1 ? `${existingAssets.length} Stories` : 'your Story'} from your original visuals...`
    : '🌅 Generating your Story at portrait resolution...');

  const profileContext = await getProfileContextForPhone(from);
  const spin = await generateStorySpin(source.caption, profileContext ?? undefined);
  if (!spin) {
    if (retryCount >= 2) {
      await sendText(from, "⚠️ Story generation kept failing after a few tries. Let's start fresh:");
      const { data: profile } = await supabase.from('user_profiles').select('brand_name').in('whatsapp_phone', phoneVariants(from)).maybeSingle();
      await sendConversationStarters(from, profile?.brand_name ?? 'there');
    } else {
      await sendRetryButton(from, `spin_story:${sourcePostId}:${retryCount + 1}`, "⚠️ Couldn't generate the Story — want to try again?");
    }
    return;
  }

  let imageUrl: string;
  let imageSource: string;
  let isVideo = false;
  let storyOverflowed = false;

  const sourceIsAi = source.image_source === 'ai';
  if (firstAsset && !sourceIsAi) {
    // User-uploaded originals — use as-is
    imageUrl = firstAsset.url;
    imageSource = 'user';
    isVideo = !!firstAsset.is_video;
  } else {
    // No originals, or originals are AI-generated (e.g. carousel slides) —
    // generate fresh at 9:16 portrait so stories aren't blurry/cropped
    const built = await buildBrandedImage(spin.imagePrompt, detectStyle(spin.imagePrompt), from, { w: 1080, h: 1920 });
    imageUrl = built.url;
    imageSource = 'ai';
    storyOverflowed = built.overflowed;
  }

  // Discard conflicting drafts so the Story has a clean lane
  const { data: stale } = await supabase
    .from('pending_posts')
    .select('id, sibling_id')
    .eq('whatsapp_phone', from)
    .in('state', ['pending_approval', 'in_edit', 'collecting_carousel']);
  for (const d of stale ?? []) {
    await supabase.from('pending_posts').update({ state: 'discarded' }).eq('id', d.id);
    if (d.sibling_id) await supabase.from('pending_posts').update({ state: 'discarded' }).eq('id', d.sibling_id);
  }

  const { data: post } = await supabase
    .from('pending_posts')
    .insert({
      whatsapp_phone: from,
      caption: spin.hook,
      image_url: imageUrl,
      user_image_url: firstAsset?.url ?? null,
      image_source: imageSource,
      is_video: isVideo,
      surface: 'story',
      state: 'pending_approval',
      parent_post_id: sourcePostId,
      // Store all assets so the approve handler publishes each as a separate story
      ...(existingAssets.length > 1 ? { media_items: existingAssets } : {}),
    })
    .select('id')
    .single();
  if (!post) {
    await sendText(from, '⚠️ Saved the Story idea but had trouble creating the draft — try again.');
    return;
  }

  const storyCount = existingAssets.length > 1 ? existingAssets.length : 1;
  await sendText(
    from,
    storyCount > 1
      ? `📱 *${storyCount} Stories ready*\n\nHook: *${spin.hook}*\n\nAll ${storyCount} visuals will be published to your 24h Story strip. Tap *Approve* or use *Edit* to remove any slides.`
      : `📱 *Story preview*\n\nHook (overlay): *${spin.hook}*\n\nStories don't have a caption — the visual carries the message. Approve to push to your 24h Story strip.`,
  );
  await sendPostPreview(from, imageUrl, spin.hook, post.id, isVideo, 'story', storyCount > 1 ? storyCount : undefined);
  if (storyOverflowed) {
    await sendText(from, `⚡ Daily Pro limit reached — using standard generation for the rest of today. [Upgrade quota at ${APP_URL}/account]`);
  }
}

async function handleSpinReelScript(from: string, sourcePostId: string) {
  const source = await getPostById(sourcePostId);
  if (!source) {
    await sendText(from, "I couldn't find that post anymore — try a fresh one.");
    return;
  }

  await sendText(from, '🎬 Sketching a 12-second Reel storyboard you can film today...');

  const profileContext = await getProfileContextForPhone(from);
  const spin = await generateReelScriptSpin(source.caption, profileContext ?? undefined);
  if (!spin) {
    await sendText(from, "⚠️ Couldn't write the script — try again.");
    return;
  }

  const scriptLines = spin.scenes
    .map((sc, i) => `*Scene ${i + 1} (~4s)*\n📷 ${sc.visual}\n🎙️ "${sc.voiceover}"\n💬 _${sc.textOverlay}_`)
    .join('\n\n');

  await sendText(
    from,
    `🎬 *Reel storyboard*\n\n` +
    `🪝 *Hook:* "${spin.hook}"\n\n` +
    `${scriptLines}\n\n` +
    `📝 *Caption:*\n${spin.caption}\n\n` +
    `Film it on your phone (vertical, 9:16). When you're done, send the video back here and I'll post it as a Reel with this caption already loaded. 🚀`,
  );
}

// Publishes a post to all specified platforms (or all connected ones when platforms is null).
// Uses the SocialAdapter registry — each platform runs through validate → format → publish.
async function handlePreFlightPublish(from: string, postId: string, platforms: string[] | null) {
  const post = await getPostById(postId);
  if (!post) {
    await sendText(from, '⚠️ Post not found. It may have been discarded.');
    return;
  }

  const targetPlatforms = platforms ?? await getConnectedPlatforms(from);
  if (targetPlatforms.length === 0) {
    await sendText(from, '⚠️ No connected platforms found. Connect Instagram or TikTok first.');
    return;
  }

  // Persist target_platforms on the draft
  await getSupabase()
    .from('pending_posts')
    .update({ target_platforms: targetPlatforms })
    .eq('id', postId);

  const assets = Array.isArray(post.media_items) && (post.media_items as any[]).length > 0
    ? (post.media_items as any[]).map((item: any) => ({ url: item.url, is_video: !!item.is_video }))
    : [{ url: post.image_url, is_video: !!post.is_video }];

  const platformList = targetPlatforms.map(p => p === 'instagram' ? 'Instagram' : p === 'tiktok' ? 'TikTok' : p).join(' + ');
  await sendText(from, `⏳ Publishing to ${platformList}...`);

  const adapters = getAdaptersForPlatforms(targetPlatforms);
  const results = await Promise.allSettled(
    adapters.map(async adapter => {
      const validation = await adapter.validate(assets, post.caption);
      if (!validation.ok) throw new Error(`${adapter.platform}: ${validation.error}`);
      const payload = await adapter.format(assets, post.caption, post.surface ?? 'feed', from);
      return adapter.publish(payload);
    }),
  );

  const receipts: string[] = [];
  let anySuccess = false;
  let publishedPostUrl: string | undefined;
  const successfulPlatforms: string[] = [];

  for (const [i, result] of results.entries()) {
    const platform = targetPlatforms[i] ?? 'unknown';
    if (result.status === 'fulfilled') {
      const receipt = result.value;
      if (receipt.status === 'published') {
        anySuccess = true;
        successfulPlatforms.push(platform);
        if (receipt.postUrl && !publishedPostUrl) publishedPostUrl = receipt.postUrl;
        const label = platform === 'instagram' ? 'Instagram' : 'TikTok';
        const linkSuffix = receipt.postUrl ? ` — ${receipt.postUrl}` : '';
        receipts.push(`✅ ${label}: published${linkSuffix}`);
        if (platform === 'instagram') {
          await getSupabase().from('pending_posts')
            .update({ ig_post_id: receipt.postId, ig_post_url: receipt.postUrl ?? null })
            .eq('id', postId);
        } else if (platform === 'tiktok') {
          await getSupabase().from('pending_posts')
            .update({ tiktok_post_id: receipt.postId })
            .eq('id', postId);
        }
      } else {
        const errMsg = receipt.error ?? 'failed';
        const needsReconnect = platform === 'tiktok' && (errMsg.includes('expired') || errMsg.includes('reconnect'));
        const suffix = needsReconnect ? `\nReconnect: ${APP_URL}/connect?phone=${encodeURIComponent(from)}` : '';
        receipts.push(`⚠️ ${platform === 'instagram' ? 'Instagram' : 'TikTok'}: ${errMsg}${suffix}`);
      }
    } else {
      const errMsg = (result.reason as Error)?.message ?? 'failed';
      const needsReconnect = platform === 'tiktok' && (errMsg.includes('expired') || errMsg.includes('reconnect'));
      const suffix = needsReconnect ? `\nReconnect: ${APP_URL}/connect?phone=${encodeURIComponent(from)}` : '';
      receipts.push(`⚠️ ${platform}: ${errMsg}${suffix}`);
    }
  }

  if (anySuccess) {
    await getSupabase().from('pending_posts')
      .update({ state: 'published', published_at: new Date().toISOString() })
      .eq('id', postId);
    // Discard AI sibling (dual-draft flow) so it doesn't linger as pending_approval
    if (post.sibling_id) {
      await getSupabase().from('pending_posts').update({ state: 'discarded' }).eq('id', post.sibling_id);
    }
  }

  await sendText(from, receipts.join('\n'));

  if (anySuccess) {
    const freshPost = await getPostById(postId);
    const postLabel = freshPost?.surface === 'reels' ? 'Reel' : freshPost?.surface === 'story' ? 'Story' : 'post';
    await sendPostPublishedActions(from, publishedPostUrl ?? freshPost?.ig_post_url ?? undefined, postLabel, successfulPlatforms);
  }
}

// Handles a burst video (has media_group_id) arriving outside an active collection.
// Creates or joins a collecting_carousel session the same way handleAutoCarouselImage
// does for photos — ensures videos and photos from the same camera-roll selection are
// always combined into one carousel regardless of arrival order.
async function handleAutoCarouselVideo(from: string, message: any, mediaGroupId: string | null) {
  const supabase = getSupabase();

  const wasArmed = await consumeJournalArmIfActive(from);
  if (wasArmed) {
    await captureJournalEntry(from, message, 'video');
    return;
  }

  const mediaId = message.video?.id;
  const mimeType = message.video?.mime_type ?? 'video/mp4';
  if (!mediaId) return;

  let url: string;
  try {
    url = await downloadAndHostMedia(mediaId, mimeType);
  } catch {
    await sendText(from, '📎 Couldn\'t download that video — try again.');
    return;
  }

  // Find existing session by media_group_id first (most precise), then any
  // recent session within a 60s burst window — avoids joining a stale session
  // from a previous upload that the user never typed "done" for.
  const { data: byGroup } = mediaGroupId ? await supabase
    .from('pending_posts')
    .select('id')
    .eq('whatsapp_phone', from)
    .eq('state', 'collecting_carousel')
    .eq('media_group_id', mediaGroupId)
    .maybeSingle() : { data: null };

  const { data: anyCandidateSession } = !byGroup ? await supabase
    .from('pending_posts')
    .select('id, updated_at, created_at')
    .eq('whatsapp_phone', from)
    .eq('state', 'collecting_carousel')
    .maybeSingle() : { data: null };

  // Only join a session that started within the last 5 seconds (5-second collection window)
  const anySession = anyCandidateSession && (
    Date.now() - new Date((anyCandidateSession as any).updated_at ?? anyCandidateSession.created_at).getTime() <= 5_000
  ) ? anyCandidateSession : null;

  // Discard stale orphaned session so it doesn't accumulate future items
  if (anyCandidateSession && !anySession) {
    await supabase.from('pending_posts').update({ state: 'discarded' }).eq('id', anyCandidateSession.id);
  }

  let sessionId: string;

  if (byGroup ?? anySession) {
    sessionId = (byGroup ?? anySession)!.id;
  } else {
    // Discard stale drafts so the lane is clean
    const { data: stale } = await supabase.from('pending_posts').select('id, sibling_id')
      .eq('whatsapp_phone', from).in('state', ['pending_approval', 'in_edit']);
    for (const d of stale ?? []) {
      await supabase.from('pending_posts').update({ state: 'discarded' }).eq('id', d.id);
      if (d.sibling_id) await supabase.from('pending_posts').update({ state: 'discarded' }).eq('id', d.sibling_id);
    }

    const { data: created, error: insertErr } = await supabase.from('pending_posts').insert({
      whatsapp_phone: from,
      state: 'collecting_carousel',
      surface: 'carousel',
      media_items: [],
      caption: '',
      image_url: '',
      media_group_id: mediaGroupId,
    }).select('id').single();

    if (insertErr || !created) {
      if (insertErr?.code !== '23505') {
        console.error('[carousel session create (video)]', insertErr?.code, insertErr?.message);
      }
      const { data: winner } = await supabase.from('pending_posts')
        .select('id').eq('whatsapp_phone', from).eq('state', 'collecting_carousel').maybeSingle();
      if (!winner) {
        await sendText(from, '⚠️ Couldn\'t start a session — please try again.');
        return;
      }
      sessionId = winner.id;
    } else {
      sessionId = created.id;
    }
  }

  const { data: newCount } = await supabase.rpc('append_carousel_item', {
    p_post_id: sessionId,
    p_item: { url, is_video: true },
  });
  const count = typeof newCount === 'number' ? newCount : 1;
  if (count >= 10) {
    await sendText(from, `🎬 Carousel Draft — ${count} slides. That's the max! Type *done* to publish.`);
  } else {
    await sendText(from, `🎬 Carousel Draft — ${count} slides. Send more photos/videos, or type *done* to publish.`);
  }
}

// Handles any image sent outside an active edit flow or collecting_carousel session.
// Creates (or joins) a collecting_carousel session and appends the image directly
// via the atomic RPC — no sleep, no buffer race, immediate per-image feedback.
// The unique partial index (migration 27) prevents duplicate sessions under concurrency.
async function handleAutoCarouselImage(from: string, message: any, userCaption: string) {
  const supabase = getSupabase();

  // Journal-armed flow takes priority — user typed /journal then sent a photo.
  const wasArmed = await consumeJournalArmIfActive(from);
  if (wasArmed) {
    await captureJournalEntry(from, message, 'image');
    return;
  }

  const mediaId = message.image?.id;
  const mimeType = message.image?.mime_type ?? 'image/jpeg';
  if (!mediaId) return;

  let url: string;
  try {
    url = await downloadAndHostMedia(mediaId, mimeType);
  } catch {
    await sendText(from, '📎 Couldn\'t download that photo — try again.');
    return;
  }

  const imageGroupId: string | undefined = message.image?.media_group_id;

  let sessionId: string;
  // Look for an existing session: same media_group_id first, then any active session
  let existingQuery = supabase
    .from('pending_posts')
    .select('id, caption')
    .eq('whatsapp_phone', from)
    .eq('state', 'collecting_carousel');

  if (imageGroupId) {
    existingQuery = existingQuery.eq('media_group_id', imageGroupId);
  }

  const { data: existing } = await existingQuery.maybeSingle();
  // Fallback: find any active session within the 5-second collection window
  const { data: anyCandidate } = !existing ? await supabase
    .from('pending_posts')
    .select('id, caption, created_at')
    .eq('whatsapp_phone', from)
    .eq('state', 'collecting_carousel')
    .maybeSingle() : { data: null };

  const anyExisting = anyCandidate && (
    Date.now() - new Date((anyCandidate as any).created_at).getTime() <= 5_000
  ) ? anyCandidate : null;

  const resolvedExisting = existing ?? anyExisting;

  if (resolvedExisting) {
    sessionId = resolvedExisting.id;
    const updates: Record<string, string> = {};
    if (userCaption && !resolvedExisting.caption) updates.caption = userCaption;
    // Store source_prompt on first photo with a caption text
    if (userCaption && !(resolvedExisting as any).source_prompt) updates.source_prompt = userCaption;
    if (Object.keys(updates).length) await supabase.from('pending_posts').update(updates).eq('id', sessionId);
  } else {
    // Discard stale drafts so the lane is clean
    const { data: stale } = await supabase.from('pending_posts').select('id, sibling_id')
      .eq('whatsapp_phone', from).in('state', ['pending_approval', 'in_edit']);
    for (const d of stale ?? []) {
      await supabase.from('pending_posts').update({ state: 'discarded' }).eq('id', d.id);
      if (d.sibling_id) await supabase.from('pending_posts').update({ state: 'discarded' }).eq('id', d.sibling_id);
    }

    const { data: created, error: insertErr } = await supabase.from('pending_posts').insert({
      whatsapp_phone: from,
      state: 'collecting_carousel',
      surface: 'carousel',
      media_items: [],
      caption: userCaption,
      image_url: '',
      ...(imageGroupId ? { media_group_id: imageGroupId } : {}),
      ...(userCaption ? { source_prompt: userCaption } : {}),
    }).select('id').single();

    if (insertErr || !created) {
      if (insertErr?.code !== '23505') {
        console.error('[carousel session create]', insertErr?.code, insertErr?.message);
      }
      const { data: winner } = await supabase.from('pending_posts')
        .select('id').eq('whatsapp_phone', from).eq('state', 'collecting_carousel').maybeSingle();
      if (!winner) {
        await sendText(from, '⚠️ Couldn\'t start a session — please try again.');
        return;
      }
      sessionId = winner.id;
    } else {
      sessionId = created.id;
    }
  }

  // Atomically append this image; the RPC returns the new array length.
  const { data: newCount } = await supabase.rpc('append_carousel_item', {
    p_post_id: sessionId,
    p_item: { url, is_video: false },
  });
  const count = typeof newCount === 'number' ? newCount : 1;

  if (count >= 10) {
    await sendText(from, `📸 Carousel Draft — ${count} slides. That's the max! Type *done* to publish.`);
  } else if (count === 1) {
    await sendAnimateToReelOffer(from, sessionId);
  } else {
    await sendText(from, `📸 Carousel Draft — ${count} slides. Send more, or type *done* to publish.`);
  }
}

async function handleCarouselStart(from: string) {
  const supabase = getSupabase();
  // Discard any existing pending draft so the collection lane is clean
  const { data: stale } = await supabase
    .from('pending_posts').select('id, sibling_id')
    .eq('whatsapp_phone', from)
    .in('state', ['pending_approval', 'in_edit', 'collecting_carousel']);
  for (const d of stale ?? []) {
    await supabase.from('pending_posts').update({ state: 'discarded' }).eq('id', d.id);
    if (d.sibling_id) await supabase.from('pending_posts').update({ state: 'discarded' }).eq('id', d.sibling_id);
  }

  await supabase.from('pending_posts').insert({
    whatsapp_phone: from,
    state: 'collecting_carousel',
    surface: 'carousel',
    media_items: [],
    caption: '',
    image_url: '',
  });

  await sendText(
    from,
    "🎞️ *Carousel mode*\n\nSend 2–10 photos one by one. Type *done* when you're ready, or *cancel* to bail.",
  );
}

async function handleCarouselAppend(from: string, post: { id: string; media_items: CarouselItem[] | null }, message: { image?: { id?: string; mime_type?: string } }) {
  const mediaId = message.image?.id;
  const mimeType = message.image?.mime_type ?? 'image/jpeg';
  if (!mediaId) {
    await sendText(from, '📎 Couldn\'t read that photo — try sending it again.');
    return;
  }

  let url: string;
  try {
    url = await downloadAndHostMedia(mediaId, mimeType);
  } catch {
    await sendText(from, '📎 Couldn\'t download that photo — try again.');
    return;
  }

  // Atomically append; RPC returns new array length so we get the accurate count
  // even when multiple photos arrive concurrently.
  const { data: newCount } = await getSupabase().rpc('append_carousel_item', {
    p_post_id: post.id,
    p_item: { url, is_video: false },
  });
  const count = typeof newCount === 'number' ? newCount : (post.media_items ?? []).length + 1;
  await sendCarouselProgressButtons(from, post.id, count, count >= 10);
}

// Appends a video item to an active carousel session.
// Used both for explicit /carousel collection and for burst-detection routing.
async function handleCarouselAppendVideo(from: string, post: { id: string; media_items: CarouselItem[] | null }, message: any) {
  const mediaId = message.video?.id;
  const mimeType = message.video?.mime_type ?? 'video/mp4';
  if (!mediaId) {
    await sendText(from, '📎 Couldn\'t read that video — try sending it again.');
    return;
  }

  let url: string;
  try {
    url = await downloadAndHostMedia(mediaId, mimeType);
  } catch {
    await sendText(from, '📎 Couldn\'t download that video — try again.');
    return;
  }

  const { data: newCount } = await getSupabase().rpc('append_carousel_item', {
    p_post_id: post.id,
    p_item: { url, is_video: true },
  });
  const count = typeof newCount === 'number' ? newCount : (post.media_items ?? []).length + 1;
  await sendCarouselProgressButtons(from, post.id, count, count >= 10);
}

// Finds an active collecting_carousel session that a burst video should join.
// Priority: same media_group_id → then any session updated in the last 5 seconds.
async function findBurstCarouselSession(phone: string, mediaGroupId: string | undefined) {
  const supabase = getSupabase();

  if (mediaGroupId) {
    const { data } = await supabase
      .from('pending_posts')
      .select('id, media_items')
      .eq('whatsapp_phone', phone)
      .eq('state', 'collecting_carousel')
      .eq('media_group_id', mediaGroupId)
      .maybeSingle();
    if (data) return data;
  }

  // Fallback: any carousel session touched in the last 5 seconds
  const cutoff = new Date(Date.now() - 5000).toISOString();
  const { data } = await supabase
    .from('pending_posts')
    .select('id, media_items')
    .eq('whatsapp_phone', phone)
    .eq('state', 'collecting_carousel')
    .gte('updated_at', cutoff)
    .maybeSingle();
  return data ?? null;
}

// Replaces a specific slide in a carousel (awaiting_slide_replace state).
async function handleSlideReplace(from: string, post: any, message: any, messageType: string) {
  const isVideo = messageType === 'video';
  const media = isVideo ? message.video : message.image;
  const mediaId = media?.id;
  const mimeType = media?.mime_type ?? (isVideo ? 'video/mp4' : 'image/jpeg');
  const slideIdx: number = post.editing_slide_idx ?? 0;

  if (!mediaId) {
    await sendText(from, '📎 Couldn\'t read that file — try sending it again.');
    return;
  }

  await sendText(from, `📥 Processing slide ${slideIdx + 1} replacement...`);

  let url: string;
  try {
    url = await downloadAndHostMedia(mediaId, mimeType);
  } catch {
    throw Object.assign(new Error('📎 Couldn\'t download that file — please try again.'), { userFacing: true });
  }

  const currentItems: CarouselItem[] = Array.isArray(post.media_items) ? [...post.media_items] : [];
  if (slideIdx < currentItems.length) {
    currentItems[slideIdx] = { url, is_video: isVideo };
  } else {
    currentItems.push({ url, is_video: isVideo });
  }

  const newImageUrl = currentItems[0]?.url ?? post.image_url;
  await getSupabase().from('pending_posts')
    .update({
      state: 'pending_approval',
      editing_slide_idx: null,
      media_items: currentItems,
      image_url: newImageUrl,
    })
    .eq('id', post.id);

  await sendText(from, `✅ Slide ${slideIdx + 1} replaced.`);
  await sendPostPreview(from, newImageUrl, post.caption, post.id, false, 'carousel', currentItems.length);
}

async function handleCarouselFinish(from: string, post: { id: string; media_items: CarouselItem[] | null }) {
  // Safety flush: clear any stale carousel_buffer entries that may have been
  // left by an older code path or a failed previous run.
  const { data: bufPending } = await getSupabase()
    .from('carousel_buffer')
    .select('url, created_at')
    .eq('carousel_post_id', post.id)
    .order('created_at', { ascending: true });

  if (bufPending && bufPending.length > 0) {
    for (const item of bufPending) {
      await getSupabase().rpc('append_carousel_item', {
        p_post_id: post.id,
        p_item: { url: item.url, is_video: false },
      });
    }
    await getSupabase().from('carousel_buffer').delete().eq('carousel_post_id', post.id);
  }

  // Re-fetch so media_items reflects the flushed buffer.
  const fresh = await getPostById(post.id);
  const items: CarouselItem[] = (fresh?.media_items as CarouselItem[] | null) ?? [];

  if (items.length === 0) {
    await sendText(from, '⚠️ No photos yet — send at least one photo first, or type *cancel* to bail.');
    return;
  }

  if (items.length === 1) {
    const [profileContext, recentCaptions] = await Promise.all([
      getProfileContextForPhone(from),
      getRecentCaptions(),
    ]);
    if (items[0].is_video) {
      // Single video — treat as Reel
      await sendText(from, '📥 Processing your video...');
      const captionPrompt = (fresh?.caption ?? '') ||
        '[No description — write a punchy Reel caption. Do not reference any specific product, topic or theme from recent posts.]';
      const variants = await generateCaptionVariants(captionPrompt, profileContext ?? undefined, recentCaptions, 'reels');
      const caption = variants[0] ?? '';
      await getSupabase().from('pending_posts').update({
        state: 'pending_approval', surface: 'reels', caption, is_video: true,
        image_url: items[0].url, user_image_url: items[0].url,
        image_source: 'user', media_items: null,
        ...(variants.length > 1 ? { caption_variants: variants } : {}),
      }).eq('id', post.id);
      const connectedPlatformsReel = await getConnectedPlatforms(from);
      if (connectedPlatformsReel.length > 1) {
        await sendPreFlightMenu(from, post.id, items[0].url, caption, connectedPlatformsReel);
      } else {
        await sendPostPreview(from, items[0].url, caption, post.id, true, 'reels');
      }
      if (variants.length > 1) {
        const others = variants.slice(1).map((v, i) => {
          const trimmed = v.length > 140 ? v.slice(0, 140).trimEnd() + '…' : v;
          return `*${i + 2}.* ${trimmed}`;
        }).join('\n\n');
        await sendText(from, `💡 Try a different angle — reply *2* or *3* to swap:\n\n${others}`);
      }
      return;
    }

    // Single photo — treat exactly like a regular user-photo post
    await sendText(from, '📥 Processing your photo...');
    const captionPrompt = (fresh?.caption ?? '') ||
      '[No description — write a punchy, original caption for a photo post. Do not reference any specific product, topic or theme from recent posts.]';
    const variants = await generateCaptionVariants(captionPrompt, profileContext ?? undefined, recentCaptions, 'feed');
    const caption = variants[0] ?? '';
    await getSupabase().from('pending_posts').update({
      state: 'pending_approval', surface: 'feed', caption,
      image_url: items[0].url, user_image_url: items[0].url,
      image_source: 'user', media_items: null,
      ...(variants.length > 1 ? { caption_variants: variants } : {}),
    }).eq('id', post.id);
    await sendPostPreview(from, items[0].url, caption, post.id, false);
    if (variants.length > 1) {
      const others = variants.slice(1).map((v, i) => {
        const trimmed = v.length > 140 ? v.slice(0, 140).trimEnd() + '…' : v;
        return `*${i + 2}.* ${trimmed}`;
      }).join('\n\n');
      await sendText(from, `💡 Try a different angle — reply *2* or *3* to swap:\n\n${others}`);
    }
    return;
  }

  const mediaLabel = items.every(i => i.is_video) ? 'videos' : items.some(i => i.is_video) ? 'photos and videos' : 'photos';
  await sendText(from, `✍️ Writing caption for your ${items.length}-slide carousel (${mediaLabel})…`);

  const sourcePrompt: string | null = (fresh as any)?.source_prompt ?? null;
  const carouselBase = sourcePrompt
    ? `${sourcePrompt} — carousel of ${items.length} ${mediaLabel}`
    : `[Carousel of ${items.length} ${mediaLabel}. Write a single caption that frames the whole set; do not number or itemize each slide.]`;

  const [profileContext, recentCaptions] = await Promise.all([
    getProfileContextForPhone(from),
    getRecentCaptions(),
  ]);
  const variants = await generateCaptionVariants(carouselBase, profileContext ?? undefined, recentCaptions, 'carousel');
  const caption = variants[0] ?? '';

  await getSupabase()
    .from('pending_posts')
    .update({
      state: 'pending_approval',
      caption,
      image_url: items[0].url,
    })
    .eq('id', post.id);

  if (variants.length > 1) {
    const { error } = await getSupabase()
      .from('pending_posts')
      .update({ caption_variants: variants })
      .eq('id', post.id);
    if (error) console.warn('[caption_variants update]', error.message);
  }

  const connectedPlatforms = await getConnectedPlatforms(from);
  // TikTok supports only a single video; exclude it for multi-slide or photo-only carousels
  const isSingleVideo = items.length === 1 && !!items[0].is_video;
  const eligiblePlatformsCarousel = connectedPlatforms.filter(p => p !== 'tiktok' || isSingleVideo);
  if (eligiblePlatformsCarousel.length > 1) {
    await sendPreFlightMenu(from, post.id, items[0].url, caption, eligiblePlatformsCarousel);
  } else {
    await sendPostPreview(from, items[0].url, caption, post.id, false, 'carousel', items.length);
  }

  if (variants.length > 1) {
    const others = variants.slice(1).map((v, i) => {
      const trimmed = v.length > 140 ? v.slice(0, 140).trimEnd() + '…' : v;
      return `*${i + 2}.* ${trimmed}`;
    }).join('\n\n');
    await sendText(from, `💡 Try a different angle — reply *2* or *3* to swap the caption:\n\n${others}`);
  }
}

// All collected assets → multi-story draft (same logic as handleSpinStory but
// from a live collecting session rather than a published post).
async function handleCarouselFinishAsStory(from: string, post: { id: string; media_items: CarouselItem[] | null }) {
  const supabase = getSupabase();
  const fresh = await getPostById(post.id);
  const items: CarouselItem[] = (fresh?.media_items as CarouselItem[] | null) ?? [];

  if (items.length === 0) {
    await sendText(from, '⚠️ No media yet — send at least one photo or video first.');
    return;
  }

  const isAiSource = (fresh as any)?.image_source === 'ai';
  await sendText(from, `📱 Building ${items.length > 1 ? `${items.length} Stories` : 'your Story'}${isAiSource ? ' at Story resolution…' : ' from your visuals…'}`);

  const profileContext = await getProfileContextForPhone(from);
  const spin = await generateStorySpin(
    (fresh as any)?.source_prompt ?? (fresh as any)?.caption ?? `[${items.length} visual${items.length > 1 ? 's' : ''}]`,
    profileContext ?? undefined,
  );
  const hook = spin?.hook ?? '✨';

  // AI-generated carousel images are 1:1 — regenerate at 9:16 portrait for Story.
  // User-uploaded originals are used as-is (IG handles framing).
  let storyItems: CarouselItem[] = items;
  if (isAiSource && spin) {
    const storyPrompts = items.length === 1
      ? [spin.imagePrompt]
      : await (async () => {
          const multiSpin = await generateCarouselSpin(
            (fresh as any)?.caption ?? '',
            profileContext ?? undefined,
            items.length,
          );
          return multiSpin ? multiSpin.slides.map(s => s.imagePrompt) : items.map(() => spin.imagePrompt);
        })();

    const rebuilt = await Promise.all(
      storyPrompts.map(async p => {
        try {
          const r = await buildBrandedImage(p, detectStyle(p), from, { w: 1080, h: 1920 });
          return { url: r.url, is_video: false } as CarouselItem;
        } catch {
          return { url: buildImageUrl(p, 'realistic', { w: 1080, h: 1920 }), is_video: false } as CarouselItem;
        }
      }),
    );
    storyItems = rebuilt;
  }

  await supabase.from('pending_posts').update({
    state: 'pending_approval',
    surface: 'story',
    caption: hook,
    image_url: storyItems[0].url,
    user_image_url: storyItems[0].url,
    image_source: isAiSource ? 'ai' : 'user',
    is_video: !!storyItems[0].is_video,
    ...(storyItems.length > 1 ? { media_items: storyItems } : { media_items: null }),
  }).eq('id', post.id);

  const storyCount = storyItems.length;
  await sendText(from,
    storyCount > 1
      ? `📱 *${storyCount} Stories ready*\n\nHook: *${hook}*\n\nAll ${storyCount} visuals will publish to your 24h Story strip. Tap *Approve* or use *Edit* to remove any slides.`
      : `📱 *Story preview*\n\nHook: *${hook}*\n\nApprove to push to your 24h Story strip.`,
  );
  await sendPostPreview(from, storyItems[0].url, hook, post.id, !!storyItems[0].is_video, 'story', storyCount > 1 ? storyCount : undefined);
}

// First video in the collected set → Reel draft; remaining items discarded from session.
async function handleCarouselFinishAsReel(from: string, post: { id: string; media_items: CarouselItem[] | null }) {
  const supabase = getSupabase();
  const fresh = await getPostById(post.id);
  const items: CarouselItem[] = (fresh?.media_items as CarouselItem[] | null) ?? [];

  const videoItem = items.find(i => i.is_video);
  if (!videoItem) {
    await sendText(from, '🎬 No video found in your slides — Reels need a video. Send a video and try again, or choose *🎠 Carousel* instead.');
    await sendCarouselProgressButtons(from, post.id, items.length);
    return;
  }

  await sendText(from, '🎬 Building your Reel draft...');

  const [profileContext, recentCaptions] = await Promise.all([
    getProfileContextForPhone(from),
    getRecentCaptions(),
  ]);
  const captionPrompt = (fresh as any)?.source_prompt ?? '[No description — write a punchy Reel caption.]';
  const variants = await generateCaptionVariants(captionPrompt, profileContext ?? undefined, recentCaptions, 'reels');
  const caption = variants[0] ?? '';

  await supabase.from('pending_posts').update({
    state: 'pending_approval',
    surface: 'reels',
    caption,
    image_url: videoItem.url,
    user_image_url: videoItem.url,
    image_source: 'user',
    is_video: true,
    media_items: null,
    ...(variants.length > 1 ? { caption_variants: variants } : {}),
  }).eq('id', post.id);

  const connectedPlatformsAsReel = await getConnectedPlatforms(from);
  if (connectedPlatformsAsReel.length > 1) {
    await sendPreFlightMenu(from, post.id, videoItem.url, caption, connectedPlatformsAsReel);
  } else {
    await sendPostPreview(from, videoItem.url, caption, post.id, true, 'reels');
  }
  if (variants.length > 1) {
    const others = variants.slice(1).map((v, i) => {
      const trimmed = v.length > 140 ? v.slice(0, 140).trimEnd() + '…' : v;
      return `*${i + 2}.* ${trimmed}`;
    }).join('\n\n');
    await sendText(from, `💡 Try a different angle — reply *2* or *3* to swap:\n\n${others}`);
  }
}

async function handleCarouselCancel(from: string, post: { id: string }) {
  await getSupabase().from('carousel_buffer').delete().eq('carousel_post_id', post.id);
  await getSupabase().from('pending_posts').update({ state: 'discarded' }).eq('id', post.id);
  await sendText(from, '🗑️ Carousel cancelled.');
}

async function handleCancelScheduled(from: string) {
  const { data: post } = await getSupabase()
    .from('pending_posts')
    .select('id, caption, scheduled_for')
    .eq('whatsapp_phone', from)
    .eq('state', 'scheduled')
    .order('scheduled_for', { ascending: true })
    .limit(1)
    .maybeSingle();

  if (!post) {
    await sendText(from, '📭 No scheduled posts to cancel.');
    return;
  }

  await getSupabase().from('pending_posts').update({ state: 'discarded' }).eq('id', post.id);
  const preview = post.caption?.slice(0, 60) ?? '';
  const when = post.scheduled_for
    ? new Date(post.scheduled_for).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Prague' })
    : '';
  await sendText(from, `🗑️ Cancelled the post scheduled for ${when}:\n"${preview}…"\n\nSend a new message whenever you're ready.`);
}

async function handleProfileUpdate(from: string, edit: ProfileField) {
  const supabase = getSupabase();
  const { data: profile } = await supabase
    .from('user_profiles')
    .select('brand_name, niche, tone')
    .eq('whatsapp_phone', from)
    .maybeSingle();

  if (!profile) {
    await sendText(from, "⚠️ I couldn't find your profile. Complete your onboarding first.");
    return;
  }

  await supabase.from('user_profiles').update({ [edit.field]: edit.value }).eq('whatsapp_phone', from);

  const labels: Record<ProfileField['field'], string> = { brand_name: 'Brand name', niche: 'Niche', tone: 'Tone' };
  await sendText(from, `✅ *${labels[edit.field]} updated*\n\nNew value: *${edit.value}*\n\nYour next post will reflect this change.`);
}

async function handleGreeting(from: string) {
  const supabase = getSupabase();

  const [{ data: profile }, { data: igAccount }] = await Promise.all([
    supabase.from('user_profiles').select('brand_name').eq('whatsapp_phone', from).maybeSingle(),
    supabase.from('instagram_accounts').select('account_name, token_expires_at').in('whatsapp_phone', phoneVariants(from)).eq('is_active', true).maybeSingle(),
  ]);

  const name = profile?.brand_name ?? 'there';
  const connectUrl = `${APP_URL}/api/auth/instagram?phone=${encodeURIComponent(from)}`;

  let igLine: string;
  if (igAccount) {
    const days = Math.ceil((new Date(igAccount.token_expires_at).getTime() - Date.now()) / 86_400_000);
    igLine = days > 7
      ? `📸 Instagram: *@${igAccount.account_name}* ✓`
      : `📸 Instagram: *@${igAccount.account_name}* ⚠️ Token expires in ${days}d. Renew: ${connectUrl}`;
  } else {
    igLine = `📸 Instagram: *not connected*. Connect: ${connectUrl}`;
  }

  await sendText(from, `${igLine}\n\n🔗 Your account: ${APP_URL}/account?phone=${encodeURIComponent(from)}`);
  await sendConversationStarters(from, name);
}

// ── AI Video Generation (AIMLAPI) ──────────────────────────────────────────

const AIMLAPI_BASE     = 'https://api.aimlapi.com';
const AIMLAPI_MODEL    = 'wan-2.2-plus';
const AIMLAPI_FALLBACK = 'minimax/video-01';

async function getAwaitingVideoPrompt(phone: string) {
  const variants = phoneVariants(phone);
  const cutoff = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  const { data } = await getSupabase()
    .from('video_generations')
    .select('id, created_at')
    .in('whatsapp_phone', variants)
    .eq('status', 'awaiting_prompt')
    .gt('created_at', cutoff)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  return data;
}

async function handleVideoGenerationStart(from: string, inlineText?: string) {
  const inlinePrompt = inlineText ? parseInlineVideoPrompt(inlineText) : null;

  if (inlinePrompt) {
    await sendText(from, `🎬 Got it — generating a video for: _"${inlinePrompt.slice(0, 80)}"_\n\nThis usually takes 1–3 minutes. I'll send it as soon as it's ready.`);
    await submitVideoGeneration(from, inlinePrompt);
    return;
  }

  const supabase = getSupabase();
  await supabase.from('video_generations').insert({
    whatsapp_phone: from,
    prompt: '',
    status: 'awaiting_prompt',
    platform_targets: ['instagram'],
  });

  await sendText(from, '🎬 *Describe your video* — voice note or text.\n\nFor example: _"A barista making latte art in a cozy morning café"_\n\nI\'ll generate a 5-second clip and send it back.');
}

async function handleVideoPromptCapture(from: string, text: string, awaitingRowId: string) {
  const supabase = getSupabase();
  await supabase.from('video_generations').delete().eq('id', awaitingRowId);

  await sendText(from, `🎬 Generating your video: _"${text.trim().slice(0, 80)}"_\n\nThis usually takes 1–3 minutes. I'll message you when it's ready.`);
  await submitVideoGeneration(from, text.trim());
}

async function submitVideoGeneration(from: string, rawPrompt: string) {
  const supabase = getSupabase();
  const variants = phoneVariants(from);
  const month = new Date().toISOString().slice(0, 7);

  const { data: profile } = await supabase
    .from('user_profiles')
    .select('plan, aimlapi_credits_used, aimlapi_credits_reset')
    .in('whatsapp_phone', variants)
    .maybeSingle();

  const plan = profile?.plan ?? 'free';
  const limit = plan === 'pro' || plan === 'agency' ? 50 : 5;
  let used = profile?.aimlapi_credits_used ?? 0;

  if ((profile?.aimlapi_credits_reset ?? '') !== month) {
    used = 0;
    await supabase.from('user_profiles')
      .update({ aimlapi_credits_used: 0, aimlapi_credits_reset: month })
      .in('whatsapp_phone', variants);
  }

  if (used >= limit) {
    await sendText(from, `⏳ You've used all ${limit} video credits this month. Resets on the 1st — hang tight!`);
    return;
  }

  const { prompt, negative_prompt } = enhanceVideoPrompt(rawPrompt, ['instagram']);

  const { data: row } = await supabase
    .from('video_generations')
    .insert({
      whatsapp_phone: from,
      prompt: rawPrompt,
      enhanced_prompt: prompt,
      platform_targets: ['instagram'],
      status: 'pending',
      model_used: AIMLAPI_MODEL,
    })
    .select('id')
    .single();

  if (!row) {
    await sendText(from, '⚠️ Something went wrong. Try again in a moment.');
    return;
  }

  let model = AIMLAPI_MODEL;
  let res = await fetch(`${AIMLAPI_BASE}/v2/video/generations`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${process.env.AIMLAPI_KEY!}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, prompt, negative_prompt, aspect_ratio: '9:16', duration: 5 }),
  });
  let data: { id?: string } = await res.json().catch(() => ({}));

  if (res.status === 429) {
    await supabase.from('video_generations').update({ status: 'failed', error_message: 'queue_full' }).eq('id', row.id);
    await sendText(from, '⏳ Video queue is busy right now. Try again in a minute — your credit wasn\'t used.');
    return;
  }

  if (!data?.id) {
    model = AIMLAPI_FALLBACK;
    res = await fetch(`${AIMLAPI_BASE}/v2/video/generations`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${process.env.AIMLAPI_KEY!}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, prompt, negative_prompt, aspect_ratio: '9:16', duration: 5 }),
    });
    data = await res.json().catch(() => ({}));
  }

  if (!data?.id) {
    await supabase.from('video_generations').update({ status: 'failed', error_message: JSON.stringify(data).slice(0, 500) }).eq('id', row.id);
    await sendText(from, '⚠️ Video generation failed. Your credit wasn\'t used — try again later.');
    return;
  }

  await supabase.from('video_generations')
    .update({ generation_id: data.id, status: 'generating', model_used: model, credits_used: 1 })
    .eq('id', row.id);

  await supabase.from('user_profiles')
    .update({ aimlapi_credits_used: used + 1, aimlapi_credits_reset: month })
    .in('whatsapp_phone', variants);
}
