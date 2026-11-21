-- =============================================================================
-- VIZO • Habilitar eliminación de espacios (RLS FOR DELETE)
-- Ejecutar en el SQL Editor de tu proyecto Supabase
-- =============================================================================

alter table if exists public.vizo_spaces enable row level security;
alter table if exists public.vizo_space_members enable row level security;
alter table if exists public.vizo_space_products enable row level security;
alter table if exists public.vizo_space_orders enable row level security;

-- 1. Eliminar espacios en `vizo_spaces` (solo propietario autenticado)
drop policy if exists "vizo_spaces_owner_delete" on public.vizo_spaces;
drop policy if exists "vizo_spaces_delete" on public.vizo_spaces;
create policy "vizo_spaces_delete"
  on public.vizo_spaces
  for delete
  to authenticated
  using (owner_id = auth.uid());

-- 2. Eliminar productos asociados en `vizo_space_products` (solo miembros/propietario)
drop policy if exists "vizo_space_products_owner_delete" on public.vizo_space_products;
drop policy if exists "vizo_space_products_delete" on public.vizo_space_products;
create policy "vizo_space_products_delete"
  on public.vizo_space_products
  for delete
  to authenticated
  using (
    exists (
      select 1 from public.vizo_spaces s
      where s.id = vizo_space_products.space_id
        and s.owner_id = auth.uid()
    )
    or exists (
      select 1 from public.vizo_space_members m
      where m.space_id = vizo_space_products.space_id
        and m.user_id = auth.uid()
    )
  );

-- 3. Eliminar pedidos asociados en `vizo_space_orders` (solo miembros/propietario)
drop policy if exists "vizo_space_orders_owner_delete" on public.vizo_space_orders;
drop policy if exists "vizo_space_orders_delete" on public.vizo_space_orders;
create policy "vizo_space_orders_delete"
  on public.vizo_space_orders
  for delete
  to authenticated
  using (
    exists (
      select 1 from public.vizo_spaces s
      where s.id = vizo_space_orders.space_id
        and s.owner_id = auth.uid()
    )
    or exists (
      select 1 from public.vizo_space_members m
      where m.space_id = vizo_space_orders.space_id
        and m.user_id = auth.uid()
    )
  );

-- 4. Eliminar membresías asociadas en `vizo_space_members` (solo propio usuario o propietario)
drop policy if exists "vizo_space_members_owner_delete" on public.vizo_space_members;
drop policy if exists "vizo_space_members_delete" on public.vizo_space_members;
create policy "vizo_space_members_delete"
  on public.vizo_space_members
  for delete
  to authenticated
  using (
    user_id = auth.uid()
    or exists (
      select 1 from public.vizo_spaces s
      where s.id = vizo_space_members.space_id
        and s.owner_id = auth.uid()
    )
  );
