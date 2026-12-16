-- =============================================================================
-- 013_matrix_flags.sql
--
-- Labour Matrix flags: mark a cell (job x model) as "come back to this", with a short note.
--
--   a) public.jmotion_can_manage(): true for a manager or admin with access. The same kind of
--      helper as 009's jmotion_can_write / jmotion_is_admin (security definer, owner postgres,
--      EXECUTE for anon / authenticated / service_role only, because the policies below call it).
--
--   b) public.matrix_flags, one row per flag. Grain is the CELL: job_id + product_id (the model).
--      operation_id is optional and left empty for now, so a flag can sit on an operation cell later.
--        - One state only: open (cleared_at null) or cleared. At most ONE open flag per cell.
--        - note: required, free text, 1–200 characters after trimming.
--        - Who and when: flagged_by / flagged_at, cleared_by / cleared_at, plus each person's name as
--          it was at the time (flagged_by_name, cleared_by_name), so the history still says who after
--          that person is deleted.
--        - Clearing keeps the row. Nobody deletes a flag through the app or the API.
--        - A flag may sit on a cell where the job doesn't apply (for "this should apply"): nothing
--          checks model_operations.
--      Links to people are ON DELETE SET NULL, so a flag never stops a person being deleted (unlike
--      collected_by on operation_times). Links to the job, model and operation are ON DELETE
--      CASCADE: a flag on a cell that no longer exists goes with it.
--
--   c) Who may do what, enforced here and not only in the app:
--        read    anyone with access (jmotion_has_access): viewers too
--        set     anyone who can write (user, manager, admin); always stamped as themselves, now
--        clear   whoever set it, or any manager or admin; stamped as themselves, now. Only an open
--                flag can be cleared, and clearing changes nothing else (not the note, not the cell)
--        delete  nobody (no permissive policy). The SQL editor and the server key still can.
--      RLS on, a permissive policy per action for `authenticated`, and the four zz_access_*
--      RESTRICTIVE policies from 009 (no TO clause, so they bind anon too).
--      A trigger stamps who and when for the app and the API (roles authenticated / anon), so the
--      browser cannot name someone else or back-date a flag. The SQL editor (postgres) and the server
--      key (service_role) are not stamped. That is also how ON DELETE SET NULL gets through when a
--      person is deleted: it runs as the table owner, not as the person deleting.
--      A future SECURITY DEFINER function owned by postgres that writes this table would also skip
--      the stamp, so it must set flagged_by / flagged_at (and the cleared_* columns) itself.
--
-- Changes nothing else: no figure, link, time or profile.
-- Before running: 013_precheck.sql (read only). To undo: 013_matrix_flags_rollback.sql.
-- Run in the Supabase SQL editor (project kefllvzdvxbonqnyijpv) as the default postgres role.
-- Re-running is safe: every step is "if not exists" or "or replace".
-- =============================================================================

begin;

-- ---------------------------------------------------------------------------
-- a) Manager or admin, with access.
-- ---------------------------------------------------------------------------
create or replace function public.jmotion_can_manage()
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select public.jmotion_has_access()
     and coalesce((select p.role in ('manager', 'admin') from public.profiles p where p.id = auth.uid()), false)
$$;

do $$
begin
  alter function public.jmotion_can_manage() owner to postgres;
exception when others then
  raise notice 'Could not set jmotion_can_manage owner to postgres (%). It is owned by %.', sqlerrm, current_user;
end $$;

revoke all on function public.jmotion_can_manage() from public;
revoke all on function public.jmotion_can_manage() from anon, authenticated;
grant execute on function public.jmotion_can_manage() to anon, authenticated, service_role;

-- ---------------------------------------------------------------------------
-- b) The table.
-- ---------------------------------------------------------------------------
create table if not exists public.matrix_flags (
  id               uuid        primary key default gen_random_uuid(),
  job_id           uuid        not null references public.jobs(id) on delete cascade,
  product_id       uuid        not null references public.products(id) on delete cascade,
  operation_id     uuid        references public.operations(id) on delete cascade,
  note             text        not null,
  flagged_by       uuid        references public.profiles(id) on delete set null,
  flagged_by_name  text,
  flagged_at       timestamptz not null default now(),
  cleared_by       uuid        references public.profiles(id) on delete set null,
  cleared_by_name  text,
  cleared_at       timestamptz,
  constraint matrix_flags_note_length check (char_length(btrim(note)) between 1 and 200),
  -- Who cleared it only makes sense once it is cleared.
  constraint matrix_flags_cleared_together check (cleared_at is not null or (cleared_by is null and cleared_by_name is null))
);

comment on table public.matrix_flags is
  'Labour Matrix flags: a cell (job x model, optionally one operation) marked to come back to, with a note. Cleared flags are kept as history. Migration 013.';

-- One OPEN flag per cell. An empty operation_id counts as one value (the job-level cell).
create unique index if not exists matrix_flags_one_open
  on public.matrix_flags (job_id, product_id, coalesce(operation_id, '00000000-0000-0000-0000-000000000000'::uuid))
  where cleared_at is null;

-- The matrix reads open flags by model.
create index if not exists matrix_flags_open_by_product
  on public.matrix_flags (product_id)
  where cleared_at is null;

-- ---------------------------------------------------------------------------
-- c) The stamp: who and when, and what a clear may change.
--    Not security definer: current_user is the role the request runs as.
-- ---------------------------------------------------------------------------
create or replace function public.jmotion_stamp_matrix_flag()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
declare
  who_name text;
begin
  -- For everyone, the SQL editor included: an operation must belong to the flag's job.
  if new.operation_id is not null
     and not exists (select 1 from public.operations o where o.id = new.operation_id and o.job_id = new.job_id) then
    raise exception 'That operation is not part of that job.' using errcode = '23514';
  end if;

  if current_user not in ('authenticated', 'anon') then
    return new;
  end if;

  select coalesce(nullif(btrim(p.full_name), ''), auth.jwt() ->> 'email')
    into who_name
    from public.profiles p
   where p.id = auth.uid();

  if tg_op = 'INSERT' then
    new.flagged_by      := auth.uid();
    new.flagged_by_name := who_name;
    new.flagged_at      := now();
    new.note            := btrim(new.note);
    new.cleared_by      := null;
    new.cleared_by_name := null;
    new.cleared_at      := null;
    return new;
  end if;

  -- UPDATE: the only change the app may make is clearing an open flag.
  if old.cleared_at is not null then
    raise exception 'This flag has already been cleared.' using errcode = '42501';
  end if;
  if new.id is distinct from old.id
     or new.job_id is distinct from old.job_id
     or new.product_id is distinct from old.product_id
     or new.operation_id is distinct from old.operation_id
     or new.note is distinct from old.note
     or new.flagged_by is distinct from old.flagged_by
     or new.flagged_by_name is distinct from old.flagged_by_name
     or new.flagged_at is distinct from old.flagged_at then
    raise exception 'A flag can only be cleared, not changed.' using errcode = '42501';
  end if;
  new.cleared_by      := auth.uid();
  new.cleared_by_name := who_name;
  new.cleared_at      := now();
  return new;
end;
$$;

-- A trigger function cannot be called directly, but keep it off the API's list all the same.
revoke all on function public.jmotion_stamp_matrix_flag() from public;
revoke all on function public.jmotion_stamp_matrix_flag() from anon, authenticated;

drop trigger if exists jmotion_stamp_matrix_flag on public.matrix_flags;
create trigger jmotion_stamp_matrix_flag
  before insert or update on public.matrix_flags
  for each row execute function public.jmotion_stamp_matrix_flag();

-- ---------------------------------------------------------------------------
-- d) Row-level security.
-- ---------------------------------------------------------------------------
alter table public.matrix_flags enable row level security;

-- Permissive: what each action may do at all.
drop policy if exists "matrix_flags: read" on public.matrix_flags;
create policy "matrix_flags: read"
  on public.matrix_flags for select to authenticated
  using (true);

drop policy if exists "matrix_flags: set as yourself" on public.matrix_flags;
create policy "matrix_flags: set as yourself"
  on public.matrix_flags for insert to authenticated
  with check (flagged_by = (select auth.uid()) and cleared_at is null);

drop policy if exists "matrix_flags: clear your own, or as a manager" on public.matrix_flags;
create policy "matrix_flags: clear your own, or as a manager"
  on public.matrix_flags for update to authenticated
  using (cleared_at is null and (flagged_by = (select auth.uid()) or (select public.jmotion_can_manage())))
  with check (cleared_at is not null and cleared_by = (select auth.uid()));

-- No delete policy: clearing keeps the row.

-- Restrictive (009's zz_access_*, written out for this table): access to read, write access to change.
drop policy if exists zz_access_select on public.matrix_flags;
drop policy if exists zz_access_insert on public.matrix_flags;
drop policy if exists zz_access_update on public.matrix_flags;
drop policy if exists zz_access_delete on public.matrix_flags;
create policy zz_access_select on public.matrix_flags as restrictive for select
  using ((select public.jmotion_has_access()));
create policy zz_access_insert on public.matrix_flags as restrictive for insert
  with check ((select public.jmotion_can_write()));
create policy zz_access_update on public.matrix_flags as restrictive for update
  using ((select public.jmotion_can_write())) with check ((select public.jmotion_can_write()));
create policy zz_access_delete on public.matrix_flags as restrictive for delete
  using ((select public.jmotion_can_write()));

commit;

-- ---------------------------------------------------------------------------
-- Check (read only). Expect: rls on, 7 policies (3 permissive + 4 restrictive), 1 trigger,
-- jmotion_can_manage security definer, 0 rows.
-- ---------------------------------------------------------------------------
select 'rls on' as what, c.relrowsecurity::text as value
  from pg_class c where c.oid = 'public.matrix_flags'::regclass
union all
select 'policies', count(*)::text from pg_policies where schemaname = 'public' and tablename = 'matrix_flags'
union all
select 'restrictive policies', count(*)::text from pg_policies where schemaname = 'public' and tablename = 'matrix_flags' and permissive = 'RESTRICTIVE'
union all
select 'triggers', count(*)::text from pg_trigger where tgrelid = 'public.matrix_flags'::regclass and not tgisinternal
union all
select 'jmotion_can_manage security definer', p.prosecdef::text from pg_proc p where p.oid = 'public.jmotion_can_manage()'::regprocedure
union all
select 'rows', count(*)::text from public.matrix_flags;
