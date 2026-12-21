-- Déise Sounds Auto DJ learns from each member (owner picked "Learn from me first", 21 Dec 2026):
-- every mix done by hand on the decks, every thumbs up/down in Set & log, and every record skipped soon
-- after a mix is one small lesson. Kept per member, so the PC, the phone and the decks all learn from
-- the same history. Only the deise-members function (service role) reads and writes it.
-- Safe to run more than once.

create table if not exists public.deise_dj_lessons (
  id         bigserial primary key,
  user_id    text not null,                -- Jellyfin user id
  lid        text not null,                -- the page's id for the lesson (a vote can be changed: same lid)
  lesson     jsonb not null,               -- { t: mix|vote|skip, at, a, b, aa, ba, out, in, bars, secs, bass, v, during }
  created_at timestamptz not null default now(),
  unique (user_id, lid)
);
create index if not exists deise_dj_lessons_user on public.deise_dj_lessons (user_id, id desc);
alter table public.deise_dj_lessons enable row level security;
