-- 011_product_predecessor_rollback.sql — undoes 011_product_predecessor.sql.
--
-- WARNING: this DROPS the five products.predecessor_* columns, and with them every predecessor
-- decision, including the ones people set by hand. Look first:
--   select product_code, model, predecessor_source, predecessor_note
--   from public.products where predecessor_source = 'manual';
-- Nothing else is touched.

begin;
drop trigger if exists jmotion_products_predecessor on public.products;
drop function if exists public.jmotion_products_predecessor();
drop function if exists public.jmotion_can_edit_structure();
alter table public.products
  drop constraint if exists products_predecessor_consistent,
  drop constraint if exists products_predecessor_not_self,
  drop constraint if exists products_predecessor_source_check;
drop index if exists public.products_predecessor_id_idx;
alter table public.products
  drop column if exists predecessor_note,
  drop column if exists predecessor_set_at,
  drop column if exists predecessor_set_by,
  drop column if exists predecessor_source,
  drop column if exists predecessor_id;
commit;
