-- =============================================================================
-- VIZO • Tokens FCM de Dispositivos para Notificaciones Push en Segundo Plano
-- Ejecutar en el SQL Editor de tu proyecto Supabase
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

-- =============================================================================
-- RPC: upsert_vizo_device_token
-- Registra/actualiza el token FCM del dispositivo para el almacén activo
-- =============================================================================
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

  -- Evita tokens huérfanos si otro usuario usó el mismo dispositivo físico (permite múltiples almacenes para el mismo usuario)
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

-- =============================================================================
-- RPC: remove_vizo_device_token
-- Elimina el token FCM al cerrar sesión para detener notificaciones en el dispositivo
-- =============================================================================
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
grant execute on function public.remove_vizo_device_token(text) to authenticated;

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

grant execute on function public.set_space_notification_preference(uuid, boolean, text) to authenticated;
