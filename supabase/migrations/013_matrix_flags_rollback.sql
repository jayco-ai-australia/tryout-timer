-- 013_matrix_flags_rollback.sql — undoes 013_matrix_flags.sql.
--
-- DROPS public.matrix_flags WITH EVERY FLAG IN IT, open and cleared. There is no copy elsewhere.
-- Before running, look at what would be lost (step 1, read only) and decide. If any flags are worth
-- keeping, export them first (Supabase Table Editor > matrix_flags > Export to CSV).
--
-- Also drops the trigger function and jmotion_can_manage(). Nothing else uses them (013 added them).
-- The app (0.2.9 and later) copes with the table being gone: the matrix shows no flags and offers
-- no Flag button, and says flags need migration 013.
--
-- Run in the Supabase SQL editor (project kefllvzdvxbonqnyijpv) as the default postgres role.

-- Step 1 (read only): what would be lost.
select count(*) filter (where cleared_at is null) as open_flags,
       count(*) filter (where cleared_at is not null) as cleared_flags,
       min(flagged_at) as first_flag, max(flagged_at) as last_flag
  from public.matrix_flags;

-- Step 2: the rollback. With no flags in the table it just runs. With flags in it, it refuses
-- until `drop_flags_too` below is set to true: run step 1, decide, then set it and run again.
-- One DO block, so it is all or nothing on its own.
do $$
declare
  drop_flags_too constant boolean := false;   -- set to true to drop a table that holds flags
  n bigint;
begin
  if to_regclass('public.matrix_flags') is not null then
    select count(*) into n from public.matrix_flags;
    if n > 0 and not drop_flags_too then
      raise exception 'matrix_flags holds % flag(s). Nothing dropped. Read step 1, then set drop_flags_too to true.', n;
    end if;
  end if;
  drop table if exists public.matrix_flags;
  drop function if exists public.jmotion_stamp_matrix_flag();
  drop function if exists public.jmotion_can_manage();
end $$;

-- Check: both lines should read false.
select 'matrix_flags still there' as what, (to_regclass('public.matrix_flags') is not null) as value
union all
select 'jmotion_can_manage still there', (to_regprocedure('public.jmotion_can_manage()') is not null);
