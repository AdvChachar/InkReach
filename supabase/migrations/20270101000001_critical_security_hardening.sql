-- InkReach critical security hardening
-- 1. Stop clients from editing privileged profile columns (is_admin, subscription_status, credits, limits)
-- 2. Make handle_new_user safe (fixed search_path, not callable by clients)
-- 3. Backfill profiles for auth users that have none
-- 4. Add an atomic, service-role-only generation quota function

-- ---------------------------------------------------------------------------
-- 1. profiles: clients may read their own row and edit only name / avatar_url
-- ---------------------------------------------------------------------------
revoke all on table public.profiles from anon, authenticated;
grant select on table public.profiles to authenticated;
grant update (name, avatar_url) on table public.profiles to authenticated;

drop policy if exists "Users can update own profile" on public.profiles;
create policy "Users can update own profile"
  on public.profiles for update
  to authenticated
  using ((select auth.uid()) = id)
  with check ((select auth.uid()) = id);

drop policy if exists "Users can read own profile" on public.profiles;
create policy "Users can read own profile"
  on public.profiles for select
  to authenticated
  using ((select auth.uid()) = id);

-- ---------------------------------------------------------------------------
-- 2. handle_new_user: fixed search_path, qualified table, not client-callable
-- ---------------------------------------------------------------------------
create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  begin
    insert into public.profiles (id, email, name)
    values (
      new.id,
      new.email,
      coalesce(
        new.raw_user_meta_data->>'full_name',
        new.raw_user_meta_data->>'name',
        split_part(new.email, '@', 1)
      )
    )
    on conflict (id) do nothing;
  exception when others then
    raise warning 'handle_new_user failed for %: %', new.id, sqlerrm;
  end;
  return new;
end;
$$;

revoke all on function public.handle_new_user() from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 3. Backfill missing profiles for existing auth users
-- ---------------------------------------------------------------------------
insert into public.profiles (id, email, name)
select
  u.id,
  u.email,
  coalesce(
    u.raw_user_meta_data->>'full_name',
    u.raw_user_meta_data->>'name',
    split_part(u.email, '@', 1)
  )
from auth.users u
left join public.profiles p on p.id = u.id
where p.id is null
on conflict (id) do nothing;

-- ---------------------------------------------------------------------------
-- 4. Atomic generation quota (called only by the server with the service role)
-- ---------------------------------------------------------------------------
create or replace function public.consume_generation(
  p_user_id uuid,
  p_pro_max integer default 100,
  p_free_max integer default 20
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_profile public.profiles%rowtype;
  v_today date := (now() at time zone 'utc')::date;
  v_is_pro boolean;
  v_max integer;
  v_count integer;
begin
  select * into v_profile
  from public.profiles
  where id = p_user_id
  for update;

  if not found then
    return jsonb_build_object('allowed', false, 'remaining', 0, 'error', 'Profile not found. Please sign out and sign in again.');
  end if;

  v_is_pro := v_profile.subscription_status = 'pro'
    and (v_profile.pro_expires_at is null or v_profile.pro_expires_at > now());
  v_max := case when v_is_pro then greatest(p_pro_max, 1) else greatest(p_free_max, 1) end;

  if v_profile.last_gen_date is distinct from v_today then
    update public.profiles
      set daily_gen_count = 1, last_gen_date = v_today
      where id = p_user_id;
    return jsonb_build_object('allowed', true, 'remaining', v_max - 1);
  end if;

  v_count := coalesce(v_profile.daily_gen_count, 0);
  if v_count >= v_max then
    return jsonb_build_object(
      'allowed', false,
      'remaining', 0,
      'error', case
        when v_is_pro then format('Daily generation limit reached (%s/day). Resets at midnight UTC.', v_max)
        else format('Free tier limit reached (%s/day). Upgrade to Pro for %s/day.', v_max, p_pro_max)
      end
    );
  end if;

  update public.profiles
    set daily_gen_count = v_count + 1
    where id = p_user_id;
  return jsonb_build_object('allowed', true, 'remaining', v_max - v_count - 1);
end;
$$;

revoke all on function public.consume_generation(uuid, integer, integer) from public, anon, authenticated;
grant execute on function public.consume_generation(uuid, integer, integer) to service_role;
