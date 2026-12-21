-- Déise Sounds: the detailed 3-band waveform of each song, for the DJ decks' big scrolling waveforms
-- (bass, mids and highs in their own colours, like club DJ screens). music_facts.py --waves measures it:
-- 10 slices a second, each slice 2 characters (base64url, 12 bits: bass, mid and high at 0-15).
-- About 5 KB of text a song before Postgres compresses it. Kept apart from deise_music_facts so the
-- facts the jukebox reads stay small; the page fetches one song's waveform when it goes on a deck.
-- Safe to run more than once.

create table if not exists public.deise_music_waves (
  k          text not null,                -- page songKey: artist|title (as in deise_music_facts)
  len        integer not null,             -- length in whole seconds
  w          text not null,                -- the slices
  updated_at timestamptz not null default now(),
  primary key (k, len)
);

-- Only the deise-members function (service role) reads and writes it
alter table public.deise_music_waves enable row level security;
