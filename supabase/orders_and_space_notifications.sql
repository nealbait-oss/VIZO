-- =============================================================================
-- VIZO • Migración idempotente: Detalle completo de pedidos + Notificaciones por almacén
-- Ejecutar en el SQL Editor de tu proyecto Supabase si tu base ya existía previamente.
-- =============================================================================

-- 1. Nuevas columnas de entrega, contacto y metadatos JSON en vizo_space_orders
alter table public.vizo_space_orders
  add column if not exists delivery_method text default '',
  add column if not exists customer_district text default '',
  add column if not exists address_reference text default '',
  add column if not exists customer_notes text default '',
  add column if not exists delivery_info jsonb not null default '{}'::jsonb,
  add column if not exists metadata jsonb not null default '{}'::jsonb;

-- 2. Actualizar vizo_public_gateway para capturar modalidad, distrito, referencia, notas y JSONs
create or replace function public.vizo_public_gateway(
  p_public_key text,
  p_action text,
  p_payload jsonb default '{}'::jsonb
)
returns jsonb
language plpgsql
security definer
as $$
declare
  v_space public.vizo_spaces;
  v_order public.vizo_space_orders;
  v_order_code text;
begin
  select s.* into v_space
  from public.vizo_spaces s
  where s.public_key = trim(p_public_key)
  limit 1;

  if v_space.id is null then
    select s.* into v_space
    from public.vizo_spaces s
    where upper(
      coalesce(
        to_jsonb(s)->>'warehouse_code',
        to_jsonb(s)->>'join_code',
        ''
      )
    ) = upper(trim(p_public_key))
    limit 1;
  end if;

  if v_space.id is null then
    return jsonb_build_object('ok', false, 'error', 'Invalid public_key');
  end if;

  if p_action = 'get_products' then
    return coalesce(
      (
        select jsonb_agg(
          jsonb_build_object(
            'id', p.id,
            'sku', p.sku,
            'name', p.name,
            'category', p.category,
            'price', p.price,
            'stock', p.stock,
            'image_url', p.image_url,
            'show_in_store', p.show_in_store
          )
          order by p.created_at desc
        )
        from public.vizo_space_products p
        where p.space_id = v_space.id
          and p.show_in_store = true
      ),
      '[]'::jsonb
    );
  elsif p_action = 'create_order' then
    v_order_code := coalesce(
      nullif(p_payload->>'order_code', ''),
      nullif(p_payload->>'order_id', ''),
      'ORD-' || floor(100000 + random() * 900000)::text
    );

    insert into public.vizo_space_orders (
      space_id,
      order_code,
      customer_name,
      customer_phone,
      delivery_method,
      customer_address,
      customer_district,
      address_reference,
      payment_method,
      transaction_code,
      customer_notes,
      delivery_info,
      metadata,
      items,
      total,
      status,
      source_domain
    )
    values (
      v_space.id,
      v_order_code,
      coalesce(
        nullif(p_payload->>'customer_name', ''),
        nullif(p_payload#>>'{customer,name}', ''),
        nullif(p_payload#>>'{metadata,customer_name}', ''),
        'Cliente'
      ),
      coalesce(
        nullif(p_payload->>'customer_phone', ''),
        nullif(p_payload->>'phone', ''),
        nullif(p_payload#>>'{customer,phone}', ''),
        nullif(p_payload#>>'{delivery_info,phone}', ''),
        nullif(p_payload#>>'{metadata,phone}', ''),
        ''
      ),
      coalesce(
        nullif(p_payload->>'delivery_method', ''),
        nullif(p_payload->>'delivery_type', ''),
        nullif(p_payload#>>'{delivery_info,method}', ''),
        nullif(p_payload#>>'{delivery_info,mode}', ''),
        nullif(p_payload#>>'{metadata,delivery_method}', ''),
        ''
      ),
      coalesce(
        nullif(p_payload->>'customer_address', ''),
        nullif(p_payload->>'address', ''),
        nullif(p_payload#>>'{delivery_info,address}', ''),
        nullif(p_payload#>>'{customer,address}', ''),
        nullif(p_payload#>>'{customer,delivery}', ''),
        ''
      ),
      coalesce(
        nullif(p_payload->>'customer_district', ''),
        nullif(p_payload->>'district', ''),
        nullif(p_payload#>>'{delivery_info,district}', ''),
        nullif(p_payload#>>'{customer,district}', ''),
        nullif(p_payload#>>'{metadata,district}', ''),
        ''
      ),
      coalesce(
        nullif(p_payload->>'address_reference', ''),
        nullif(p_payload->>'reference', ''),
        nullif(p_payload#>>'{delivery_info,reference}', ''),
        nullif(p_payload#>>'{customer,reference}', ''),
        nullif(p_payload#>>'{metadata,reference}', ''),
        ''
      ),
      coalesce(
        nullif(p_payload->>'payment_method', ''),
        nullif(p_payload#>>'{metadata,payment_method}', ''),
        ''
      ),
      coalesce(
        nullif(p_payload->>'transaction_code', ''),
        nullif(p_payload#>>'{metadata,transaction_code}', ''),
        ''
      ),
      coalesce(
        nullif(p_payload->>'customer_notes', ''),
        nullif(p_payload->>'notes', ''),
        nullif(p_payload#>>'{delivery_info,notes}', ''),
        nullif(p_payload#>>'{metadata,notes}', ''),
        ''
      ),
      coalesce(p_payload->'delivery_info', '{}'::jsonb),
      coalesce(p_payload->'metadata', '{}'::jsonb),
      coalesce(p_payload->'items', '[]'::jsonb),
      coalesce((p_payload->>'total')::numeric, 0),
      'Pendiente',
      coalesce(p_payload->>'domain', '')
    )
    returning * into v_order;

    return jsonb_build_object(
      'ok', true,
      'order_code', v_order.order_code,
      'status', v_order.status,
      'order', to_jsonb(v_order)
    );
  elsif p_action = 'track_order' then
    v_order_code := coalesce(p_payload->>'order_code', p_payload->>'orderCode', '');

    select * into v_order
    from public.vizo_space_orders
    where space_id = v_space.id
      and order_code = v_order_code
    order by created_at desc
    limit 1;

    if v_order.id is null then
      return jsonb_build_object('ok', false, 'order_code', v_order_code, 'status', null);
    end if;

    return jsonb_build_object(
      'ok', true,
      'order_code', v_order.order_code,
      'status', v_order.status,
      'updated_at', v_order.updated_at,
      'order', to_jsonb(v_order)
    );
  end if;

  return jsonb_build_object('ok', false, 'error', 'Unknown action');
end;
$$;

grant execute on function public.vizo_public_gateway(text, text, jsonb) to anon, authenticated;

-- 3. Preferencia independiente de notificaciones por almacén (`notifications_enabled`)
alter table public.vizo_space_members
  add column if not exists notifications_enabled boolean not null default true;

alter table public.vizo_device_tokens
  add column if not exists notifications_enabled boolean not null default true;

-- 4. Permitir múltiples almacenes activos por dispositivo y respetar `notifications_enabled`
drop function if exists public.upsert_vizo_device_token(uuid, text, text, text);
create or replace function public.upsert_vizo_device_token(
  p_space_id uuid,
  p_token text,
  p_platform text default 'android',
  p_device_name text default ''
)
returns jsonb
language plpgsql
security definer
as $$
declare
  v_uid uuid := auth.uid();
  v_clean_token text := trim(coalesce(p_token, ''));
  v_member_enabled boolean := true;
begin
  if v_uid is null then
    raise exception 'No autenticado';
  end if;

  if p_space_id is null or v_clean_token = '' then
    return jsonb_build_object('ok', false, 'error', 'space_id y token requeridos');
  end if;

  if not exists (
    select 1 from public.vizo_spaces s
    where s.id = p_space_id
      and (
        s.owner_id = v_uid
        or exists (
          select 1 from public.vizo_space_members m
          where m.space_id = p_space_id and m.user_id = v_uid
        )
      )
  ) then
    raise exception 'Sin permisos sobre este espacio';
  end if;

  select coalesce(m.notifications_enabled, true) into v_member_enabled
  from public.vizo_space_members m
  where m.space_id = p_space_id
    and m.user_id = v_uid
  limit 1;

  -- Solo limpiar el token si pertenecía a otro usuario (mantiene otros almacenes del mismo usuario)
  delete from public.vizo_device_tokens
  where token = v_clean_token
    and user_id <> v_uid;

  insert into public.vizo_device_tokens (
    space_id,
    user_id,
    token,
    platform,
    device_name,
    notifications_enabled,
    updated_at
  )
  values (
    p_space_id,
    v_uid,
    v_clean_token,
    coalesce(nullif(trim(p_platform), ''), 'android'),
    coalesce(trim(p_device_name), ''),
    coalesce(v_member_enabled, true),
    now()
  )
  on conflict (space_id, token) do update
    set user_id = excluded.user_id,
        platform = excluded.platform,
        device_name = excluded.device_name,
        notifications_enabled = coalesce(vizo_device_tokens.notifications_enabled, excluded.notifications_enabled),
        updated_at = now();

  return jsonb_build_object('ok', true, 'space_id', p_space_id);
end;
$$;

-- 5. RPC para activar/desactivar notificaciones por almacén
drop function if exists public.set_space_notification_preference(uuid, boolean, text);
create or replace function public.set_space_notification_preference(
  p_space_id uuid,
  p_enabled boolean,
  p_token text default ''
)
returns jsonb
language plpgsql
security definer
as $$
declare
  v_uid uuid := auth.uid();
  v_clean_token text := trim(coalesce(p_token, ''));
  v_enabled boolean := coalesce(p_enabled, true);
begin
  if v_uid is null then
    raise exception 'No autenticado';
  end if;

  if p_space_id is null then
    return jsonb_build_object('ok', false, 'error', 'space_id requerido');
  end if;

  if not exists (
    select 1 from public.vizo_spaces s
    where s.id = p_space_id
      and (
        s.owner_id = v_uid
        or exists (
          select 1 from public.vizo_space_members m
          where m.space_id = p_space_id and m.user_id = v_uid
        )
      )
  ) then
    raise exception 'Sin permisos sobre este espacio';
  end if;

  insert into public.vizo_space_members (space_id, user_id, role, notifications_enabled)
  values (p_space_id, v_uid, 'owner', v_enabled)
  on conflict (space_id, user_id) do update
    set notifications_enabled = v_enabled;

  update public.vizo_device_tokens
  set notifications_enabled = v_enabled,
      updated_at = now()
  where space_id = p_space_id
    and user_id = v_uid;

  if v_clean_token <> '' then
    insert into public.vizo_device_tokens (
      space_id,
      user_id,
      token,
      platform,
      notifications_enabled,
      updated_at
    )
    values (p_space_id, v_uid, v_clean_token, 'android', v_enabled, now())
    on conflict (space_id, token) do update
      set user_id = v_uid,
          notifications_enabled = v_enabled,
          updated_at = now();
  end if;

  return jsonb_build_object('ok', true, 'space_id', p_space_id, 'notifications_enabled', v_enabled);
end;
$$;

grant execute on function public.upsert_vizo_device_token(uuid, text, text, text) to authenticated;
grant execute on function public.set_space_notification_preference(uuid, boolean, text) to authenticated;
