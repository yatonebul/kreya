'use client';

import { useEffect, useRef, useState } from 'react';

type Platform = 'instagram' | 'tiktok' | 'youtube_shorts' | 'facebook' | 'linkedin' | 'twitter';

type CaptionBundle = { caption: string; hashtags: string[]; cta: string };

type StatusResp = {
  status: 'pending' | 'generating' | 'completed' | 'failed';
  video_url?: string;
  captions?: Partial<Record<Platform, CaptionBundle>>;
  platform_targets?: Platform[];
  model_used?: string;
  created_at?: string;
};

type HistoryItem = {
  id: string;
  status: StatusResp['status'];
  video_url: string | null;
  thumbnail_url: string | null;
  prompt: string;
  platform_targets: Platform[];
  created_at: string;
};

type CreditsState = { used: number; limit: number; remaining: number; plan: string };

const PLATFORMS: { id: Platform; label: string }[] = [
  { id: 'instagram',      label: 'Instagram' },
  { id: 'tiktok',         label: 'TikTok' },
  { id: 'youtube_shorts', label: 'YouTube Shorts' },
  { id: 'facebook',       label: 'Facebook' },
  { id: 'linkedin',       label: 'LinkedIn' },
  { id: 'twitter',        label: 'X' },
];

const POLL_INTERVAL_MS = 8_000;

function fmtElapsed(ms: number): string {
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')} elapsed`;
}

function firstOfNextMonthLabel(): string {
  const d = new Date();
  const next = new Date(d.getFullYear(), d.getMonth() + 1, 1);
  return next.toLocaleDateString(undefined, { month: 'long', day: 'numeric' });
}

export function VideoGenerator() {
  const [prompt, setPrompt]                 = useState('');
  const [selected, setSelected]             = useState<Platform[]>(['instagram']);
  const [credits, setCredits]               = useState<CreditsState | null>(null);
  const [history, setHistory]               = useState<HistoryItem[]>([]);
  const [dbId, setDbId]                     = useState<string | null>(null);
  const [status, setStatus]                 = useState<StatusResp | null>(null);
  const [error, setError]                   = useState<string | null>(null);
  const [startedAt, setStartedAt]           = useState<number | null>(null);
  const [now, setNow]                       = useState(0);
  const [activeCaption, setActiveCaption]   = useState<Platform | null>(null);

  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const elapsedTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  async function loadList() {
    const res = await fetch('/api/video/list?limit=10');
    if (!res.ok) return;
    const data = await res.json();
    setCredits(data.credits);
    setHistory(data.items ?? []);
  }

  useEffect(() => {
    let cancelled = false;
    fetch('/api/video/list?limit=10')
      .then(r => r.ok ? r.json() : null)
      .then(data => {
        if (cancelled || !data) return;
        setCredits(data.credits);
        setHistory(data.items ?? []);
      });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (!dbId) return;
    pollRef.current = setInterval(async () => {
      const res = await fetch(`/api/video/status?db_id=${dbId}`);
      if (!res.ok) return;
      const data: StatusResp = await res.json();
      setStatus(data);
      if (data.status === 'completed' || data.status === 'failed') {
        if (pollRef.current) clearInterval(pollRef.current);
        if (elapsedTimerRef.current) clearInterval(elapsedTimerRef.current);
        setStartedAt(null);
        loadList();
        if (data.platform_targets && data.platform_targets.length > 0) {
          setActiveCaption(data.platform_targets[0]);
        }
      }
    }, POLL_INTERVAL_MS);

    elapsedTimerRef.current = setInterval(() => setNow(Date.now()), 1000);

    return () => {
      if (pollRef.current) clearInterval(pollRef.current);
      if (elapsedTimerRef.current) clearInterval(elapsedTimerRef.current);
    };
  }, [dbId]);

  function togglePlatform(p: Platform) {
    setSelected(prev => prev.includes(p) ? prev.filter(x => x !== p) : [...prev, p]);
  }

  async function onGenerate() {
    setError(null);
    setStatus(null);
    setDbId(null);

    const res = await fetch('/api/video/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt, platform_targets: selected }),
    });
    const data = await res.json().catch(() => ({}));

    if (!res.ok) {
      if (data.error === 'monthly_limit_reached') setError('monthly_limit_reached');
      else if (data.error === 'generation_queue_full') setError('generation_queue_full');
      else setError('generic');
      return;
    }

    setStartedAt(Date.now());
    setDbId(data.db_id);
    setStatus({ status: 'generating' });
    if (credits) setCredits({ ...credits, used: credits.used + 1, remaining: data.remaining });
  }

  const limitReached = credits && credits.remaining <= 0;
  const canGenerate  = prompt.trim().length > 0 && selected.length > 0 && !limitReached && !dbId;

  const elapsed = startedAt ? Math.max(now - startedAt, 0) : 0;

  return (
    <section className="flex flex-col gap-6 p-6 rounded-2xl" style={{ background: 'var(--surf)', border: '1px solid var(--surf3)' }}>
      <div>
        <h2 className="text-2xl font-bold" style={{ fontFamily: 'var(--font-syne)' }}>Generate a Video</h2>
        <p className="text-sm mt-1" style={{ color: 'var(--muted)', fontFamily: 'var(--font-dm-sans)' }}>
          Describe what you want. We&apos;ll create it.
        </p>
      </div>

      <textarea
        value={prompt}
        onChange={e => setPrompt(e.target.value)}
        rows={3}
        placeholder="Describe your video... e.g. 'A barista making latte art in a cozy morning café'"
        className="w-full p-4 rounded-xl text-sm resize-none focus:outline-none"
        style={{
          background: 'var(--surf2)',
          border: '1px solid var(--surf3)',
          color: 'var(--white)',
          fontFamily: 'var(--font-dm-sans)',
          minHeight: '5rem',
        }}
      />

      <div className="flex flex-wrap gap-2">
        {PLATFORMS.map(p => {
          const on = selected.includes(p.id);
          return (
            <button
              key={p.id}
              type="button"
              onClick={() => togglePlatform(p.id)}
              className="px-3 py-2 rounded-full text-xs font-medium transition"
              style={{
                background:   on ? 'var(--coral)' : 'var(--surf2)',
                color:        on ? 'var(--white)' : 'var(--muted)',
                border:       `1px solid ${on ? 'var(--coral)' : 'var(--surf3)'}`,
                fontFamily:   'var(--font-space-mono)',
              }}
            >
              {p.label}
            </button>
          );
        })}
      </div>

      {credits && (
        <div className="text-sm" style={{ fontFamily: 'var(--font-dm-sans)' }}>
          <span style={{ color: 'var(--coral)', fontWeight: 700 }}>{credits.used}</span>
          <span style={{ color: 'var(--muted)' }}> of {credits.limit} videos used this month</span>
          {limitReached && (
            <div className="text-xs mt-1" style={{ color: 'var(--muted2)' }}>
              Resets on {firstOfNextMonthLabel()}
            </div>
          )}
        </div>
      )}

      {!dbId && (
        <button
          type="button"
          disabled={!canGenerate}
          onClick={onGenerate}
          className="px-6 py-3 rounded-xl font-bold text-base self-start transition disabled:opacity-40 disabled:cursor-not-allowed"
          style={{
            background: 'var(--coral)',
            color: 'var(--white)',
            fontFamily: 'var(--font-syne)',
          }}
        >
          Generate Video
        </button>
      )}

      {dbId && status?.status !== 'completed' && status?.status !== 'failed' && (
        <div className="flex flex-col gap-2 p-4 rounded-xl" style={{ background: 'var(--surf2)', border: '1px solid var(--surf3)' }}>
          <div className="flex items-center gap-3">
            <span className="inline-block w-2 h-2 rounded-full animate-pulse" style={{ background: 'var(--coral)' }} />
            <span style={{ fontFamily: 'var(--font-dm-sans)' }}>Creating your video…</span>
          </div>
          <div className="text-xs" style={{ color: 'var(--muted)', fontFamily: 'var(--font-space-mono)' }}>
            {fmtElapsed(elapsed)} · This usually takes 1–3 minutes
          </div>
        </div>
      )}

      {status?.status === 'completed' && status.video_url && (
        <div className="flex flex-col gap-4">
          <video
            src={status.video_url}
            autoPlay muted loop playsInline
            className="w-full max-w-sm rounded-xl"
            style={{ background: 'var(--ink)' }}
          />

          {status.captions && status.platform_targets && (
            <div className="flex flex-col gap-3">
              <div className="flex flex-wrap gap-2">
                {status.platform_targets.map(p => {
                  const on = activeCaption === p;
                  return (
                    <button
                      key={p}
                      type="button"
                      onClick={() => setActiveCaption(p)}
                      className="px-3 py-1.5 rounded-full text-xs"
                      style={{
                        background: on ? 'var(--coral)' : 'var(--surf2)',
                        color:      on ? 'var(--white)' : 'var(--muted)',
                        border:     `1px solid ${on ? 'var(--coral)' : 'var(--surf3)'}`,
                        fontFamily: 'var(--font-space-mono)',
                      }}
                    >
                      {PLATFORMS.find(x => x.id === p)?.label ?? p}
                    </button>
                  );
                })}
              </div>

              {activeCaption && status.captions[activeCaption] && (
                <CaptionPanel bundle={status.captions[activeCaption]!} />
              )}

              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => { setDbId(null); setStatus(null); }}
                  className="px-4 py-2 rounded-xl text-sm"
                  style={{
                    background: 'var(--surf2)',
                    color: 'var(--white)',
                    border: '1px solid var(--surf3)',
                    fontFamily: 'var(--font-dm-sans)',
                  }}
                >
                  Generate another
                </button>
                <button
                  type="button"
                  disabled
                  className="px-4 py-2 rounded-xl text-sm opacity-40 cursor-not-allowed"
                  style={{
                    background: 'var(--coral)',
                    color: 'var(--white)',
                    fontFamily: 'var(--font-dm-sans)',
                  }}
                  title="Publish flow wires up in next sprint"
                >
                  Publish Now
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {error === 'generation_queue_full' && (
        <p className="text-sm" style={{ color: 'var(--gold)' }}>Our video queue is busy. Try again in a minute.</p>
      )}
      {error === 'monthly_limit_reached' && (
        <p className="text-sm" style={{ color: 'var(--muted)' }}>Monthly limit reached. Resets on {firstOfNextMonthLabel()}.</p>
      )}
      {(error === 'generic' || status?.status === 'failed') && (
        <p className="text-sm" style={{ color: 'var(--rose)' }}>
          Something went wrong. Your video credit hasn&apos;t been used.
        </p>
      )}

      {history.length > 0 && (
        <div className="flex flex-col gap-3">
          <h3 className="text-sm font-semibold uppercase tracking-widest" style={{ fontFamily: 'var(--font-space-mono)', color: 'var(--muted)' }}>
            Your Recent Videos
          </h3>
          <div className="flex gap-3 overflow-x-auto pb-2">
            {history.map(h => (
              <div
                key={h.id}
                className="shrink-0 w-32 rounded-xl overflow-hidden"
                style={{ background: 'var(--surf2)', border: '1px solid var(--surf3)' }}
              >
                {h.video_url ? (
                  <video src={h.video_url} muted loop playsInline className="w-full h-44 object-cover" />
                ) : (
                  <div className="w-full h-44 flex items-center justify-center text-xs" style={{ color: 'var(--muted2)' }}>
                    {h.status}
                  </div>
                )}
                <div className="p-2 text-[10px]" style={{ color: 'var(--muted)', fontFamily: 'var(--font-space-mono)' }}>
                  {new Date(h.created_at).toLocaleDateString()}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
}

function CaptionPanel({ bundle }: { bundle: CaptionBundle }) {
  const [copied, setCopied] = useState(false);
  const full = `${bundle.caption}\n\n${bundle.hashtags.map(h => `#${h.replace(/^#/, '')}`).join(' ')}`;

  async function copy() {
    await navigator.clipboard.writeText(full);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  }

  return (
    <div className="p-4 rounded-xl flex flex-col gap-2" style={{ background: 'var(--surf2)', border: '1px solid var(--surf3)' }}>
      <p className="text-sm" style={{ color: 'var(--white)', fontFamily: 'var(--font-dm-sans)' }}>{bundle.caption}</p>
      {bundle.hashtags.length > 0 && (
        <p className="text-xs" style={{ color: 'var(--muted)', fontFamily: 'var(--font-space-mono)' }}>
          {bundle.hashtags.map(h => `#${h.replace(/^#/, '')}`).join(' ')}
        </p>
      )}
      {bundle.cta && (
        <p className="text-xs italic" style={{ color: 'var(--muted)', fontFamily: 'var(--font-dm-sans)' }}>{bundle.cta}</p>
      )}
      <button
        type="button"
        onClick={copy}
        className="self-start mt-1 px-3 py-1 rounded text-xs"
        style={{
          background: copied ? 'var(--mint)' : 'var(--surf3)',
          color: 'var(--white)',
          fontFamily: 'var(--font-space-mono)',
        }}
      >
        {copied ? 'Copied' : 'Copy Caption'}
      </button>
    </div>
  );
}
