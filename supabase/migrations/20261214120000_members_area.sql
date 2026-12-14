-- Déise members' area (deisemedia.com/members).
-- Everything here is read and written only by the Edge Function "deise-members"
-- with the server key: no table is reachable from the browser.

create table if not exists public.deise_sessions (
  token_hash  text primary key,                 -- sha256 of the session token the browser holds
  user_id     text not null,                    -- Jellyfin user id
  user_name   text not null,
  is_admin    boolean not null default false,
  is_kid      boolean not null default false,
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null
);
create index if not exists deise_sessions_expires on public.deise_sessions (expires_at);

create table if not exists public.deise_requests (
  id          bigint generated always as identity primary key,
  user_id     text not null,
  user_name   text not null,
  tmdb_id     integer not null,
  media_type  text not null check (media_type in ('movie', 'tv')),
  title       text not null,
  year        text,
  poster_path text,
  status      text not null default 'asked' check (status in ('asked', 'approved', 'declined', 'ready')),
  decide_hash text,                             -- sha256 of the one-time key in the owner's email
  created_at  timestamptz not null default now(),
  decided_at  timestamptz
);
create unique index if not exists deise_requests_one_open
  on public.deise_requests (tmdb_id, media_type) where status in ('asked', 'approved');

create table if not exists public.deise_picks (
  item_id     text not null,                    -- Jellyfin item id
  item_name   text not null,
  user_id     text not null,
  created_at  timestamptz not null default now(),
  primary key (item_id, user_id)
);

create table if not exists public.deise_notices (
  id          bigint generated always as identity primary key,
  body        text not null check (length(body) <= 500),
  show_until  date,                             -- leave empty to keep showing
  created_at  timestamptz not null default now()
);

create table if not exists public.deise_invite_requests (
  id          bigint generated always as identity primary key,
  user_id     text not null,
  user_name   text not null,
  friend_name text not null,
  note        text,
  created_at  timestamptz not null default now()
);

create table if not exists public.deise_settings (
  key         text primary key,                 -- 'featured', 'tmdb_list_token', 'tmdb_list_id', 'tmdb_request_token'
  value       jsonb not null,
  updated_at  timestamptz not null default now()
);

alter table public.deise_sessions        enable row level security;
alter table public.deise_requests        enable row level security;
alter table public.deise_picks           enable row level security;
alter table public.deise_notices         enable row level security;
alter table public.deise_invite_requests enable row level security;
alter table public.deise_settings        enable row level security;
revoke all on public.deise_sessions, public.deise_requests, public.deise_picks,
              public.deise_notices, public.deise_invite_requests, public.deise_settings
  from public, anon, authenticated;
