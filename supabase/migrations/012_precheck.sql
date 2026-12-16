-- 012_precheck.sql — READ ONLY. Run before 012_copy_applicability.sql.
--
-- ALREADY RUN ON LIVE: 14 Dec 2026, before 012_copy_applicability.sql (also run that day).
-- Committed to git on 17 Dec 2026, unchanged except for this note. Read only, so running it again
-- is harmless, but its "would insert" numbers now describe a copy that has already happened.
--
-- Shows what 012 would copy, without writing anything. One query, so the SQL editor shows it all.
--
-- Expect (14 Dec 2026, read with the server key):
--   MY27 by predecessor          rule 121, undecided 18 (manual 0)
--   would insert, by line        Camper Trailer 1018, Campervan 505, Caravan 16370, Motor Home 918,
--                                Pop Top 3545; TOTAL 22356   <- 012's guard number
--   skipped                      already applies 9656, retired operation or job 650, excluded 0
--   models that get nothing      20: the 18 undecided, plus RM.19-3.JV-MY27 and RM.19-3G.JV-MY27
--                                (their MY26.5 twins apply only the 29 Saws operations, which they
--                                already have)
--   pairs to insert that already have a time of their own   0
--   carry log table              not there yet
--
-- The TOTAL drifts. Recording a time on an MY27 model links the operation to it, so every time Cam
-- records on an MY27 model, an operation its predecessor applies moves from "would insert" to
-- "already applies". If TOTAL is not 22356, check the line figures look like a day's recording,
-- then put the new TOTAL into `expected` at the top of 012's DO block. If they don't, stop and ask.

with my27 as (
  select p.id, p.model, p.product_code, p.predecessor_id, p.predecessor_source,
         coalesce(l.name, '(no line)') as line
  from public.products p
  left join public.production_lines l on l.id = p.production_line_id
  where p.model ~ '-MY27$'
),
pairs as (                       -- every operation the predecessor applies, per MY27 model
  select m.id as product_id, m.model, m.line, mo.operation_id,
         case
           when exists (select 1 from public.model_operations x
                        where x.operation_id = mo.operation_id and x.product_id = m.id)   then 'already applies'
           when o.is_active is false or j.is_active is false                              then 'retired operation or job'
           when exists (select 1 from public.model_operation_exclusions e
                        where e.operation_id = mo.operation_id and e.product_id = m.id)   then 'excluded'
           else 'insert'
         end as fate
  from my27 m
  join public.model_operations mo on mo.product_id = m.predecessor_id
  join public.operations o on o.id = mo.operation_id
  join public.jobs j on j.id = o.job_id
  where m.predecessor_id is not null
),
per_model as (
  select m.model, m.line, m.predecessor_id, count(p.operation_id) filter (where p.fate = 'insert') as n
  from my27 m left join pairs p on p.product_id = m.id
  group by m.model, m.line, m.predecessor_id
)
select 'MY27 by predecessor' as what, coalesce(predecessor_source, 'undecided') as value, count(*) as n
from my27 group by 2
union all
select 'would insert, by line', line, count(*) from pairs where fate = 'insert' group by line
union all
select 'would insert, by line', 'TOTAL', count(*) from pairs where fate = 'insert'
union all
select 'skipped', fate, count(*) from pairs where fate <> 'insert' group by fate
union all
select 'models that get nothing',
       model || ' (' || line || ') - ' ||
       case when predecessor_id is null then 'no predecessor (undecided, or decided none)'
            else 'already has everything its predecessor applies' end,
       0
from per_model where n = 0
union all
select 'models that get something', line, count(*) from per_model where n > 0 group by line
union all
select 'pairs to insert that already have a time of their own', '', count(*)
from pairs p
where p.fate = 'insert'
  and exists (select 1 from public.operation_time_models otm
              join public.operation_times ot on ot.id = otm.operation_time_id
              where otm.product_id = p.product_id and ot.operation_id = p.operation_id)
union all
select 'carry log table', case when to_regclass('public.model_operation_carry_log') is null
                               then 'not there yet' else 'ALREADY THERE: 012 has run' end, 0
order by 1, 2;
