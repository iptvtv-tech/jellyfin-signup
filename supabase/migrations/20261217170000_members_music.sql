-- Déise Sounds: members can ask for an artist (by MusicBrainz id) from the Sounds room.
-- Approved artists are read by Lidarr from the deise-members function (GET ?lidarr=<key>).
-- Safe to run more than once.

alter table public.deise_requests add column if not exists mbid text;   -- MusicBrainz artist id, for media_type 'artist'
alter table public.deise_requests alter column tmdb_id drop not null;   -- artists have no TMDb id

alter table public.deise_requests drop constraint if exists deise_requests_media_type_check;
alter table public.deise_requests add constraint deise_requests_media_type_check
  check (media_type in ('movie', 'tv', 'collection', 'artist'));

alter table public.deise_requests drop constraint if exists deise_requests_ids_check;
alter table public.deise_requests add constraint deise_requests_ids_check
  check (case when media_type = 'artist'
              then mbid ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' and tmdb_id is null
              else tmdb_id is not null end);

-- One open request per artist, like films
create unique index if not exists deise_requests_one_open_artist
  on public.deise_requests (mbid) where media_type = 'artist' and status in ('asked', 'approved');
