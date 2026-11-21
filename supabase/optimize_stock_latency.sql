-- =============================================================================
-- VIZO • Optimización de latencia de stock, embeddings ligeros e índices RLS
-- Ejecutar en el SQL Editor de tu proyecto Supabase
-- =============================================================================

create index if not exists idx_vizo_spaces_owner_id
  on public.vizo_spaces (owner_id);

create index if not exists idx_vizo_space_members_user_id
  on public.vizo_space_members (user_id);

create index if not exists idx_vizo_space_products_space_created
  on public.vizo_space_products (space_id, created_at desc);

create index if not exists idx_vizo_space_orders_space_created
  on public.vizo_space_orders (space_id, created_at desc);

-- RPC ligera de stock: devuelve solo { id, stock, updated_at } (sin Base64/embeddings)
drop function if exists public.adjust_product_stock(uuid, integer);
create or replace function public.adjust_product_stock(
  p_product_id uuid,
  p_delta integer
)
returns jsonb
language plpgsql
security definer
as $$
declare
  v_product record;
begin
  if auth.uid() is not null then
    select p.id into v_product
    from public.vizo_space_products p
    where p.id = p_product_id
      and (
        exists (
          select 1
          from public.vizo_space_members m
          where m.space_id = p.space_id
            and m.user_id = auth.uid()
        )
        or exists (
          select 1
          from public.vizo_spaces s
          where s.id = p.space_id
            and s.owner_id = auth.uid()
        )
      );

    if v_product.id is null then
      raise exception 'No autorizado o producto no encontrado';
    end if;
  end if;

  update public.vizo_space_products
  set stock = greatest(0, stock + coalesce(p_delta, 0)),
      updated_at = now()
  where id = p_product_id
  returning id, stock, updated_at into v_product;

  return jsonb_build_object(
    'id', v_product.id,
    'stock', v_product.stock,
    'updated_at', v_product.updated_at
  );
end;
$$;

-- RPC ligera de aprendizaje continuo: actualiza solo la columna `embedding` sin retorno pesado
create or replace function public.update_product_embeddings_only(
  p_product_id uuid,
  p_embedding jsonb
)
returns void
language plpgsql
security definer
as $$
begin
  if auth.uid() is not null
     and not exists (
       select 1
       from public.vizo_space_products p
       where p.id = p_product_id
         and (
           exists (
             select 1
             from public.vizo_space_members m
             where m.space_id = p.space_id
               and m.user_id = auth.uid()
           )
           or exists (
             select 1
             from public.vizo_spaces s
             where s.id = p.space_id
               and s.owner_id = auth.uid()
           )
         )
     ) then
    raise exception 'No autorizado o producto no encontrado';
  end if;

  update public.vizo_space_products
  set embedding = coalesce(p_embedding, '[]'::jsonb),
      updated_at = now()
  where id = p_product_id;
end;
$$;
