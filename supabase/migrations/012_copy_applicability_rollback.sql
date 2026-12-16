-- 012_copy_applicability_rollback.sql — undoes 012_copy_applicability.sql.
--
-- NOT RUN. 012_copy_applicability.sql ran on live on 14 Dec 2026; this rollback has never been run.
-- Committed to git on 17 Dec 2026, unchanged except for this note. Run it only if the 012 copy has
-- to be undone, and only after the human decides so.
--
-- Deletes from model_operations every pair 012 copied (carry log, batch '012'), EXCEPT a pair that
-- has since gained a time of its own: a record (any, hidden or superseded included) linked to that
-- MY27 model on that operation. A recorded time means someone found the operation done on the
-- model, so the link is kept, and the query at the end lists those pairs.
--
-- The log rows of the deleted pairs go too, so a corrected copy can add them again. Log rows stay
-- for the kept pairs and for pairs a person has already unticked since 012, so a later copy still
-- won't re-add an untick. The log table stays. Dropping it (commented out at the end) forgets
-- those unticks.
--
-- Edge: a pair someone unticked and then ticked again after 012 is in the log, so it is deleted
-- here unless it has a time of its own. Nothing else is touched: no time, record or product.
-- Run in the Supabase SQL editor as the default postgres role.

begin;

do $$
declare
  removed integer;
  kept integer;
  gone integer;
begin
  if to_regclass('public.model_operation_carry_log') is null then
    raise notice '012 rollback: no carry log, so 012 never ran. Nothing to undo.';
    return;
  end if;

  select count(*) into kept
  from public.model_operation_carry_log l
  join public.model_operations mo on mo.operation_id = l.operation_id and mo.product_id = l.product_id
  where l.batch = '012'
    and exists (select 1 from public.operation_time_models otm
                join public.operation_times ot on ot.id = otm.operation_time_id
                where otm.product_id = l.product_id and ot.operation_id = l.operation_id);

  select count(*) into gone
  from public.model_operation_carry_log l
  where l.batch = '012'
    and not exists (select 1 from public.model_operations mo
                    where mo.operation_id = l.operation_id and mo.product_id = l.product_id);

  with del as (
    delete from public.model_operations mo
    using public.model_operation_carry_log l
    where l.batch = '012'
      and mo.operation_id = l.operation_id and mo.product_id = l.product_id
      and not exists (select 1 from public.operation_time_models otm
                      join public.operation_times ot on ot.id = otm.operation_time_id
                      where otm.product_id = l.product_id and ot.operation_id = l.operation_id)
    returning mo.operation_id, mo.product_id
  )
  delete from public.model_operation_carry_log l
  using del
  where l.operation_id = del.operation_id and l.product_id = del.product_id and l.batch = '012';
  get diagnostics removed = row_count;

  raise notice '012 rollback: removed % copied pairs; kept % that now have a time of their own (listed below); % were already unticked (log kept).',
    removed, kept, gone;
end $$;

commit;

-- The pairs kept because they gained a time of their own (read only).
select p.product_code, p.model, coalesce(pl.name, '(no line)') as line, j.name as job, o.name as operation,
       count(distinct ot.id) as own_records, max(ot.created_at)::date as last_recorded
from public.model_operation_carry_log l
join public.model_operations mo on mo.operation_id = l.operation_id and mo.product_id = l.product_id
join public.products p on p.id = l.product_id
left join public.production_lines pl on pl.id = p.production_line_id
join public.operations o on o.id = l.operation_id
join public.jobs j on j.id = o.job_id
join public.operation_times ot on ot.operation_id = l.operation_id
join public.operation_time_models otm on otm.operation_time_id = ot.id and otm.product_id = l.product_id
where l.batch = '012'
group by p.product_code, p.model, pl.name, j.name, o.name
order by line, p.model, job, operation;

-- Full undo, forgetting every untick recorded since 012 (only if you are sure):
-- drop table public.model_operation_carry_log;
