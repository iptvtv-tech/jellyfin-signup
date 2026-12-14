-- Members can ask for a whole film collection (e.g. Lethal Weapon); approving adds its missing films.
alter table public.deise_requests drop constraint if exists deise_requests_media_type_check;
alter table public.deise_requests add constraint deise_requests_media_type_check
  check (media_type in ('movie', 'tv', 'collection'));
alter table public.deise_requests add column if not exists parts integer[];  -- TMDb ids of a collection's films
