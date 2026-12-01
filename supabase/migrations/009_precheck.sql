-- =============================================================================
-- 009_precheck.sql   READ ONLY. Run this first, in the Supabase SQL editor.
--
-- Shows what 009_access_roles.sql will meet in the LIVE database, which may differ from the
-- migration files in this folder. Changes nothing. Send or read the result before running 009.
--
-- Read the sections like this:
--   role check ................. the roles the database allows today (009 adds 'viewer')
--   role counts ................ how many people hold each role, and how many are no-access / blocked
--   RLS is OFF ................. tables open to the API; 009 switches RLS ON for these (see 009's notices)
--   policy ..................... EVERY policy: table.name, the command, permissive or restrictive, and WHICH
--                                ROLES it applies to. "PUBLIC" means no TO clause: it reaches anon (anyone
--                                holding the public anon key, no sign-in) as well as signed-in people. On
--                                profiles, a FOR UPDATE / ALL one that lets a person update their own row
--                                is the "promote yourself" hole 009 closes
--   table policies ............. per table with RLS on: how many permissive policies exist today and
--                                whether 009 has already been run (zz_access_* count)
--   view skips RLS ............. views that show table data to signed-in users regardless of RLS
--   function skips RLS ......... SECURITY DEFINER functions in public that anon or a signed-in user can call;
--                                009 revokes EXECUTE from public, anon and authenticated on these
--   RLS on, NO policy .......... tables where RLS is on but no policy exists: the API sees nothing in them
--   older policy open to anon .. policies that reach people with no login at all
--   sign-in with NO profile .... people who can sign in but have no profiles row; 009 gives them no
--                                access (no profile = no role). Expected: none. Fix any real person first
-- =============================================================================

select section, name, detail from (
  select 1 as o, 'role check' as section, con.conname::text as name, pg_get_constraintdef(con.oid) as detail
  from pg_constraint con
  where con.conrelid = 'public.profiles'::regclass and con.contype = 'c'

  union all
  select 2, 'role counts', coalesce(p.role, '(none)'),
         count(*)::text
         || ' people; no access yet: ' || count(*) filter (where coalesce(u.raw_app_meta_data ->> 'jmotion_access', '') = 'pending')::text
         || '; blocked: ' || count(*) filter (where u.banned_until is not null and u.banned_until > now())::text
  from public.profiles p
  left join auth.users u on u.id = p.id
  group by p.role

  union all
  select 3, 'RLS is OFF', c.relname::text,
         'anon select: ' || has_table_privilege('anon', c.oid, 'select')::text
         || ', authenticated select: ' || has_table_privilege('authenticated', c.oid, 'select')::text
         || ', authenticated write: ' || (has_table_privilege('authenticated', c.oid, 'insert')
                                          or has_table_privilege('authenticated', c.oid, 'update')
                                          or has_table_privilege('authenticated', c.oid, 'delete'))::text
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public' and c.relkind in ('r', 'p') and not c.relrowsecurity and not c.relispartition

  union all
  select 4, 'policy', pol.polrelid::regclass::text || '  ' || pol.polname::text,
         case pol.polcmd when 'r' then 'SELECT' when 'a' then 'INSERT' when 'w' then 'UPDATE' when 'd' then 'DELETE' else 'ALL' end
         || case when pol.polpermissive then ' permissive' else ' RESTRICTIVE' end
         || ' | roles: ' || case when pol.polroles = array[0::oid] then 'PUBLIC (anon + signed-in)'
                                 else coalesce((select string_agg(r.rolname, ', ' order by r.rolname) from pg_roles r where r.oid = any (pol.polroles)), '-') end
         || ' | using: ' || coalesce(pg_get_expr(pol.polqual, pol.polrelid), '-')
         || ' | check: ' || coalesce(pg_get_expr(pol.polwithcheck, pol.polrelid), '-')
  from pg_policy pol
  where pol.polrelid in (select c.oid from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public')

  union all
  select 5, 'table policies', c.relname::text,
         count(p.oid) filter (where p.polpermissive)::text || ' permissive ('
         || count(p.oid) filter (where p.polpermissive and p.polroles = array[0::oid])::text || ' for PUBLIC), '
         || count(p.oid) filter (where not p.polpermissive and p.polname not like 'zz\_access\_%')::text || ' other restrictive, '
         || count(p.oid) filter (where p.polname like 'zz\_access\_%')::text || ' zz_access (009 already run if 4)'
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  left join pg_policy p on p.polrelid = c.oid
  where n.nspname = 'public' and c.relkind in ('r', 'p') and c.relrowsecurity and not c.relispartition
  group by c.relname

  union all
  select 6, 'view skips RLS', c.relname::text,
         case c.relkind when 'm' then 'materialized view' else 'view without security_invoker' end
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public' and c.relkind in ('v', 'm')
    and (has_table_privilege('authenticated', c.oid, 'select') or has_table_privilege('anon', c.oid, 'select'))
    and (c.relkind = 'm'
         or not coalesce((select option_value::boolean from pg_options_to_table(c.reloptions) where option_name = 'security_invoker'), false))

  union all
  select 7, 'function skips RLS', p.proname::text || '(' || pg_get_function_identity_arguments(p.oid) || ')',
         'owner ' || pg_get_userbyid(p.proowner)
         || ', executable by anon: ' || has_function_privilege('anon', p.oid, 'execute')::text
         || ', by authenticated: ' || has_function_privilege('authenticated', p.oid, 'execute')::text
         || case when p.prorettype = 'trigger'::regtype then ' (trigger function: 009 leaves it alone)' else '' end
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
  where n.nspname = 'public' and p.prosecdef and p.proname not like 'jmotion\_%'
    and (has_function_privilege('authenticated', p.oid, 'execute') or has_function_privilege('anon', p.oid, 'execute'))

  union all
  select 8, 'older policy open to anon', pol.polrelid::regclass::text, pol.polname::text
  from pg_policy pol
  where pol.polrelid in (select c.oid from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public')
    and pol.polpermissive
    and (pol.polroles = array[0::oid]
         or exists (select 1 from pg_roles r where r.oid = any (pol.polroles) and r.rolname = 'anon'))

  union all
  select 10, 'sign-in with NO profile (009 gives them no access)', coalesce(u.email, u.id::text),
         'created ' || u.created_at::date::text
  from auth.users u
  where not exists (select 1 from public.profiles p where p.id = u.id)

  union all
  select 11, 'RLS on, NO policy', c.relname::text, 'the API sees nothing in it (server key and postgres only)'
  from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public' and c.relkind in ('r', 'p') and c.relrowsecurity and not c.relispartition
    and not exists (select 1 from pg_policy p where p.polrelid = c.oid)

  union all
  select 9, 'trigger on profiles', t.tgname::text, pg_get_triggerdef(t.oid)
  from pg_trigger t
  where t.tgrelid = 'public.profiles'::regclass and not t.tgisinternal
) v
order by o, name;
