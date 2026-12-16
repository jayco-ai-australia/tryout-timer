-- =============================================================================
-- 012_copy_applicability.sql
--
-- ALREADY RUN ON LIVE: 14 Dec 2026, 15:28, in the Supabase SQL editor. It inserted 22,355 pairs
-- (batch '012', 119 MY27 models; one short of the guard's 22,356 because a time was recorded in
-- between). Committed to git afterwards, on 17 Dec 2026, unchanged except for this note.
-- DO NOT RUN IT AGAIN. A re-run sees batch '012' in model_operation_carry_log and skips itself.
--
-- MY27 carry-over, stage 4: each MY27 model applies the operations its predecessor applies.
--
--   a) public.model_operation_carry_log: one row per pair this file inserts into model_operations
--      (operation, MY27 model, the predecessor it came from, batch '012', when). It is what lets the
--      copy be undone, and what stops it ever being repeated:
--        - a re-run of 012 sees batch '012' in the log and skips with a notice;
--        - any later copy (the template at the end) skips a pair that is in the log, so a pair a
--          person unticks after stage 4 stays unticked. The app does not read or write the log:
--          ticking a pair again in the app still works as before.
--      RLS on with the four zz_access_* policies (009) and no permissive policy, so the API (anon
--      and authenticated keys) cannot read or write it. Only the SQL editor and the server key can.
--
--   b) The copy. For every MY27 product with a predecessor (products.predecessor_id, from 011), every
--      operation the predecessor applies (model_operations) is added to the MY27 product, unless:
--        - the MY27 product already applies it;
--        - the operation or its job is retired (is_active false);
--        - a person decided it doesn't apply to that model (model_operation_exclusions);
--        - the pair is already in the carry log.
--      MY27 products with no predecessor (the undecided ones, and "decided: carries over from
--      nothing") get nothing. Nothing is removed from any model, and no time, figure or record is
--      written: carried-over figures (0.2.5) start showing because the operations now apply.
--
--   Guard: on 14 Dec 2026 this inserts 22,356 rows (Caravan 16,370, Pop Top 3,545, Camper Trailer
--   1,018, Motor Home 918, Campervan 505). If the count is not `expected`, the whole file rolls back
--   and nothing is written, the log table included. The number drifts as Cam records on MY27
--   models (012_precheck.sql explains); set `expected` to the precheck's TOTAL on the day.
--
--   Past unticks cannot be respected, because none were recorded: model_operations has no history,
--   and the app's unlink is a plain delete. Protection runs from this file onwards.
--
-- Before running: 012_precheck.sql (read only). To undo: 012_copy_applicability_rollback.sql.
-- Run in the Supabase SQL editor (project kefllvzdvxbonqnyijpv) as the default postgres role.
-- =============================================================================

begin;

-- ---------------------------------------------------------------------------
-- a) The carry log
-- ---------------------------------------------------------------------------
create table if not exists public.model_operation_carry_log (
  operation_id    uuid        not null references public.operations(id) on delete cascade,
  product_id      uuid        not null references public.products(id) on delete cascade,
  from_product_id uuid        references public.products(id) on delete set null,
  batch           text        not null,
  carried_at      timestamptz not null default now(),
  primary key (operation_id, product_id)
);

comment on table public.model_operation_carry_log is
  'Pairs copied into model_operations from a predecessor (012, stage 4). A pair here is never copied '
  'again, so an untick after the copy stays unticked. The rollback deletes by this log.';

alter table public.model_operation_carry_log enable row level security;

drop policy if exists zz_access_select on public.model_operation_carry_log;
drop policy if exists zz_access_insert on public.model_operation_carry_log;
drop policy if exists zz_access_update on public.model_operation_carry_log;
drop policy if exists zz_access_delete on public.model_operation_carry_log;
create policy zz_access_select on public.model_operation_carry_log as restrictive for select
  using ((select public.jmotion_has_access()));
create policy zz_access_insert on public.model_operation_carry_log as restrictive for insert
  with check ((select public.jmotion_can_write()));
create policy zz_access_update on public.model_operation_carry_log as restrictive for update
  using ((select public.jmotion_can_write())) with check ((select public.jmotion_can_write()));
create policy zz_access_delete on public.model_operation_carry_log as restrictive for delete
  using ((select public.jmotion_can_write()));

-- ---------------------------------------------------------------------------
-- b) The copy: one statement, guarded on the count.
-- ---------------------------------------------------------------------------
do $$
declare
  expected constant integer := 22356;   -- 012_precheck.sql's TOTAL on the day you run this
  n integer;
begin
  if exists (select 1 from public.model_operation_carry_log where batch = '012') then
    raise notice '012: already run (batch 012 is in the carry log). Nothing copied.';
    return;
  end if;

  with cand as (
    select mo.operation_id, m.id as product_id, m.predecessor_id
    from public.products m
    join public.model_operations mo on mo.product_id = m.predecessor_id
    join public.operations o on o.id = mo.operation_id and o.is_active is not false
    join public.jobs j on j.id = o.job_id and j.is_active is not false
    where m.model ~ '-MY27$'
      and m.predecessor_id is not null
      and not exists (select 1 from public.model_operations x
                      where x.operation_id = mo.operation_id and x.product_id = m.id)
      and not exists (select 1 from public.model_operation_exclusions e
                      where e.operation_id = mo.operation_id and e.product_id = m.id)
      and not exists (select 1 from public.model_operation_carry_log l
                      where l.operation_id = mo.operation_id and l.product_id = m.id)
  ),
  ins as (
    insert into public.model_operations (operation_id, product_id)
    select operation_id, product_id from cand
    on conflict do nothing
    returning operation_id, product_id
  )
  insert into public.model_operation_carry_log (operation_id, product_id, from_product_id, batch)
  select i.operation_id, i.product_id, c.predecessor_id, '012'
  from ins i
  join cand c on c.operation_id = i.operation_id and c.product_id = i.product_id;

  get diagnostics n = row_count;
  if n <> expected then
    raise exception '012: expected to copy % pairs, would copy %. Nothing was written. Run 012_precheck.sql.', expected, n;
  end if;
  raise notice '012: copied % operation-model pairs onto MY27 models from their predecessors.', n;
end $$;

commit;

-- ---------------------------------------------------------------------------
-- c) Verification (read only). Expect batch 012 by line: Camper Trailer 1018, Campervan 505,
--    Caravan 16370, Motor Home 918, Pop Top 3545 (or the day's figures), and 119 MY27 models.
-- ---------------------------------------------------------------------------
select 'batch 012, by line' as what, coalesce(pl.name, '(no line)') as value, count(*) as n
from public.model_operation_carry_log l
join public.products p on p.id = l.product_id
left join public.production_lines pl on pl.id = p.production_line_id
where l.batch = '012'
group by 2
union all
select 'batch 012, MY27 models reached', '', count(distinct product_id)
from public.model_operation_carry_log where batch = '012'
order by 1, 2;

-- ---------------------------------------------------------------------------
-- Template: after Cam decides one of the 20 (011's template sets predecessor_id), copy for that
-- model only. Same rules as b), so it never re-adds a logged (possibly unticked) pair. Replace the
-- code and the batch date. It reports what it copied; there is no fixed count to guard on.
-- ---------------------------------------------------------------------------
-- with cand as (
--   select mo.operation_id, m.id as product_id, m.predecessor_id
--   from public.products m
--   join public.model_operations mo on mo.product_id = m.predecessor_id
--   join public.operations o on o.id = mo.operation_id and o.is_active is not false
--   join public.jobs j on j.id = o.job_id and j.is_active is not false
--   where m.product_code = '58A-MY27'
--     and not exists (select 1 from public.model_operations x where x.operation_id = mo.operation_id and x.product_id = m.id)
--     and not exists (select 1 from public.model_operation_exclusions e where e.operation_id = mo.operation_id and e.product_id = m.id)
--     and not exists (select 1 from public.model_operation_carry_log l where l.operation_id = mo.operation_id and l.product_id = m.id)
-- ),
-- ins as (
--   insert into public.model_operations (operation_id, product_id)
--   select operation_id, product_id from cand on conflict do nothing
--   returning operation_id, product_id
-- )
-- insert into public.model_operation_carry_log (operation_id, product_id, from_product_id, batch)
-- select i.operation_id, i.product_id, c.predecessor_id, 'manual-2026-12-15'
-- from ins i join cand c on c.operation_id = i.operation_id and c.product_id = i.product_id
-- returning batch, product_id;
