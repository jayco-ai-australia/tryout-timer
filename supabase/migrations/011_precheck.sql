-- 011_precheck.sql — READ ONLY. Run before 011_product_predecessor.sql.
-- Shows what 011's default rule would do to the MY27 products, without writing anything.
-- Expect (11 Dec 2026): window MY26 only 121, both 10, MY26.5 only 3, none 5;
-- rule would set 121 (MY26 118, MY26.5 3); both twins, left undecided 10; thin twin, left
-- undecided 3 (88J, 50V, 50U); no ambiguous; and no products.predecessor_* columns yet.

with p as (
  select id, product_code, model, production_line_id,
         regexp_replace(model, '-MY[0-9]+(\.[0-9]+)?$', '') as stem,
         (regexp_match(model, '-MY([0-9]+(\.[0-9]+)?)$'))[1]::numeric as yr
  from public.products
  where model ~ '-MY[0-9]+(\.[0-9]+)?$'
),
my27 as (select * from p where yr = 27),
twins as (
  select m.id as product_id, t.id as twin_id, t.yr
  from my27 m join p t on t.stem = m.stem and t.yr < m.yr and t.id <> m.id
),
win as (
  select m.id, bool_or(t.yr = 26) as has26, bool_or(t.yr = 26.5) as has265
  from my27 m left join twins t on t.product_id = m.id
  group by m.id
),
nearest as (
  select product_id, twin_id, yr
  from (select tw.*, max(yr) over (partition by product_id) as top from twins tw) x
  where yr = top
),
pick as (
  select product_id, count(*) as n, max(yr) as yr, (array_agg(twin_id))[1] as twin_id
  from nearest group by product_id
),
live as (
  select mo.product_id, count(*) as n
  from public.model_operations mo
  join public.operations o on o.id = mo.operation_id and o.is_active is not false
  join public.jobs j on j.id = o.job_id and j.is_active is not false
  group by mo.product_id
),
line_median as (
  select pr.production_line_id, percentile_cont(0.5) within group (order by coalesce(l.n, 0)) as m
  from public.products pr left join live l on l.product_id = pr.id
  where pr.model ~ '-MY26(\.5)?$'
  group by pr.production_line_id
),
judged as (
  select pk.*, coalesce(tl.n, 0) as twin_ops, lm.m as line_m,
         (coalesce(lm.m, 0) > 0 and coalesce(tl.n, 0) < 0.5 * lm.m) as thin,
         (coalesce(w.has26, false) and coalesce(w.has265, false)) as both_years
  from pick pk
  join public.products me on me.id = pk.product_id
  join win w on w.id = pk.product_id
  left join live tl on tl.product_id = pk.twin_id
  left join line_median lm on lm.production_line_id is not distinct from me.production_line_id
  where pk.n = 1
)
select 'window' as what,
       case when coalesce(has26,false) and coalesce(has265,false) then 'both MY26 and MY26.5'
            when coalesce(has26,false) then 'MY26 only'
            when coalesce(has265,false) then 'MY26.5 only'
            else 'none' end as value,
       count(*) as n
from win group by 2
union all
select 'rule would set, predecessor year', 'MY' || yr::text, count(*) from judged where not thin and not both_years group by yr
union all
select 'both MY26 and MY26.5 twins, left undecided', me.product_code || '  ' || me.model, 1
from judged j join public.products me on me.id = j.product_id where j.both_years
union all
select 'thin twin, left undecided', me.product_code || ' -> ' || t.product_code || ' (' || j.twin_ops || ' live ops, line median ' || j.line_m || ')', 1
from judged j join public.products me on me.id = j.product_id join public.products t on t.id = j.twin_id where j.thin and not j.both_years
union all
select 'rule ambiguous (two twins in nearest year)', '', count(*) from pick where n > 1
union all
select 'predecessor columns already on products', string_agg(column_name, ', '), count(*)
from information_schema.columns
where table_schema = 'public' and table_name = 'products' and column_name like 'predecessor%'
order by 1, 2;
