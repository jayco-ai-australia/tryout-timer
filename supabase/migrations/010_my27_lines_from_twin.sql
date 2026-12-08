-- 010_my27_lines_from_twin.sql
--
-- Give each MY27 product with no production line the line of its MY26 / MY26.5 twin.
--   Twin = a product whose model is identical apart from the -MYnn / -MYnn.n suffix.
--   Writes ONLY products.production_line_id, and ONLY where it is NULL now.
--   Skips (leaves untouched) an MY27 product with no twin, with a twin that has no line,
--   or whose twins are on different lines. Nothing is guessed.
-- One statement inside one DO block: if the count is not exactly 106 it raises, and nothing
-- is written. Rollback: 010_my27_lines_from_twin_rollback.sql.

do $$
declare
  n integer;
begin
  with my27 as (
    select id, regexp_replace(model, '-MY[0-9]+(\.[0-9]+)?$', '') as stem
    from public.products
    where model ~ '-MY27$'
      and production_line_id is null
  ),
  twins as (
    select m.id as my27_id, t.production_line_id as line_id
    from my27 m
    join public.products t
      on t.model ~ '-MY26(\.5)?$'
     and regexp_replace(t.model, '-MY[0-9]+(\.[0-9]+)?$', '') = m.stem
  ),
  decided as (
    select my27_id, (array_agg(line_id))[1] as line_id
    from twins
    group by my27_id
    having count(*) = count(line_id)        -- every twin has a line
       and count(distinct line_id) = 1      -- and they all agree
  )
  update public.products p
     set production_line_id = d.line_id
    from decided d
   where p.id = d.my27_id
     and p.production_line_id is null;

  get diagnostics n = row_count;
  if n <> 106 then
    raise exception 'Expected 106 MY27 products, would have set %. Nothing was written.', n;
  end if;
  raise notice '010: production_line_id set on % MY27 products from their MY26 twin.', n;
end $$;
