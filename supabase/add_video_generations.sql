-- AIMLAPI video generation tracking.
-- Phone-keyed to match the rest of the codebase (no `organizations` table here).
-- Kept independent of the existing Kling `monthly_video_credits` counters so the
-- two engines don't fight over a shared pool.

create table if not exists video_generations (
  id                uuid primary key default gen_random_uuid(),
  whatsapp_phone    text not null,
  generation_id     text,
  status            text not null default 'pending',  -- pending | generating | completed | failed
  prompt            text not null,
  enhanced_prompt   text,
  video_url         text,
  thumbnail_url     text,
  platform_targets  text[] not null default '{}',
  captions          jsonb,
  model_used        text default 'wan-2.2-plus',
  credits_used      integer default 0,
  error_message     text,
  created_at        timestamptz default now(),
  completed_at      timestamptz
);

create index if not exists idx_video_generations_phone   on video_generations(whatsapp_phone);
create index if not exists idx_video_generations_status  on video_generations(status);
create index if not exists idx_video_generations_created on video_generations(created_at desc);

alter table video_generations enable row level security;

-- All API access is server-side via service role (which bypasses RLS).
-- Block anon/auth roles by default — no policies created.

alter table user_profiles
  add column if not exists aimlapi_credits_used  integer not null default 0,
  add column if not exists aimlapi_credits_reset text    not null default '';  -- YYYY-MM sentinel
