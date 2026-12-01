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
--   c) for EVERY table in schema public that has RLS on, RESTRICTIVE policies, for ALL roles (anon too).
--      They AND with the existing ones, so nothing existing is loosened:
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
--   f) every SECURITY DEFINER function in public (they skip RLS, e.g. the import_* functions) loses
--      EXECUTE for public, anon and authenticated and keeps it for service_role. Trigger functions
--      (handle_new_user) and the jmotion_* helpers are left alone. One notice per function.
--   g) every public table with RLS OFF gets RLS switched ON (one notice per table), so the public anon
--      key no longer reads or writes it. With no permissive policy only the server key and postgres reach
--      it, which is right for backup / import tables.
--   Both f) and g) are recorded in public.access_009_log so the rollback puts back exactly that.
--
-- Before running: 009_precheck.sql (read only). To undo: 009_access_roles_rollback.sql.
-- Run in the Supabase SQL editor (project kefllvzdvxbonqnyijpv) as the default postgres role.
-- Nothing in here deletes data.
--
-- Written from the live pre-check of 1 Dec 2026: every older policy has no TO clause (so it applies to anon),
-- two backup tables have RLS off, and 13 SECURITY DEFINER functions were callable by anon.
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

-- anon needs EXECUTE too: the policies below apply to everyone (TO PUBLIC), so a person with no login
-- reaches these helpers, and gets a clean "false" (0 rows, write refused) instead of a permission
-- error. With no token auth.uid() is null, no row matches, and every helper answers false.
revoke all on function public.jmotion_has_access() from public;
revoke all on function public.jmotion_can_write() from public;
revoke all on function public.jmotion_is_admin() from public;
grant execute on function public.jmotion_has_access() to anon, authenticated, service_role;
grant execute on function public.jmotion_can_write() to anon, authenticated, service_role;
grant execute on function public.jmotion_is_admin() to anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- What 009 changes outside policies, written down so the rollback can put it back exactly:
--   kind 'execute'  object = function signature, grantee = public | anon | authenticated (a grant 009 revoked)
--   kind 'rls'      object = table, grantee = ''                                          (RLS 009 switched on)
-- Filled with "on conflict do nothing", so running 009 again never overwrites the first record.
-- RLS is on and there is no policy, so nobody reaches it through the API: only the server key and postgres.
-- ---------------------------------------------------------------------------
create table if not exists public.access_009_log (
  kind    text not null,
  object  text not null,
  grantee text not null default '',
  primary key (kind, object, grantee)
);
alter table public.access_009_log enable row level security;

-- ---------------------------------------------------------------------------
-- SECURITY DEFINER functions skip RLS: they run with their owner's rights, so any caller of the RPC
-- bypasses every policy below. The app and the PHP sync never call one (the sync uses the service key),
-- so EXECUTE is taken from public, anon and authenticated on every one in schema public, and kept for
-- service_role. Not touched: the jmotion_* helpers above, functions that return a trigger (the signup
-- trigger handle_new_user cannot be called as an RPC), and functions that belong to an extension.
-- One notice per function. The rollback restores the grants from access_009_log.
-- ---------------------------------------------------------------------------
do $$
declare
  f record;
  g record;
begin
  for f in
    select p.oid, p.oid::regprocedure::text as sig
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public'
      and p.prosecdef
      and p.prokind = 'f'
      and p.proname not like 'jmotion\_%'
      and p.prorettype <> 'trigger'::regtype
      and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')
    order by 2
  loop
    for g in
      select case when a.grantee = 0 then 'public' else pg_get_userbyid(a.grantee) end as grantee
      from pg_proc p2, aclexplode(coalesce(p2.proacl, acldefault('f', p2.proowner))) a
      where p2.oid = f.oid and a.privilege_type = 'EXECUTE'
        and (a.grantee = 0 or pg_get_userbyid(a.grantee) in ('anon', 'authenticated'))
    loop
      insert into public.access_009_log (kind, object, grantee) values ('execute', f.sig, g.grantee)
        on conflict do nothing;
      execute format('revoke execute on function %s from %s', f.sig, case when g.grantee = 'public' then 'public' else quote_ident(g.grantee) end);
      raise notice 'Revoked EXECUTE on % from %', f.sig, g.grantee;
    end loop;
    execute format('grant execute on function %s to service_role', f.sig);
  end loop;
end $$;

-- ---------------------------------------------------------------------------
-- Tables with RLS switched OFF are open to the API for anyone holding the (public) anon key. Switch it on.
-- With RLS on and no permissive policy, only the server key and postgres reach the table. The zz_access
-- policies below are added to them as well. The rollback switches RLS off again on exactly these tables.
-- ---------------------------------------------------------------------------
do $$
declare t record;
begin
  for t in
    select c.relname
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind in ('r', 'p') and not c.relrowsecurity and not c.relispartition
      and c.relname <> 'access_009_log'
    order by c.relname
  loop
    insert into public.access_009_log (kind, object) values ('rls', t.relname) on conflict do nothing;
    execute format('alter table public.%I enable row level security', t.relname);
    raise notice 'Enabled RLS on public.%', t.relname;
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
-- c) The restrictive policies, on every public table that has RLS on (including the ones switched on above).
--    No TO clause on purpose, so they apply to EVERY role, anon included: the older policies in the live
--    database have no TO clause either (they apply to public), so a policy limited to "authenticated" would
--    leave a person with no login reading and writing through the public anon key.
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
      'create policy zz_access_select on public.%I as restrictive for select using (%s)',
      t.relname, read_ok);
    execute format(
      'create policy zz_access_insert on public.%I as restrictive for insert with check (%s)',
      t.relname, write_ok);
    if t.relname = 'profiles' then
      -- Anyone with access may keep their own name and production line; nobody but a writer may touch
      -- other people's rows. The trigger in d) stops the role column being changed through the API.
      execute format(
        'create policy zz_access_update on public.%I as restrictive for update '
        'using (%s and (%s or id = (select auth.uid()))) with check (%s and (%s or id = (select auth.uid())))',
        t.relname, read_ok, write_ok, read_ok, write_ok);
    else
      execute format(
        'create policy zz_access_update on public.%I as restrictive for update using (%s) with check (%s)',
        t.relname, write_ok, write_ok);
    end if;
    execute format(
      'create policy zz_access_delete on public.%I as restrictive for delete using (%s)',
      t.relname, write_ok);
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
-- g) model_operation_exclusions: the Estimate screen reads, upserts and deletes it with the user's
--    session (src/lib/estimates.ts), but live had RLS on and NO policy, so "not applicable" marks never
--    loaded or saved for anyone. One permissive policy for signed-in people, like its sibling tables;
--    the zz_access_* restrictive policies above still keep anon, pending, blocked and viewers out.
-- ---------------------------------------------------------------------------
do $$
begin
  if to_regclass('public.model_operation_exclusions') is not null then
    drop policy if exists "model_operation_exclusions: signed in" on public.model_operation_exclusions;
    create policy "model_operation_exclusions: signed in" on public.model_operation_exclusions
      for all to authenticated using (true) with check (true);
    grant select, insert, update, delete on public.model_operation_exclusions to authenticated;
  else
    raise notice 'model_operation_exclusions not found; skipped.';
  end if;
end $$;

-- ---------------------------------------------------------------------------
-- f) Verification. This is the result the SQL editor shows. Expect: 4 policies on every table
--    that has RLS on; the new role check; and read the three "look at" sections.
-- ---------------------------------------------------------------------------
select section, name, detail from (
  select 1 as o, 'restrictive policies' as section, c.relname::text as name,
         count(*) filter (where p.polname like 'zz\_access\_%' and p.polroles = array[0::oid])::text || ' of 4 (for all roles)' as detail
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
  select 3, 'LOOK AT: RLS is still OFF (should be none)', c.relname::text,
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
  select 8, 'LOOK AT: SECURITY DEFINER function anon or signed-in can still call (should be none)',
         p.proname::text || '(' || pg_get_function_identity_arguments(p.oid) || ')',
         'owner ' || pg_get_userbyid(p.proowner)
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'public' and p.prosecdef and p.proname not like 'jmotion\_%'
    and p.prorettype <> 'trigger'::regtype
    and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')
    and (has_function_privilege('authenticated', p.oid, 'execute') or has_function_privilege('anon', p.oid, 'execute'))
  union all
  select 10, 'CHANGED by 009: ' || l.kind, l.object, coalesce(nullif(l.grantee, ''), 'RLS switched on')
  from public.access_009_log l
) v
order by o, name;

commit;
