-- =============================================================================
-- VIZO • Migración RPC transaccional de despacho + índices de rendimiento
-- Ejecutar en el SQL Editor de tu proyecto Supabase
-- =============================================================================

create index if not exists idx_vizo_space_products_space_created
  on public.vizo_space_products (space_id, created_at desc);

create index if not exists idx_vizo_space_orders_space_created
  on public.vizo_space_orders (space_id, created_at desc);

create or replace function public.dispatch_order_and_deduct_stock(
  p_order_id uuid,
  p_next_status text
)
returns jsonb
language plpgsql
security definer
as $$
declare
  v_order public.vizo_space_orders;
  v_prev_status text;
  v_clean_next text;
  v_item jsonb;
  v_qty_text text;
  v_qty integer;
  v_item_pid_text text;
  v_item_pid uuid;
  v_item_sku text;
  v_item_name text;
  v_product_id uuid;
  v_updated_product record;
  v_updated_stocks jsonb := '[]'::jsonb;
  v_delta integer := 0;
begin
  v_clean_next := coalesce(nullif(trim(p_next_status), ''), 'Pendiente');

  select * into v_order
  from public.vizo_space_orders
  where id = p_order_id
  for update;

  if v_order.id is null then
    raise exception 'Pedido no encontrado';
  end if;

  if auth.uid() is not null
     and not exists (
       select 1
       from public.vizo_space_members m
       where m.space_id = v_order.space_id
         and m.user_id = auth.uid()
     )
     and not exists (
       select 1
       from public.vizo_spaces s
       where s.id = v_order.space_id
         and s.owner_id = auth.uid()
     ) then
    raise exception 'No autorizado para modificar este pedido';
  end if;

  v_prev_status := coalesce(nullif(trim(v_order.status), ''), 'Pendiente');

  if v_prev_status = v_clean_next then
    if jsonb_typeof(v_order.items) = 'array' then
      for v_item in select value from jsonb_array_elements(v_order.items)
      loop
        if jsonb_typeof(v_item) <> 'object' then
          continue;
        end if;
        v_item_pid_text := coalesce(nullif(trim(v_item->>'product_id'), ''), nullif(trim(v_item->>'id'), ''), '');
        v_item_pid := null;
        if v_item_pid_text ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
          v_item_pid := v_item_pid_text::uuid;
        end if;
        v_item_sku := upper(trim(coalesce(v_item->>'sku', '')));
        v_item_name := lower(trim(coalesce(v_item->>'name', '')));

        select p.id, p.stock, p.updated_at into v_updated_product
        from public.vizo_space_products p
        where p.space_id = v_order.space_id
          and (
            (v_item_pid is not null and p.id = v_item_pid)
            or (v_item_sku <> '' and upper(p.sku) = v_item_sku)
            or (v_item_name <> '' and lower(trim(p.name)) = v_item_name)
          )
        limit 1;

        if v_updated_product.id is not null then
          v_updated_stocks := v_updated_stocks || jsonb_build_array(
            jsonb_build_object(
              'id', v_updated_product.id,
              'stock', v_updated_product.stock,
              'updated_at', v_updated_product.updated_at
            )
          );
        end if;
      end loop;
    end if;

    return jsonb_build_object(
      'ok', true,
      'already_updated', true,
      'order', to_jsonb(v_order),
      'updated_stocks', v_updated_stocks
    );
  end if;

  if v_prev_status = 'Pendiente' and v_clean_next <> 'Pendiente' and v_clean_next <> 'Anulado' then
    v_delta := -1;
  elsif v_prev_status in ('Preparando', 'Enviado') and v_clean_next = 'Anulado' then
    v_delta := 1;
  else
    v_delta := 0;
  end if;

  if v_delta <> 0 and jsonb_typeof(v_order.items) = 'array' then
    for v_item in select value from jsonb_array_elements(v_order.items)
    loop
      if jsonb_typeof(v_item) <> 'object' then
        continue;
      end if;

      v_qty_text := coalesce(nullif(trim(v_item->>'qty'), ''), nullif(trim(v_item->>'quantity'), ''), '1');
      if v_qty_text ~ '^\d+(\.\d+)?$' then
        v_qty := greatest(1, floor(v_qty_text::numeric)::integer);
      else
        v_qty := 1;
      end if;

      v_item_pid_text := coalesce(nullif(trim(v_item->>'product_id'), ''), nullif(trim(v_item->>'id'), ''), '');
      v_item_pid := null;
      if v_item_pid_text ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
        v_item_pid := v_item_pid_text::uuid;
      end if;

      v_item_sku := upper(trim(coalesce(v_item->>'sku', '')));
      v_item_name := lower(trim(coalesce(v_item->>'name', '')));
      v_product_id := null;

      select p.id into v_product_id
      from public.vizo_space_products p
      where p.space_id = v_order.space_id
        and (
          (v_item_pid is not null and p.id = v_item_pid)
          or (v_item_sku <> '' and upper(p.sku) = v_item_sku)
          or (v_item_name <> '' and lower(trim(p.name)) = v_item_name)
        )
      limit 1
      for update;

      if v_product_id is not null then
        update public.vizo_space_products
        set stock = greatest(0, stock + (v_delta * v_qty)),
            updated_at = now()
        where id = v_product_id
        returning id, stock, updated_at into v_updated_product;

        v_updated_stocks := v_updated_stocks || jsonb_build_array(
          jsonb_build_object(
            'id', v_updated_product.id,
            'stock', v_updated_product.stock,
            'updated_at', v_updated_product.updated_at
          )
        );
      end if;
    end loop;
  end if;

  update public.vizo_space_orders
  set status = v_clean_next,
      updated_at = now()
  where id = p_order_id
  returning * into v_order;

  return jsonb_build_object(
    'ok', true,
    'already_updated', false,
    'order', to_jsonb(v_order),
    'updated_stocks', v_updated_stocks
  );
end;
$$;
