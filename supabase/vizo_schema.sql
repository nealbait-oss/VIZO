-- =============================================================================
-- VIZO • Esquema Completo Supabase (vizo_spaces, vizo_space_members, vizo_space_products, vizo_space_orders)
-- Ejecutar en el SQL Editor de tu proyecto Supabase
-- =============================================================================

create extension if not exists "pgcrypto";

-- 1. Espacios / Almacenes (vizo_spaces)
create table if not exists public.vizo_spaces (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  location text default 'Principal',
  join_code text unique not null,
  public_key text unique not null,
  allowed_domain text default '',
  owner_id uuid references auth.users(id) on delete set null,
  created_at timestamptz not null default now()
);

create index if not exists idx_vizo_spaces_owner_id
  on public.vizo_spaces (owner_id);

-- 2. Miembros por Almacén (vizo_space_members)
create table if not exists public.vizo_space_members (
  id uuid primary key default gen_random_uuid(),
  space_id uuid not null references public.vizo_spaces(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  role text not null default 'operator',
  notifications_enabled boolean not null default true,
  joined_at timestamptz not null default now(),
  unique (space_id, user_id)
);

alter table public.vizo_space_members
  add column if not exists notifications_enabled boolean not null default true;

create index if not exists idx_vizo_space_members_user_id
  on public.vizo_space_members (user_id);

-- 3. Productos e Inventario con Muestras Visuales (vizo_space_products)
create table if not exists public.vizo_space_products (
  id uuid primary key default gen_random_uuid(),
  space_id uuid not null references public.vizo_spaces(id) on delete cascade,
  sku text not null,
  name text not null,
  category text default 'General',
  price numeric(12,2) not null default 0,
  stock integer not null default 0,
  image_url text default '',
  show_in_store boolean not null default true,
  visual_samples jsonb not null default '[]'::jsonb,
  embedding jsonb not null default '[]'::jsonb,
  ocr_keywords jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Migración idempotente para bases existentes: columnas `embedding` y `ocr_keywords` (jsonb)
alter table public.vizo_space_products
  add column if not exists embedding jsonb not null default '[]'::jsonb;

alter table public.vizo_space_products
  add column if not exists ocr_keywords jsonb not null default '[]'::jsonb;

do $$
begin
  if exists (
    select 1
    from information_schema.tables
    where table_schema = 'public'
      and table_name = 'vizo_products'
  ) then
    alter table public.vizo_products
      add column if not exists embedding jsonb not null default '[]'::jsonb;
  end if;
end $$;

-- 4. Pedidos Web en Tiempo Real (vizo_space_orders)
create table if not exists public.vizo_space_orders (
  id uuid primary key default gen_random_uuid(),
  space_id uuid not null references public.vizo_spaces(id) on delete cascade,
  order_code text not null,
  customer_name text not null,
  customer_phone text default '',
  delivery_method text default '',
  customer_address text default '',
  customer_district text default '',
  address_reference text default '',
  payment_method text default '',
  transaction_code text default '',
  customer_notes text default '',
  delivery_info jsonb not null default '{}'::jsonb,
  metadata jsonb not null default '{}'::jsonb,
  items jsonb not null default '[]'::jsonb,
  total numeric(12,2) not null default 0,
  status text not null default 'Pendiente',
  source_domain text default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

alter table public.vizo_space_orders
  add column if not exists delivery_method text default '',
  add column if not exists customer_district text default '',
  add column if not exists address_reference text default '',
  add column if not exists customer_notes text default '',
  add column if not exists delivery_info jsonb not null default '{}'::jsonb,
  add column if not exists metadata jsonb not null default '{}'::jsonb;

create index if not exists idx_vizo_space_products_space_created
  on public.vizo_space_products (space_id, created_at desc);

create index if not exists idx_vizo_space_orders_space_created
  on public.vizo_space_orders (space_id, created_at desc);

-- Habilitar Realtime en vizo_space_orders y vizo_space_products
alter publication supabase_realtime add table public.vizo_space_orders;
alter publication supabase_realtime add table public.vizo_space_products;

-- =============================================================================
-- RPC 1: create_warehouse_space
-- Crea un nuevo almacén en cero (0 productos, 0 pedidos)
-- =============================================================================
create or replace function public.create_warehouse_space(
  p_name text,
  p_location text default 'Principal'
)
returns public.vizo_spaces
language plpgsql
security definer
as $$
declare
  v_join_code text;
  v_public_key text;
  v_space public.vizo_spaces;
begin
  v_join_code := 'ALM-' || upper(substr(md5(random()::text), 1, 4));
  v_public_key := 'vz_pub_' || substr(md5(random()::text || clock_timestamp()::text), 1, 16);

  insert into public.vizo_spaces (name, location, join_code, public_key, owner_id)
  values (trim(p_name), coalesce(nullif(trim(p_location), ''), 'Principal'), v_join_code, v_public_key, auth.uid())
  returning * into v_space;

  if auth.uid() is not null then
    insert into public.vizo_space_members (space_id, user_id, role)
    values (v_space.id, auth.uid(), 'owner')
    on conflict (space_id, user_id) do nothing;
  end if;

  return v_space;
end;
$$;

-- =============================================================================
-- RPC 2: join_warehouse_space
-- Une el usuario actual a un almacén mediante su código ALM-XXXX
-- =============================================================================
create or replace function public.join_warehouse_space(
  p_join_code text
)
returns public.vizo_spaces
language plpgsql
security definer
as $$
declare
  v_space public.vizo_spaces;
begin
  select * into v_space
  from public.vizo_spaces
  where upper(join_code) = upper(trim(p_join_code))
  limit 1;

  if v_space.id is null then
    raise exception 'No se encontró ningún almacén con el código %', p_join_code;
  end if;

  if auth.uid() is not null then
    insert into public.vizo_space_members (space_id, user_id, role)
    values (v_space.id, auth.uid(), 'operator')
    on conflict (space_id, user_id) do nothing;
  end if;

  return v_space;
end;
$$;

-- =============================================================================
-- RPC 3: vizo_public_gateway
-- Gateway universal para tiendas web conectadas con public/vizo.js
-- =============================================================================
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
      coalesce(p_payload->>'customer_name', p_payload#>>'{customer,name}', 'Cliente'),
      coalesce(p_payload->>'customer_phone', p_payload->>'phone', p_payload#>>'{customer,phone}', ''),
      coalesce(p_payload->>'delivery_method', p_payload#>>'{delivery_info,method}', p_payload#>>'{metadata,delivery_method}', ''),
      coalesce(p_payload->>'customer_address', p_payload#>>'{delivery_info,address}', p_payload#>>'{customer,delivery}', ''),
      coalesce(p_payload->>'customer_district', p_payload#>>'{delivery_info,district}', p_payload#>>'{metadata,district}', ''),
      coalesce(p_payload->>'address_reference', p_payload#>>'{delivery_info,reference}', p_payload#>>'{metadata,reference}', ''),
      coalesce(p_payload->>'payment_method', ''),
      coalesce(p_payload->>'transaction_code', ''),
      coalesce(p_payload->>'customer_notes', p_payload->>'notes', p_payload#>>'{metadata,notes}', ''),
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

-- =============================================================================
-- RPC 4: adjust_product_stock
-- Incrementa o decrementa el stock atómicamente retornando solo { id, stock, updated_at }
-- =============================================================================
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

-- =============================================================================
-- RPC 4b: update_product_embeddings_only
-- Actualiza únicamente el array numérico `embedding` sin reenviar Base64 ni retornar `*`
-- =============================================================================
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

-- =============================================================================
-- RPC 5: dispatch_order_and_deduct_stock
-- Actualiza el estado del pedido y ajusta atómicamente el inventario de sus ítems
-- =============================================================================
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

-- =============================================================================
-- 5. Tokens FCM de Dispositivos para Push Notifications en Segundo Plano
-- =============================================================================
create table if not exists public.vizo_device_tokens (
  id uuid primary key default gen_random_uuid(),
  space_id uuid not null references public.vizo_spaces(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  token text not null,
  platform text not null default 'android',
  device_name text default '',
  notifications_enabled boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (space_id, token)
);

alter table public.vizo_device_tokens
  add column if not exists notifications_enabled boolean not null default true;

create index if not exists idx_vizo_device_tokens_space_id
  on public.vizo_device_tokens (space_id);

create index if not exists idx_vizo_device_tokens_token
  on public.vizo_device_tokens (token);

alter table public.vizo_device_tokens enable row level security;

drop policy if exists "vizo_device_tokens_select_own" on public.vizo_device_tokens;
create policy "vizo_device_tokens_select_own"
  on public.vizo_device_tokens
  for select
  to authenticated
  using (user_id = auth.uid());

drop policy if exists "vizo_device_tokens_insert_member" on public.vizo_device_tokens;
create policy "vizo_device_tokens_insert_member"
  on public.vizo_device_tokens
  for insert
  to authenticated
  with check (
    user_id = auth.uid()
    and (
      exists (
        select 1 from public.vizo_spaces s
        where s.id = vizo_device_tokens.space_id
          and s.owner_id = auth.uid()
      )
      or exists (
        select 1 from public.vizo_space_members m
        where m.space_id = vizo_device_tokens.space_id
          and m.user_id = auth.uid()
      )
    )
  );

drop policy if exists "vizo_device_tokens_update_own" on public.vizo_device_tokens;
create policy "vizo_device_tokens_update_own"
  on public.vizo_device_tokens
  for update
  to authenticated
  using (user_id = auth.uid())
  with check (user_id = auth.uid());

drop policy if exists "vizo_device_tokens_delete_own" on public.vizo_device_tokens;
create policy "vizo_device_tokens_delete_own"
  on public.vizo_device_tokens
  for delete
  to authenticated
  using (user_id = auth.uid());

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
    true,
    now()
  )
  on conflict (space_id, token) do update
    set user_id = excluded.user_id,
        platform = excluded.platform,
        device_name = excluded.device_name,
        notifications_enabled = coalesce(vizo_device_tokens.notifications_enabled, true),
        updated_at = now();

  return jsonb_build_object('ok', true, 'space_id', p_space_id);
end;
$$;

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

drop function if exists public.remove_vizo_device_token(text);
create or replace function public.remove_vizo_device_token(
  p_token text
)
returns jsonb
language plpgsql
security definer
as $$
declare
  v_uid uuid := auth.uid();
  v_clean_token text := trim(coalesce(p_token, ''));
begin
  if v_uid is null or v_clean_token = '' then
    return jsonb_build_object('ok', false);
  end if;

  delete from public.vizo_device_tokens
  where user_id = v_uid
    and token = v_clean_token;

  return jsonb_build_object('ok', true);
end;
$$;

grant execute on function public.upsert_vizo_device_token(uuid, text, text, text) to authenticated;
grant execute on function public.set_space_notification_preference(uuid, boolean, text) to authenticated;
grant execute on function public.remove_vizo_device_token(text) to authenticated;

-- =============================================================================
-- 6. Límite máximo de 3 almacenes por usuario (creados o unidos)
-- =============================================================================
create or replace function public.enforce_max_spaces_per_user()
returns trigger
language plpgsql
security definer
as $$
declare
  v_target_uid uuid;
  v_target_space_id uuid;
  v_distinct_spaces integer := 0;
  v_max_spaces constant integer := 3;
begin
  if tg_table_name = 'vizo_spaces' then
    v_target_uid := new.owner_id;
    v_target_space_id := new.id;
  elsif tg_table_name = 'vizo_space_members' then
    v_target_uid := new.user_id;
    v_target_space_id := new.space_id;
  else
    return new;
  end if;

  if v_target_uid is null then
    return new;
  end if;

  select count(*) into v_distinct_spaces
  from (
    select m.space_id as sid
    from public.vizo_space_members m
    where m.user_id = v_target_uid
      and (v_target_space_id is null or m.space_id <> v_target_space_id)
    union
    select s.id as sid
    from public.vizo_spaces s
    where s.owner_id = v_target_uid
      and (v_target_space_id is null or s.id <> v_target_space_id)
  ) existing_spaces;

  if v_distinct_spaces >= v_max_spaces then
    raise exception 'Has alcanzado el límite máximo de % almacenes por usuario.', v_max_spaces
      using errcode = 'P0001';
  end if;

  return new;
end;
$$;

drop trigger if exists trg_vizo_spaces_max_per_user on public.vizo_spaces;
create trigger trg_vizo_spaces_max_per_user
  before insert on public.vizo_spaces
  for each row
  execute function public.enforce_max_spaces_per_user();

drop trigger if exists trg_vizo_space_members_max_per_user on public.vizo_space_members;
create trigger trg_vizo_space_members_max_per_user
  before insert on public.vizo_space_members
  for each row
  execute function public.enforce_max_spaces_per_user();
