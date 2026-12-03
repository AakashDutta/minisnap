-- MiniSnap capacity, QR reservation state, and admin photo indexing.
-- Run this once in the Supabase SQL Editor before deploying the updated Edge Function.

begin;

-- Existing sessions remain valid; the new default marks them as already uploaded.
alter table public.photo_sessions
  add column if not exists status text not null default 'ready';

do $$
begin
  if not exists (
    select 1
    from pg_constraint
    where conname = 'photo_sessions_status_check'
      and conrelid = 'public.photo_sessions'::regclass
  ) then
    alter table public.photo_sessions
      add constraint photo_sessions_status_check
      check (status in ('uploading', 'ready', 'failed'));
  end if;
end
$$;

-- Helps the admin dashboard retrieve the newest photo sessions quickly
-- and makes expiry cleanup efficient as the event grows.
create index if not exists photo_sessions_created_at_desc_idx
  on public.photo_sessions (created_at desc);

create index if not exists photo_sessions_expires_at_idx
  on public.photo_sessions (expires_at);

-- Keep the photo bucket private and restrict it to JPEG photo strips.
-- 5 MiB per image is enough for MiniSnap's compressed full-resolution strip.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('photo-strips', 'photo-strips', false, 5242880, array['image/jpeg']::text[])
on conflict (id) do update
set
  name = excluded.name,
  public = false,
  file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;

commit;
