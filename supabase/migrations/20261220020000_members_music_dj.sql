-- Déise Sounds Auto DJ (spec of 20 Dec 2026):
--   1. extra measurements from music_facts.py v7: energy 1-10, steady beat, sections (intro end, drops,
--      breakdowns, outro start), which key detector was used. One small json object per song.
--   2. hand fixes from the Track Check page, kept in their own table so a re-scan never undoes one.
-- Safe to run more than once. Only the deise-members function (service role) reads and writes these.

alter table public.deise_music_facts add column if not exists extra jsonb;

create table if not exists public.deise_music_fix (
  k          text primary key,             -- page songKey: artist|title (same as deise_music_facts.k)
  bpm        real,                         -- hand BPM (x2 / /2 / tap)
  bar        real,                         -- hand first downbeat, seconds
  mkey       text,                         -- hand Camelot key, e.g. 8A ('?' = key unknown on purpose)
  energy     smallint,                     -- hand energy 1-10
  style      text,                         -- style id from the styles list
  style2     text,                         -- second style (makes the song a bridge between two styles)
  cue_in     smallint,                     -- preferred mix-in bar (from the first downbeat)
  cue_out    smallint,                     -- preferred mix-out bar
  steady     boolean,                      -- hand override of the steady-beat flag
  checked    boolean not null default false,
  skip       boolean not null default false, -- never play in Auto DJ
  note       text,
  updated_by text,
  updated_at timestamptz not null default now()
);
alter table public.deise_music_fix enable row level security;
