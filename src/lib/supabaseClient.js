import { createClient } from '@supabase/supabase-js';

export const VIZO_SUPABASE_URL =
  import.meta.env.VITE_SUPABASE_URL ||
  import.meta.env.VITE_VIZO_SUPABASE_URL ||
  '';

export const VIZO_SUPABASE_ANON_KEY =
  import.meta.env.VITE_SUPABASE_ANON_KEY ||
  import.meta.env.VITE_VIZO_SUPABASE_ANON_KEY ||
  '';

if (import.meta.env.DEV && (!VIZO_SUPABASE_URL || !VIZO_SUPABASE_ANON_KEY)) {
  console.warn(
    '[VIZO] Configura VITE_SUPABASE_URL y VITE_SUPABASE_ANON_KEY en tu archivo .env (ver .env.example).'
  );
}

export const supabase = createClient(
  VIZO_SUPABASE_URL || 'https://placeholder.supabase.co',
  VIZO_SUPABASE_ANON_KEY || 'public-anon-key-placeholder',
  {
    auth: {
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: true,
      storageKey: 'vizo_supabase_auth_v1',
    },
    realtime: {
      params: {
        eventsPerSecond: 10,
      },
    },
  }
);
