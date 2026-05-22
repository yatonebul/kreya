import Anthropic from '@anthropic-ai/sdk';

const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY! });

export type PlatformTarget =
  | 'instagram'
  | 'tiktok'
  | 'youtube_shorts'
  | 'linkedin'
  | 'facebook'
  | 'twitter';

const PLATFORM_HINTS: Record<PlatformTarget, string> = {
  instagram:      'vertical 9:16 frame, Instagram Reels aesthetic, vibrant colours',
  tiktok:         'vertical 9:16 frame, TikTok style, high energy, dynamic motion',
  youtube_shorts: 'vertical 9:16 frame, YouTube Shorts pacing, clear focal point',
  linkedin:       'professional composed tone, clean neutral background',
  facebook:       'warm engaging visuals, relatable everyday scene',
  twitter:        'punchy visual, fast motion, bold contrast',
};

const QUALITY_SUFFIX =
  'cinematic lighting, smooth camera motion, high quality, photorealistic, ' +
  '4K resolution, no text, no subtitles, no watermarks, no logos';

const NEGATIVE_PROMPT =
  'text overlays, watermark, blurry motion, distorted hands, subtitle, logo, ' +
  'low quality, pixelated, overexposed, underexposed, static, jumpcut';

export function enhanceVideoPrompt(rawPrompt: string, platformTargets: PlatformTarget[] = []) {
  const platformHint = platformTargets
    .map(p => PLATFORM_HINTS[p] ?? '')
    .filter(Boolean)
    .join(', ');

  return {
    prompt: [rawPrompt.trim(), platformHint, QUALITY_SUFFIX].filter(Boolean).join('. '),
    negative_prompt: NEGATIVE_PROMPT,
  };
}

export type CaptionBundle = {
  caption: string;
  hashtags: string[];
  cta: string;
};

const CAPTION_SYSTEM = `You are Kreya's caption writer for short-form video content.
Given a video description and target platforms, write optimised captions for each platform.

Respond ONLY in valid JSON. No markdown, no preamble, no explanation.

Output shape:
{
  "instagram":      { "caption": "...", "hashtags": ["..."], "cta": "..." },
  "tiktok":         { "caption": "...", "hashtags": ["..."], "cta": "..." },
  "youtube_shorts": { "caption": "...", "hashtags": ["..."], "cta": "..." },
  "linkedin":       { "caption": "...", "hashtags": ["..."], "cta": "..." },
  "facebook":       { "caption": "...", "hashtags": ["..."], "cta": "..." },
  "twitter":        { "caption": "...", "hashtags": ["..."], "cta": "..." }
}

Platform rules:
- instagram / tiktok: casual tone, emoji allowed, caption max 150 chars
- linkedin: professional, no emoji, caption max 200 chars
- twitter: entire tweet including hashtags max 240 chars
- youtube_shorts: include main keyword in first 5 words of caption
- all: 5-8 relevant specific hashtags (not generic like #viral)
- cta: one sentence, starts with an action verb, no exclamation mark

Only include keys for platforms present in the platform_targets list.
Omit all other platforms from the JSON entirely.`;

function stripFences(s: string): string {
  return s.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
}

export async function generateVideoCaptions(
  rawPrompt: string,
  platformTargets: PlatformTarget[],
): Promise<Partial<Record<PlatformTarget, CaptionBundle>>> {
  const msg = await anthropic.messages.create({
    model: 'claude-sonnet-4-6',
    max_tokens: 900,
    system: CAPTION_SYSTEM,
    messages: [
      {
        role: 'user',
        content: `Video description: ${rawPrompt}\nPlatform targets: ${platformTargets.join(', ')}`,
      },
    ],
  });

  const text = msg.content
    .map(c => (c.type === 'text' ? c.text : ''))
    .join('');

  try {
    return JSON.parse(stripFences(text));
  } catch {
    return {};
  }
}
