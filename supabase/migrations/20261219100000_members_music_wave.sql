-- Déise Sounds: a small loudness sketch of each song (400 characters: 200 slices of level + bass share)
-- for the DJ decks' track picture. Sent by music_facts.py with the other measurements. Safe to run more than once.
alter table public.deise_music_facts add column if not exists wave text;
