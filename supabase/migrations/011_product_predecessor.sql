-- =============================================================================
-- 011_product_predecessor.sql
--
-- Which product a model carries over from: products.predecessor_id.
--
--   a) Five columns on public.products:
--        predecessor_id      the product this one carries over from (null = none)
--        predecessor_source  null    = never decided (predecessor_id is then null too)
--                            'rule'  = set by the default rule below
--                            'manual'= set by a person; with predecessor_id null it means
--                                      "decided: carries over from nothing"
--        predecessor_set_by, predecessor_set_at, predecessor_note   who / when / why (manual only)
--   b) A trigger, so a change through the app or the API (roles authenticated / anon):
--        - is refused unless the person is a manager or admin with write access;
--        - is ALWAYS stamped 'manual', by auth.uid(), now(): the browser cannot claim 'rule' or
--          name someone else.
--      The SQL editor (postgres) and the server key (service_role) are not stamped, so this file
--      can write 'rule'. To override by hand in the SQL editor, set the columns yourself (the
--      template at the end).
--   c) Fills predecessor_id for the MY27 products with the default rule, the same rule as
--      src/lib/predecessors.ts rulePredecessor: the twin (model identical apart from -MYnn / -MYnn.n)
--      from the NEAREST PRECEDING model year; two twins in that year = no choice. Left undecided,
--      for a person to decide:
--        - a product with twins in BOTH MY26 and MY26.5 (which one carries over is a person's call);
--        - a product whose twin's structure is thin: fewer live operations (model_operations links
--          whose operation and job are active) than half the median of the MY26 / MY26.5 products
--          on the MY27 product's line.
--      Only rows never decided (predecessor_source is null). On 11 Dec 2026 that is 121 products
--      (118 MY26, 3 MY26.5: 58C, 55J, 55N); 10 with both twins, 3 thin twins (88J, 50V, 50U)
--      and 5 with no twin stay null. If the count is not 121 the whole file rolls back.
--      Re-running skips (c) with a notice.
--
-- Changes nothing else: no figure, link or time moves (Stage 1 of the carry-over).
-- Before running: 011_precheck.sql (read only). To undo: 011_product_predecessor_rollback.sql.
-- Run in the Supabase SQL editor (project kefllvzdvxbonqnyijpv) as the default postgres role.
-- =============================================================================

begin;

-- ---------------------------------------------------------------------------
-- a) Columns
-- ---------------------------------------------------------------------------
alter table public.products
  add column if not exists predecessor_id uuid references public.products(id) on delete set null,
  add column if not exists predecessor_source text,
  add column if not exists predecessor_set_by uuid references public.profiles(id) on delete set null,
  add column if not exists predecessor_set_at timestamptz,
  add column if not exists predecessor_note text;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'products_predecessor_source_check') then
    alter table public.products add constraint products_predecessor_source_check
      check (predecessor_source in ('rule', 'manual'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'products_predecessor_not_self') then
    alter table public.products add constraint products_predecessor_not_self
      check (predecessor_id is distinct from id);
  end if;
  -- 'rule' always names a product; an undecided row names none.
  if not exists (select 1 from pg_constraint where conname = 'products_predecessor_consistent') then
    alter table public.products add constraint products_predecessor_consistent
      check (
        (predecessor_source is null and predecessor_id is null)
        or (predecessor_source = 'rule' and predecessor_id is not null)
        or predecessor_source = 'manual'
      );
  end if;
end $$;

create index if not exists products_predecessor_id_idx on public.products (predecessor_id);

comment on column public.products.predecessor_id is
  'The product this model carries over from (MY27 -> MY26). See src/lib/predecessors.ts and 011.';
comment on column public.products.predecessor_source is
  'null = undecided; rule = default rule (011); manual = set by a person (predecessor_id null = decided none).';

-- ---------------------------------------------------------------------------
-- b) Who may change it through the API, and the stamp.
--    May: has write access AND role manager or admin (changing the line's structure, as in
--    src/lib/permissions.ts canEditStructure). The role is read here, SECURITY DEFINER, like the
--    009 helpers; it answers only about the caller, so EXECUTE is granted as 009 grants its own.
-- ---------------------------------------------------------------------------
create or replace function public.jmotion_can_edit_structure()
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select public.jmotion_can_write()
     and coalesce((select p.role in ('manager', 'admin') from public.profiles p where p.id = auth.uid()), false)
$$;

revoke all on function public.jmotion_can_edit_structure() from public;
grant execute on function public.jmotion_can_edit_structure() to anon, authenticated, service_role;

-- Not security definer: current_user is the role the request runs as (as 009's profile trigger).
create or replace function public.jmotion_products_predecessor()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  if current_user not in ('authenticated', 'anon') then
    return new;   -- SQL editor, server key, sync functions: unstamped
  end if;

  if tg_op = 'UPDATE'
     and new.predecessor_id     is not distinct from old.predecessor_id
     and new.predecessor_source is not distinct from old.predecessor_source
     and new.predecessor_note   is not distinct from old.predecessor_note
     and new.predecessor_set_by is not distinct from old.predecessor_set_by
     and new.predecessor_set_at is not distinct from old.predecessor_set_at then
    return new;   -- an ordinary product edit that leaves the predecessor alone
  end if;

  if tg_op = 'INSERT'
     and new.predecessor_id is null and new.predecessor_source is null
     and new.predecessor_note is null and new.predecessor_set_by is null and new.predecessor_set_at is null then
    return new;   -- a new product with no predecessor given
  end if;

  if not public.jmotion_can_edit_structure() then
    raise exception 'Only a manager or an administrator can change which model this carries over from.'
      using errcode = '42501';
  end if;

  if new.predecessor_id is not null then
    if new.predecessor_id = new.id then
      raise exception 'A model cannot carry over from itself.' using errcode = '23514';
    end if;
    -- No loops: walking back from the new predecessor must never reach this product.
    if exists (
      with recursive back(id, depth) as (
        select new.predecessor_id, 1
        union all
        select p.predecessor_id, b.depth + 1
        from back b join public.products p on p.id = b.id
        where p.predecessor_id is not null and b.depth < 50
      )
      select 1 from back where id = new.id
    ) then
      raise exception 'That would make a loop: the chosen model already carries over from this one.' using errcode = '23514';
    end if;
  end if;

  new.predecessor_source := 'manual';
  new.predecessor_set_by := auth.uid();
  new.predecessor_set_at := now();
  return new;
end;
$$;

drop trigger if exists jmotion_products_predecessor on public.products;
create trigger jmotion_products_predecessor
  before insert or update on public.products
  for each row execute function public.jmotion_products_predecessor();

-- ---------------------------------------------------------------------------
-- c) The default rule, MY27 only, undecided rows only.
-- ---------------------------------------------------------------------------
do $$
declare
  n integer;
  already integer;
begin
  select count(*) into already from public.products where predecessor_source is not null;
  if already > 0 then
    raise notice '011: % products already have a predecessor decision; the default rule was not run again.', already;
    return;
  end if;

  with p as (
    select id, model,
           regexp_replace(model, '-MY[0-9]+(\.[0-9]+)?$', '') as stem,
           (regexp_match(model, '-MY([0-9]+(\.[0-9]+)?)$'))[1]::numeric as yr
    from public.products
    where model ~ '-MY[0-9]+(\.[0-9]+)?$'
  ),
  twins as (                       -- every earlier-year twin of an MY27 product
    select m.id as product_id, t.id as twin_id, t.yr
    from p m
    join p t on t.stem = m.stem and t.yr < m.yr and t.id <> m.id
    where m.yr = 27
  ),
  nearest as (                     -- the nearest year's twins only
    select product_id, twin_id
    from (select tw.*, max(yr) over (partition by product_id) as top from twins tw) x
    where yr = top
  ),
  one as (                         -- exactly one twin in that year, or no choice
    select product_id, (array_agg(twin_id))[1] as twin_id
    from nearest
    group by product_id
    having count(*) = 1
  ),
  both_years as (                  -- twins in MY26 AND MY26.5: left for a person
    select product_id
    from twins
    group by product_id
    having bool_or(yr = 26) and bool_or(yr = 26.5)
  ),
  live as (                        -- live operations per product
    select mo.product_id, count(*) as n
    from public.model_operations mo
    join public.operations o on o.id = mo.operation_id and o.is_active is not false
    join public.jobs j on j.id = o.job_id and j.is_active is not false
    group by mo.product_id
  ),
  line_median as (                 -- per line, over its MY26 / MY26.5 products
    select pr.production_line_id, percentile_cont(0.5) within group (order by coalesce(l.n, 0)) as m
    from public.products pr
    left join live l on l.product_id = pr.id
    where pr.model ~ '-MY26(\.5)?$'
    group by pr.production_line_id
  ),
  decided as (                     -- ...not both years, and that twin is not thin
    select one.product_id, one.twin_id
    from one
    join public.products me on me.id = one.product_id
    left join live tl on tl.product_id = one.twin_id
    left join line_median lm on lm.production_line_id is not distinct from me.production_line_id
    where one.product_id not in (select product_id from both_years)
      and not (coalesce(lm.m, 0) > 0 and coalesce(tl.n, 0) < 0.5 * lm.m)
  )
  update public.products pr
     set predecessor_id = d.twin_id,
         predecessor_source = 'rule',
         predecessor_set_by = null,
         predecessor_set_at = now(),
         predecessor_note = null
    from decided d
   where pr.id = d.product_id
     and pr.predecessor_source is null;

  get diagnostics n = row_count;
  if n <> 121 then
    raise exception '011: expected the default rule to set 121 MY27 products, it would set %. Nothing was written.', n;
  end if;
  raise notice '011: predecessor set on % MY27 products by the default rule.', n;
end $$;

commit;

-- ---------------------------------------------------------------------------
-- d) Verification (read only). Expect: rule 121 (MY26 118, MY26.5 3), undecided MY27 18
--    (both twins: 53A, 53S, 58A, 58B, 58D, 85FBP, 85JBP, 85KBP, 85QBP, 85VBP;
--     no twin: 61A, 61C, 61D, 80DOB, 9JOB; thin twin: 88J, 50V, 50U).
-- ---------------------------------------------------------------------------
select 'MY27 by source' as what, coalesce(predecessor_source, 'undecided') as value, count(*)::text as n
from public.products where model ~ '-MY27$' group by 2
union all
select 'rule picks, by predecessor year', substring(t.model from '-MY([0-9.]+)$'), count(*)::text
from public.products p join public.products t on t.id = p.predecessor_id
where p.model ~ '-MY27$' and p.predecessor_source = 'rule' group by 2
union all
select 'undecided MY27', p.product_code || '  ' || p.model, ''
from public.products p where p.model ~ '-MY27$' and p.predecessor_source is null
order by 1, 2;

-- ---------------------------------------------------------------------------
-- Template: Cam's answer, by hand in the SQL editor (postgres is not stamped, so stamp it here).
-- Replace the codes and the note; leave predecessor code null for "carries over from nothing".
-- ---------------------------------------------------------------------------
-- update public.products p
--    set predecessor_id     = (select id from public.products where product_code = '50Q-MY26'),
--        predecessor_source = 'manual',
--        predecessor_set_at = now(),
--        predecessor_note   = 'Cam, 12 Dec 2026: 48V version of FA.25-1.SG'
--  where p.product_code = '61C-MY27';
