-- Déise Games: scores from TC Arcade games played inside the members' cabinet (deisemedia.com/members/games/).
-- The game sends its TC Arcade run ticket (game_sessions.id); deise-members checks it like submit_score_v2
-- and records the score here for the signed-in member. One row per run ticket. Safe to run more than once.

create table if not exists public.deise_arcade_scores (
  session     uuid primary key,                 -- TC Arcade run ticket (public.game_sessions.id)
  user_id     text not null,                    -- Jellyfin user id
  user_name   text not null,
  game        text not null,                    -- TC Arcade game id
  mode        text not null default 'normal',
  score       integer not null check (score >= 0),
  level       integer not null default 1,
  duration_ms integer,
  created_at  timestamptz not null default now()
);
create index if not exists deise_arcade_scores_game on public.deise_arcade_scores (game, mode, score desc);
create index if not exists deise_arcade_scores_user on public.deise_arcade_scores (user_id, game);

-- Only the deise-members function (service role) reads and writes it
alter table public.deise_arcade_scores enable row level security;
