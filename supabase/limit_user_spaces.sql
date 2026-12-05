-- =============================================================================
-- VIZO • Límite máximo de 3 almacenes por usuario (creados o unidos)
-- Ejecutar en el SQL Editor de tu proyecto Supabase (100% idempotente).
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

  -- Cuenta almacenes distintos donde el usuario ya participa (como creador o miembro),
  -- excluyendo el mismo space_id actual para no duplicar al crear ni bloquear re-ingresos.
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
