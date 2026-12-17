-- Déise Games: games nights, "I'm in" and scores for the members' area (deisemedia.com/members).
-- Like the other deise_ tables, only the Edge Function "deise-members" (server key) reads or writes these.

create table if not exists public.deise_game_nights (
  id          bigint generated always as identity primary key,
  play_on     date not null,                     -- the night (Irish date)
  starts_at   text check (starts_at ~ '^[0-2][0-9]:[0-5][0-9]$'),  -- e.g. 20:00, optional
  game        text not null check (length(game) between 2 and 80),
  game_url    text check (game_url ~ '^https://'),                  -- e.g. a TC Arcade game page, optional
  note        text check (length(note) <= 300),
  created_at  timestamptz not null default now()
);
create index if not exists deise_game_nights_play_on on public.deise_game_nights (play_on);

create table if not exists public.deise_game_going (
  night_id    bigint not null references public.deise_game_nights (id) on delete cascade,
  user_id     text not null,                     -- Jellyfin user id
  user_name   text not null,
  created_at  timestamptz not null default now(),
  primary key (night_id, user_id)
);

create table if not exists public.deise_game_scores (
  night_id    bigint not null references public.deise_game_nights (id) on delete cascade,
  user_id     text not null,
  user_name   text not null,
  score       bigint not null check (score between 0 and 999999999),  -- each member's best score that night
  updated_at  timestamptz not null default now(),
  primary key (night_id, user_id)
);

alter table public.deise_game_nights enable row level security;
alter table public.deise_game_going  enable row level security;
alter table public.deise_game_scores enable row level security;
revoke all on public.deise_game_nights, public.deise_game_going, public.deise_game_scores
  from public, anon, authenticated;
