-- Monthly invite codes, emailed to the owner only.
-- Run this whole file once in the Supabase SQL Editor, AFTER deploying the updated
-- jellyfin-account function and setting the INVITE_EMAIL_TO secret.

create extension if not exists pg_cron;
create extension if not exists pg_net;

-- A random secret that only the database and the Edge Function (via the service role) can read.
-- Nobody has to copy or paste it.
create table if not exists public.jellyfin_settings (
  key   text primary key,
  value text not null
);
alter table public.jellyfin_settings enable row level security;
revoke all on public.jellyfin_settings from public, anon, authenticated;

insert into public.jellyfin_settings (key, value)
values ('rotate_secret', replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''))
on conflict (key) do nothing;

create or replace function public.jellyfin_rotate_secret()
returns text language sql security definer set search_path = public as $$
  select value from public.jellyfin_settings where key = 'rotate_secret';
$$;
revoke all on function public.jellyfin_rotate_secret() from public, anon, authenticated;
grant execute on function public.jellyfin_rotate_secret() to service_role;

-- Ask the Edge Function to make a new code and email it to the owner.
-- Also handy by hand: run   select public.send_jellyfin_invite_now();   for a fresh code any time.
create or replace function public.send_jellyfin_invite_now()
returns bigint language sql security definer set search_path = public, extensions as $$
  select net.http_post(
    url     := 'https://gxtawdtcaouqhptoimbv.supabase.co/functions/v1/jellyfin-account',
    headers := jsonb_build_object('Content-Type', 'application/json'),
    body    := jsonb_build_object('action', 'rotate-invite',
                                  'secret', (select value from public.jellyfin_settings where key = 'rotate_secret'))
  );
$$;
revoke all on function public.send_jellyfin_invite_now() from public, anon, authenticated;

-- 08:00 UTC on the 1st of every month (08:00 in winter, 09:00 in summer, UK time).
select cron.unschedule('jellyfin-monthly-invite')
where exists (select 1 from cron.job where jobname = 'jellyfin-monthly-invite');
select cron.schedule('jellyfin-monthly-invite', '0 8 1 * *', $$select public.send_jellyfin_invite_now();$$);

-- To stop it:   select cron.unschedule('jellyfin-monthly-invite');
-- To see codes: select code, used_count, max_uses, expires_at from public.jellyfin_invites
--               where note like 'monthly %' order by created_at desc;
