-- Biz Data: password-protected notes and projects (admins only).
--
-- The tables are not readable by the API directly (RLS on, no policies, no
-- grants). Every read/write goes through security-definer functions that
-- verify the Biz Data password against a bcrypt hash first, so the password
-- is enforced server-side and never lives in the frontend bundle.
--
-- The password itself is NOT set here. Set it once in the SQL editor:
--   select public.biz_admin_set_password('you@example.com', 'your-password');

create extension if not exists pgcrypto with schema extensions;

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------
create table if not exists public.biz_settings (
  user_id uuid primary key references auth.users(id) on delete cascade,
  password_hash text not null,
  failed_attempts int not null default 0,
  locked_until timestamptz,
  updated_at timestamptz not null default now()
);

create table if not exists public.biz_entries (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  kind text not null check (kind in ('note', 'project')),
  title text not null,
  content text not null default '',
  status text check (status is null or status in ('active', 'on_hold', 'done')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists biz_entries_user_kind_idx
  on public.biz_entries (user_id, kind, updated_at desc);

alter table public.biz_settings enable row level security;
alter table public.biz_entries enable row level security;

revoke all on public.biz_settings from anon, authenticated;
revoke all on public.biz_entries from anon, authenticated;

-- ---------------------------------------------------------------------------
-- Password check (with lockout: 5 wrong tries -> locked for 10 minutes)
-- Returns: 'ok' | 'wrong' | 'locked' | 'not_set' | 'forbidden'
-- ---------------------------------------------------------------------------
create or replace function public.biz_unlock(p_password text)
returns text
language plpgsql
volatile
security definer
set search_path = public, extensions
as $$
declare
  v_settings public.biz_settings%rowtype;
begin
  if auth.uid() is null or not public.is_admin() then
    return 'forbidden';
  end if;

  select * into v_settings
  from public.biz_settings
  where user_id = auth.uid()
  for update;

  if not found then
    return 'not_set';
  end if;

  if v_settings.locked_until is not null and v_settings.locked_until > now() then
    return 'locked';
  end if;

  if v_settings.password_hash = crypt(coalesce(p_password, ''), v_settings.password_hash) then
    if v_settings.failed_attempts <> 0 or v_settings.locked_until is not null then
      update public.biz_settings
      set failed_attempts = 0, locked_until = null
      where user_id = auth.uid();
    end if;
    return 'ok';
  end if;

  update public.biz_settings
  set failed_attempts = case when v_settings.failed_attempts + 1 >= 5 then 0 else v_settings.failed_attempts + 1 end,
      locked_until = case when v_settings.failed_attempts + 1 >= 5 then now() + interval '10 minutes' else null end
  where user_id = auth.uid();

  return case when v_settings.failed_attempts + 1 >= 5 then 'locked' else 'wrong' end;
end;
$$;

-- ---------------------------------------------------------------------------
-- Data access (each call re-checks the password; never raises on a bad
-- password so failed-attempt counters are not rolled back)
-- ---------------------------------------------------------------------------
create or replace function public.biz_list(p_password text)
returns setof public.biz_entries
language plpgsql
volatile
security definer
set search_path = public, extensions
as $$
begin
  if public.biz_unlock(p_password) <> 'ok' then
    return;
  end if;

  return query
    select * from public.biz_entries
    where user_id = auth.uid()
    order by updated_at desc;
end;
$$;

create or replace function public.biz_save(
  p_password text,
  p_id uuid,
  p_kind text,
  p_title text,
  p_content text,
  p_status text
)
returns public.biz_entries
language plpgsql
volatile
security definer
set search_path = public, extensions
as $$
declare
  v_row public.biz_entries%rowtype;
  v_status text;
begin
  if public.biz_unlock(p_password) <> 'ok' then
    return null;
  end if;

  if p_kind not in ('note', 'project') then
    raise exception 'Invalid kind';
  end if;
  if coalesce(trim(p_title), '') = '' then
    raise exception 'Title is required';
  end if;

  v_status := case when p_kind = 'project' then coalesce(p_status, 'active') else null end;

  if p_id is null then
    insert into public.biz_entries (user_id, kind, title, content, status)
    values (auth.uid(), p_kind, trim(p_title), coalesce(p_content, ''), v_status)
    returning * into v_row;
  else
    update public.biz_entries
    set title = trim(p_title),
        content = coalesce(p_content, ''),
        status = v_status,
        updated_at = now()
    where id = p_id and user_id = auth.uid()
    returning * into v_row;
  end if;

  return v_row;
end;
$$;

create or replace function public.biz_delete(p_password text, p_id uuid)
returns boolean
language plpgsql
volatile
security definer
set search_path = public, extensions
as $$
begin
  if public.biz_unlock(p_password) <> 'ok' then
    return false;
  end if;

  delete from public.biz_entries where id = p_id and user_id = auth.uid();
  return found;
end;
$$;

-- Change password from the app (requires the current one).
create or replace function public.biz_change_password(p_current text, p_new text)
returns text
language plpgsql
volatile
security definer
set search_path = public, extensions
as $$
declare
  v_result text;
begin
  v_result := public.biz_unlock(p_current);
  if v_result <> 'ok' then
    return v_result;
  end if;
  if length(coalesce(p_new, '')) < 6 then
    return 'too_short';
  end if;

  update public.biz_settings
  set password_hash = crypt(p_new, gen_salt('bf', 10)), updated_at = now()
  where user_id = auth.uid();
  return 'ok';
end;
$$;

-- SQL-editor only: set or reset the password for an account by email.
create or replace function public.biz_admin_set_password(p_email text, p_password text)
returns text
language plpgsql
volatile
security definer
set search_path = public, extensions
as $$
declare
  v_user_id uuid;
begin
  select id into v_user_id from auth.users where lower(email) = lower(p_email);
  if v_user_id is null then
    return 'no user with that email';
  end if;

  insert into public.biz_settings (user_id, password_hash)
  values (v_user_id, crypt(p_password, gen_salt('bf', 10)))
  on conflict (user_id) do update
    set password_hash = excluded.password_hash,
        failed_attempts = 0,
        locked_until = null,
        updated_at = now();
  return 'ok';
end;
$$;

revoke all on function public.biz_unlock(text) from public, anon;
revoke all on function public.biz_list(text) from public, anon;
revoke all on function public.biz_save(text, uuid, text, text, text, text) from public, anon;
revoke all on function public.biz_delete(text, uuid) from public, anon;
revoke all on function public.biz_change_password(text, text) from public, anon;
revoke all on function public.biz_admin_set_password(text, text) from public, anon, authenticated;

grant execute on function public.biz_unlock(text) to authenticated;
grant execute on function public.biz_list(text) to authenticated;
grant execute on function public.biz_save(text, uuid, text, text, text, text) to authenticated;
grant execute on function public.biz_delete(text, uuid) to authenticated;
grant execute on function public.biz_change_password(text, text) to authenticated;
