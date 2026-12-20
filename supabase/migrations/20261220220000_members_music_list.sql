-- Déise Sounds: the whole music library as one list, built on the server once a night.
-- Searching, Pick for me, shuffles and the first song of a mix then happen in the member's browser,
-- and Jellyfin (on the busy seedbox) is only asked to play the songs.
--
-- How it works: between 03:00 and 06:59 UTC (03:00-06:59 UK in winter, 04:00-07:59 in summer) the
-- database asks the deise-members function every 3 minutes to take one step. A step reads pages of
-- songs, then albums, then artists from Jellyfin (unsorted pages, about a second each), keeps each page
-- in deise_music_list_parts, and when all are in packs them into one compressed list in
-- deise_music_list. Once a list is less than 20 hours old the steps do nothing until the next night.
--
-- By hand:  select public.deise_music_list_step();   (one step now; run it again until it says done)
--           select ver, songs, built_at from public.deise_music_list;
-- To stop:  select cron.unschedule('deise-music-list');
-- Safe to run more than once. Run it BEFORE deploying the deise-members function that uses it.

create extension if not exists pg_cron;
create extension if not exists pg_net;

create table if not exists public.deise_music_list_parts (
  build      text     not null,           -- which build this page belongs to
  kind       text     not null,           -- 'songs' | 'albums' | 'artists'
  part       integer  not null,           -- page number
  rows       jsonb    not null,
  primary key (build, kind, part)
);

create table if not exists public.deise_music_list (
  id         smallint primary key default 1 check (id = 1),
  ver        text        not null,        -- changes with every new list; the page keeps its copy until it does
  songs      integer     not null,
  albums     integer     not null,
  built_at   timestamptz not null default now(),
  gz         text        not null         -- the list: JSON, gzip, base64
);

alter table public.deise_music_list_parts enable row level security;
alter table public.deise_music_list       enable row level security;
revoke all on public.deise_music_list_parts, public.deise_music_list from public, anon, authenticated;

-- A random key that only the database and the function (service role) can read; nobody copies it.
insert into public.deise_settings (key, value)
values ('music_list_cron', to_jsonb(replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', '')))
on conflict (key) do nothing;

create or replace function public.deise_music_list_step()
returns bigint language sql security definer set search_path = public, extensions as $$
  select net.http_post(
    url     := 'https://gxtawdtcaouqhptoimbv.supabase.co/functions/v1/deise-members',
    headers := jsonb_build_object('Content-Type', 'application/json'),
    body    := jsonb_build_object('action', 'music-list-step',
                                  'key', (select value #>> '{}' from public.deise_settings where key = 'music_list_cron')),
    timeout_milliseconds := 150000
  );
$$;
revoke all on function public.deise_music_list_step() from public, anon, authenticated;

select cron.unschedule('deise-music-list')
where exists (select 1 from cron.job where jobname = 'deise-music-list');
select cron.schedule('deise-music-list', '*/3 3-6 * * *', $$select public.deise_music_list_step();$$);
