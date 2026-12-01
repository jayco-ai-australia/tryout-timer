-- =============================================================================
-- 009_access_roles_rollback.sql
--
-- Removes what 009_access_roles.sql added and puts back what it changed:
--   - every zz_access_* policy, the profile trigger, the three helper functions;
--   - the EXECUTE grants 009 revoked from SECURITY DEFINER functions (read from public.access_009_log);
--   - RLS switched OFF again on exactly the tables 009 switched it ON for (same log);
--   - the audit table (only if it is empty), then the log table itself;
--   - the 'viewer' role value in the role check.
--
-- It does NOT touch your own older policies, data, or anyone's role.
-- Note: putting the old grants and RLS-off tables back reopens the holes 009 closed (anon can use the
-- import_* functions and the two backup tables again). That is the point of a rollback.
--
-- If anyone has the Viewer role it stops with a message: change them to another role (or No access)
-- in Admin > Users first, because the old role check would reject their rows.
--
-- One transaction; safe to run twice. Run in the Supabase SQL editor as postgres.
-- =============================================================================

begin;

-- The restrictive policies, on every public table (found by name, so it also catches a table that
-- has since lost its RLS).
do $$
declare p record;
begin
  for p in
    select schemaname, tablename, policyname
    from pg_policies
    where schemaname = 'public' and policyname in ('zz_access_select', 'zz_access_insert', 'zz_access_update', 'zz_access_delete')
  loop
    execute format('drop policy %I on %I.%I', p.policyname, p.schemaname, p.tablename);
  end loop;
end $$;

-- The Estimate exclusions policy 009 added (section g).
do $$
begin
  if to_regclass('public.model_operation_exclusions') is not null then
    drop policy if exists "model_operation_exclusions: signed in" on public.model_operation_exclusions;
  end if;
end $$;

-- RLS back OFF on the tables 009 switched it on for, and the function grants back as they were.
do $$
declare l record;
begin
  if to_regclass('public.access_009_log') is not null then
    for l in select object from public.access_009_log where kind = 'rls' order by object loop
      if to_regclass(format('public.%I', l.object)) is not null then
        execute format('alter table public.%I disable row level security', l.object);
        raise notice 'RLS switched off again on public.%', l.object;
      end if;
    end loop;
    for l in select object, grantee from public.access_009_log where kind = 'execute' order by object, grantee loop
      if to_regprocedure(l.object) is not null then
        execute format('grant execute on function %s to %s', l.object, case when l.grantee = 'public' then 'public' else quote_ident(l.grantee) end);
        raise notice 'Restored EXECUTE on % to %', l.object, l.grantee;
      end if;
    end loop;
    drop table public.access_009_log;
  end if;
end $$;

-- The audit table: dropped only when empty, so a record of role changes is never lost silently.
do $$
begin
  if to_regclass('public.role_audit') is not null then
    drop policy if exists "role_audit: admins read" on public.role_audit;
    if not exists (select 1 from public.role_audit) then
      drop table public.role_audit;
    else
      raise notice 'public.role_audit has rows, so it was kept. Drop it by hand when you no longer need it.';
    end if;
  end if;
end $$;

drop trigger if exists jmotion_protect_profile on public.profiles;
drop function if exists public.jmotion_protect_profile();

drop function if exists public.jmotion_is_admin();
drop function if exists public.jmotion_can_write();
drop function if exists public.jmotion_has_access();

-- The role check, without 'viewer'. Same method as 009: read the roles from the current check.
do $$
declare
  role_attnum smallint;
  c record;
  lit text[];
  roles text[] := array['user', 'manager', 'admin'];
begin
  if exists (select 1 from public.profiles where role = 'viewer') then
    raise exception 'Some people still have the Viewer role. Change them in Admin > Users first, then run this again.';
  end if;

  select attnum into role_attnum
  from pg_attribute
  where attrelid = 'public.profiles'::regclass and attname = 'role' and not attisdropped;

  for c in
    select con.conname, pg_get_constraintdef(con.oid) as def
    from pg_constraint con
    where con.conrelid = 'public.profiles'::regclass and con.contype = 'c' and con.conkey = array[role_attnum]
  loop
    select coalesce(array_agg(distinct m.hit[1]), '{}') into lit
    from regexp_matches(c.def, '''([^'']+)''', 'g') as m(hit);
    roles := roles || lit;
    execute format('alter table public.profiles drop constraint %I', c.conname);
  end loop;

  execute format(
    'alter table public.profiles add constraint profiles_role_check check (role in (%s))',
    (select string_agg(quote_literal(r), ', ' order by r) from (select distinct unnest(roles) as r) s where r <> 'viewer')
  );
end $$;

-- Verification: nothing named zz_access_* or jmotion_* should be left (the role check shows without viewer).
select section, name, detail from (
  select 1 as o, 'zz_access policies left' as section, 'count' as name, count(*)::text as detail
  from pg_policies where schemaname = 'public' and policyname like 'zz\_access\_%'
  union all
  select 2, 'jmotion functions left', 'count', count(*)::text
  from pg_proc p join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'public' and p.proname like 'jmotion\_%'
  union all
  select 3, 'role check', con.conname::text, pg_get_constraintdef(con.oid)
  from pg_constraint con where con.conrelid = 'public.profiles'::regclass and con.contype = 'c'
  union all
  select 4, 'role_audit table', 'exists', (to_regclass('public.role_audit') is not null)::text
  union all
  select 5, 'access_009_log table', 'exists (should be false)', (to_regclass('public.access_009_log') is not null)::text
) v
order by o, name;

commit;
