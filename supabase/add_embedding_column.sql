-- Agrega la columna `embedding` (jsonb) para almacenar hasta 3 huellas visuales por producto
alter table if exists public.vizo_space_products
  add column if not exists embedding jsonb not null default '[]'::jsonb;

alter table if exists public.vizo_products
  add column if not exists embedding jsonb not null default '[]'::jsonb;
