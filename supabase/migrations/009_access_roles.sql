-- =============================================================================
-- 009_access_roles.sql
--
-- Makes the DATABASE enforce who may use J-Motion, instead of only the app.
--
-- Jayco access rule for every app: minimum = No access (the default) + Admin. J-Motion also gets
-- Viewer (read only) and keeps User and Manager.
--
-- The problem this closes: about 94 row-level-security policies were plain "authenticated can
-- read / insert / update", so ANY signed-in person, including someone with no access yet (the
-- "pending" marker) or a blocked one, could read and write with their own session by calling
-- Supabase directly. The marker was only checked by the app.
--
-- What it does (one transaction; safe to run again):
--   a) allows 'viewer' in the profiles.role check (found by looking, not by name)
--   b) three SECURITY DEFINER helpers that read the CURRENT state from auth.users and profiles, not
--      the token, so a change in Admin takes effect on the person's very next request:
--        jmotion_has_access()  false when pending, blocked (banned), or no profile / role
--        jmotion_can_write()   has access AND role <> 'viewer'
--        jmotion_is_admin()    has access AND role = 'admin'
--   c) for EVERY table in schema public that has RLS on, RESTRICTIVE policies (they AND with the
--      existing ones, so nothing existing is loosened):
--        zz_access_select   needs jmotion_has_access()
--        zz_access_insert / zz_access_update / zz_access_delete   need jmotion_can_write()
--      profiles is the one difference: anyone with access may still update THEIR OWN row (their
--      name and production line preference), a viewer included.
--   d) a trigger that stops anyone using the API (roles authenticated / anon) from changing a
--      profile's role or id, or inserting a profile with a role other than 'user'. Role changes are
--      made by an admin in Admin > Users, through the server and the service key (the service role
--      is not authenticated / anon, so it is unaffected), or by hand in the SQL editor.
--   e) role_audit: who changed whose role or access, when (written by the server with the service
--      key; admins can read it).
--
--   f) the three bulk-import functions from migration 004 (SECURITY DEFINER, so they skip RLS) are
--      made callable by the server key only; the app does not use them.
--
-- Tables with RLS switched OFF are NOT touched (a notice names them, and the last query lists
-- them): with RLS off they are open to the API for every key holder. Decide those separately.
--
-- Before running: 009_precheck.sql (read only). To undo: 009_access_roles_rollback.sql.
-- Run in the Supabase SQL editor (project kefllvzdvxbonqnyijpv) as the default postgres role.
-- Nothing in here deletes data.
-- =============================================================================

begin;

-- ---------------------------------------------------------------------------
-- a) Allow 'viewer' in profiles.role.
--    The live check may differ from migration 001 (the app already uses 'manager'), so find every
--    single-column check on profiles.role, keep whatever roles it already lists, add the four the
--    app knows, drop the old one(s) and add one new constraint. Existing rows that break the new
--    list make this fail, and the whole transaction rolls back.
-- ---------------------------------------------------------------------------
do $$
declare
  role_attnum smallint;
  c record;
  lit text[];
  roles text[] := array['user', 'manager', 'admin', 'viewer'];
begin
  select attnum into role_attnum
  from pg_attribute
  where attrelid = 'public.profiles'::regclass and attname = 'role' and not attisdropped;
  if role_attnum is null then
    raise exception 'public.profiles has no role column';
  end if;

  for c in
    select con.conname, pg_get_constraintdef(con.oid) as def
    from pg_constraint con
    where con.conrelid = 'public.profiles'::regclass
      and con.contype = 'c'
      and con.conkey = array[role_attnum]
  loop
    select coalesce(array_agg(distinct m.hit[1]), '{}') into lit
    from regexp_matches(c.def, '''([^'']+)''', 'g') as m(hit);
    roles := roles || lit;
    execute format('alter table public.profiles drop constraint %I', c.conname);
  end loop;

  execute format(
    'alter table public.profiles add constraint profiles_role_check check (role in (%s))',
    (select string_agg(quote_literal(r), ', ' order by r) from (select distinct unnest(roles) as r) s)
  );
end $$;

-- ---------------------------------------------------------------------------
-- b) The access helpers. They read auth.users and profiles directly (SECURITY DEFINER, owned by
--    postgres), so they see the person's state NOW. auth.uid() is the caller's id from the token;
--    with no token it is null and every answer is false.
-- ---------------------------------------------------------------------------
create or replace function public.jmotion_has_access()
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce((
    select true
    from auth.users u
    join public.profiles p on p.id = u.id
    where u.id = auth.uid()
      and coalesce(u.raw_app_meta_data ->> 'jmotion_access', '') <> 'pending'
      and (u.banned_until is null or u.banned_until <= now())
      and p.role is not null
  ), false)
$$;

create or replace function public.jmotion_can_write()
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select public.jmotion_has_access()
     and coalesce((select p.role <> 'viewer' from public.profiles p where p.id = auth.uid()), false)
$$;

create or replace function public.jmotion_is_admin()
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select public.jmotion_has_access()
     and coalesce((select p.role = 'admin' from public.profiles p where p.id = auth.uid()), false)
$$;

do $$
begin
  alter function public.jmotion_has_access() owner to postgres;
  alter function public.jmotion_can_write() owner to postgres;
  alter function public.jmotion_is_admin() owner to postgres;
exception when others then
  raise notice 'Could not set the helper functions owner to postgres (%). They are owned by %.', sqlerrm, current_user;
end $$;

revoke all on function public.jmotion_has_access() from public, anon;
revoke all on function public.jmotion_can_write() from public, anon;
revoke all on function public.jmotion_is_admin() from public, anon;
grant execute on function public.jmotion_has_access() to authenticated, service_role;
grant execute on function public.jmotion_can_write() to authenticated, service_role;
grant execute on function public.jmotion_is_admin() to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- The three bulk-import functions from migration 004 are SECURITY DEFINER, so they write to
-- operators / products / chassis with the owner's rights, skipping RLS (and so skipping the policies
-- below), for any signed-in person who calls them as an RPC. The app never calls them (no .rpc in
-- src); only the server key may from now on. Skipped when a function is not in this database.
-- ---------------------------------------------------------------------------
do $$
declare f text;
begin
  foreach f in array array[
    'public.import_operators(jsonb)', 'public.import_products(jsonb)', 'public.import_chassis(jsonb)'
  ] loop
    if to_regprocedure(f) is not null then
      execute format('revoke all on function %s from public, anon, authenticated', f);
      execute format('grant execute on function %s to service_role', f);
    end if;
  end loop;
end $$;

-- ---------------------------------------------------------------------------
-- e) Audit table, created BEFORE the policy loop so it is covered by it.
--    Rows are written by the server with the service key (RLS does not apply to it). Admins read.
-- ---------------------------------------------------------------------------
create table if not exists public.role_audit (
  id           bigint generated always as identity primary key,
  at           timestamptz not null default now(),
  action       text        not null,   -- role | add | block | unblock | delete
  actor_id     uuid,
  actor_email  text,
  target_id    uuid,
  target_email text,
  old_role     text,
  new_role     text,
  old_access   text,                   -- granted | pending
  new_access   text,
  detail       text
);
alter table public.role_audit enable row level security;
drop policy if exists "role_audit: admins read" on public.role_audit;
create policy "role_audit: admins read" on public.role_audit
  for select to authenticated using ((select public.jmotion_is_admin()));

-- ---------------------------------------------------------------------------
-- c) The restrictive policies, on every public table that has RLS on.
--    (select fn()) makes Postgres evaluate the helper once per statement, not once per row.
-- ---------------------------------------------------------------------------
do $$
declare
  t record;
  write_ok text := '(select public.jmotion_can_write())';
  read_ok  text := '(select public.jmotion_has_access())';
begin
  for t in
    select c.relname
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public'
      and c.relkind in ('r', 'p')
      and c.relrowsecurity
      and not c.relispartition
    order by c.relname
  loop
    execute format('drop policy if exists zz_access_select on public.%I', t.relname);
    execute format('drop policy if exists zz_access_insert on public.%I', t.relname);
    execute format('drop policy if exists zz_access_update on public.%I', t.relname);
    execute format('drop policy if exists zz_access_delete on public.%I', t.relname);

    execute format(
      'create policy zz_access_select on public.%I as restrictive for select to authenticated using (%s)',
      t.relname, read_ok);
    execute format(
      'create policy zz_access_insert on public.%I as restrictive for insert to authenticated with check (%s)',
      t.relname, write_ok);
    if t.relname = 'profiles' then
      -- Anyone with access may keep their own name and production line; nobody but a writer may touch
      -- other people's rows. The trigger in d) stops the role column being changed through the API.
      execute format(
        'create policy zz_access_update on public.%I as restrictive for update to authenticated '
        'using (%s and (%s or id = (select auth.uid()))) with check (%s and (%s or id = (select auth.uid())))',
        t.relname, read_ok, write_ok, read_ok, write_ok);
    else
      execute format(
        'create policy zz_access_update on public.%I as restrictive for update to authenticated using (%s) with check (%s)',
        t.relname, write_ok, write_ok);
    end if;
    execute format(
      'create policy zz_access_delete on public.%I as restrictive for delete to authenticated using (%s)',
      t.relname, write_ok);
  end loop;
end $$;

-- Tables the loop could not cover because RLS is off. Named here and in the last query.
do $$
declare t record;
begin
  for t in
    select c.relname
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind in ('r', 'p') and not c.relrowsecurity and not c.relispartition
    order by c.relname
  loop
    raise notice 'RLS is OFF on public.% : open to anyone holding a key. Not changed by 009.', t.relname;
  end loop;
end $$;

-- ---------------------------------------------------------------------------
-- d) Nobody can promote themselves through the API.
--    Not security definer: current_user is the role the request runs as ('authenticated' or 'anon'
--    for PostgREST; 'service_role' for the server's key; 'postgres' in the SQL editor).
-- ---------------------------------------------------------------------------
create or replace function public.jmotion_protect_profile()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  if current_user in ('authenticated', 'anon') then
    if tg_op = 'UPDATE' then
      if new.role is distinct from old.role or new.id is distinct from old.id then
        raise exception 'A role can only be changed by an administrator, in Admin > Users.' using errcode = '42501';
      end if;
    elsif tg_op = 'INSERT' then
      if new.role is distinct from 'user' then
        raise exception 'A new profile can only be created as a plain user.' using errcode = '42501';
      end if;
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists jmotion_protect_profile on public.profiles;
create trigger jmotion_protect_profile
  before insert or update on public.profiles
  for each row execute function public.jmotion_protect_profile();

-- ---------------------------------------------------------------------------
-- f) Verification. This is the result the SQL editor shows. Expect: 4 policies on every table
--    that has RLS on; the new role check; and read the three "look at" sections.
-- ---------------------------------------------------------------------------
select section, name, detail from (
  select 1 as o, 'restrictive policies' as section, c.relname::text as name,
         count(*) filter (where p.polname like 'zz\_access\_%')::text || ' of 4' as detail
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  left join pg_policy p on p.polrelid = c.oid
  where n.nspname = 'public' and c.relkind in ('r', 'p') and c.relrowsecurity and not c.relispartition
  group by c.relname
  union all
  select 2, 'role check', con.conname::text, pg_get_constraintdef(con.oid)
  from pg_constraint con
  where con.conrelid = 'public.profiles'::regclass and con.contype = 'c'
  union all
  select 3, 'LOOK AT: RLS is OFF (open to the API)', c.relname::text,
         'anon select: ' || has_table_privilege('anon', c.oid, 'select')::text
         || ', authenticated select: ' || has_table_privilege('authenticated', c.oid, 'select')::text
         || ', authenticated write: ' || (has_table_privilege('authenticated', c.oid, 'insert')
                                          or has_table_privilege('authenticated', c.oid, 'update')
                                          or has_table_privilege('authenticated', c.oid, 'delete'))::text
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public' and c.relkind in ('r', 'p') and not c.relrowsecurity and not c.relispartition
  union all
  select 4, 'LOOK AT: view skips RLS (read-only data it exposes)', c.relname::text,
         case c.relkind when 'm' then 'materialized view' else 'view without security_invoker' end
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public' and c.relkind in ('v', 'm')
    and (has_table_privilege('authenticated', c.oid, 'select') or has_table_privilege('anon', c.oid, 'select'))
    and (c.relkind = 'm'
         or not coalesce((select option_value::boolean from pg_options_to_table(c.reloptions) where option_name = 'security_invoker'), false))
  union all
  select 5, 'LOOK AT: older policy open to anon or public', pol.polrelid::regclass::text, pol.polname::text
  from pg_policy pol
  where pol.polrelid in (select c.oid from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public')
    and pol.polpermissive
    and (pol.polroles = array[0::oid]
         or exists (select 1 from pg_roles r where r.oid = any (pol.polroles) and r.rolname = 'anon'))
  union all
  select 6, 'helpers', p.proname::text, pg_get_userbyid(p.proowner) || ', security definer: ' || p.prosecdef::text
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'public' and p.proname in ('jmotion_has_access', 'jmotion_can_write', 'jmotion_is_admin', 'jmotion_protect_profile')
  union all
  select 7, 'roles in use', coalesce(role, '(none)'), count(*)::text
  from public.profiles group by role
  union all
  select 9, 'LOOK AT: sign-in with NO profile (no profile = no access)', coalesce(u.email, u.id::text), 'created ' || u.created_at::date::text
  from auth.users u
  where not exists (select 1 from public.profiles p where p.id = u.id)
  union all
  select 8, 'LOOK AT: SECURITY DEFINER function a signed-in person can call (skips RLS)',
         p.proname::text || '(' || pg_get_function_identity_arguments(p.oid) || ')',
         'owner ' || pg_get_userbyid(p.proowner)
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'public' and p.prosecdef and p.proname not like 'jmotion\_%'
    and p.prorettype <> 'trigger'::regtype
    and has_function_privilege('authenticated', p.oid, 'execute')
) v
order by o, name;

commit;
