-- 013_precheck.sql — READ ONLY. Run before 013_matrix_flags.sql.
--
-- Checks that what 013 builds on is there, and that 013 has not run yet. One query, so the SQL
-- editor shows it all. Every row should read ok = true. Expect:
--   matrix_flags table           not there yet (013 not run)
--   jmotion_has_access / jmotion_can_write   there, security definer (migration 009)
--   jobs / products / operations / profiles  there, with a uuid id
--   gen_random_uuid()            available
--   jmotion_can_manage           not there yet
--   profiles by role             for information: how many managers and admins can clear any flag
--
-- Run in the Supabase SQL editor (project kefllvzdvxbonqnyijpv).

with checks as (
  select 1 as n, 'matrix_flags table not there yet' as what,
         (to_regclass('public.matrix_flags') is null) as ok,
         coalesce(to_regclass('public.matrix_flags')::text, 'absent') as detail
  union all
  select 2, 'jmotion_has_access() there, security definer',
         coalesce((select p.prosecdef from pg_proc p where p.oid = to_regprocedure('public.jmotion_has_access()')), false),
         coalesce(to_regprocedure('public.jmotion_has_access()')::text, 'MISSING: run 009 first')
  union all
  select 3, 'jmotion_can_write() there, security definer',
         coalesce((select p.prosecdef from pg_proc p where p.oid = to_regprocedure('public.jmotion_can_write()')), false),
         coalesce(to_regprocedure('public.jmotion_can_write()')::text, 'MISSING: run 009 first')
  union all
  select 4, 'jmotion_can_manage() not there yet',
         (to_regprocedure('public.jmotion_can_manage()') is null),
         coalesce(to_regprocedure('public.jmotion_can_manage()')::text, 'absent')
  union all
  select 5 + i, t || '.id is uuid',
         coalesce((select a.atttypid = 'uuid'::regtype
                     from pg_attribute a
                    where a.attrelid = to_regclass('public.' || t) and a.attname = 'id' and not a.attisdropped), false),
         coalesce(to_regclass('public.' || t)::text, 'MISSING')
    from unnest(array['jobs', 'products', 'operations', 'profiles']) with ordinality as x(t, i)
  union all
  select 10, 'gen_random_uuid() available',
         exists (select 1 from pg_proc where proname = 'gen_random_uuid'),
         'pgcrypto / core'
  union all
  select 11, 'profiles.full_name there (the name kept on a flag)',
         exists (select 1 from pg_attribute where attrelid = 'public.profiles'::regclass and attname = 'full_name' and not attisdropped),
         'profiles.full_name'
  union all
  select 12, 'for information: profiles by role', true,
         (select string_agg(role || ' ' || n, ', ' order by role) from (select role, count(*) as n from public.profiles group by role) r)
)
select n, what, ok, detail from checks order by n;
