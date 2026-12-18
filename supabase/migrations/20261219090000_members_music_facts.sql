-- Déise Sounds: what the server's music scan (music_facts.py) measured for each song, so the jukebox can
-- blend on the beat, level loudness and pick songs by tempo, key and energy. One row per song name + length.
-- The scan only sends measurements (no file names or paths). Safe to run more than once.

create table if not exists public.deise_music_facts (
  k          text not null,                -- page songKey: artist|title, lower case, letters and digits only
  len        integer not null,             -- length in whole seconds
  bpm        real not null,                -- tempo
  bpm_conf   real,                         -- 0-1 how sure the scan is
  beat       real,                         -- seconds to the first beat
  bar        real,                         -- seconds to the first downbeat (the "1" of 1-2-3-4)
  lufs       real,                         -- loudness (EBU R128 integrated)
  lead_in    real,                         -- seconds of silence at the start
  outro      real,                         -- seconds where the outro starts
  ends       real,                         -- seconds where the sound ends (before trailing silence)
  mkey       text,                         -- Camelot key, e.g. 8A
  key_conf   real,
  energy     smallint,                     -- 0-100, ranked within the library
  updated_at timestamptz not null default now(),
  primary key (k, len)
);

-- Only the deise-members function (service role) reads and writes it
alter table public.deise_music_facts enable row level security;
