// Supabase Edge Function: notify-new-order
// Disparada mediante Database Webhook en INSERT sobre `public.vizo_space_orders`
// Envía notificaciones push FCM HTTP v1 de alta prioridad a los dispositivos del espacio.

import { createClient } from 'https://esm.sh/@supabase/supabase-js@2.48.1';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? '';
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';
const FIREBASE_SERVICE_ACCOUNT_RAW =
  Deno.env.get('FIREBASE_SERVICE_ACCOUNT_JSON') ||
  Deno.env.get('FCM_SERVICE_ACCOUNT_JSON') ||
  '';
const WEBHOOK_SECRET = Deno.env.get('VIZO_WEBHOOK_SECRET') || '';

function base64UrlEncode(input: Uint8Array | string): string {
  const bytes =
    typeof input === 'string' ? new TextEncoder().encode(input) : input;
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function pemToArrayBuffer(pem: string): ArrayBuffer {
  const clean = pem
    .replace(/-----BEGIN PRIVATE KEY-----/g, '')
    .replace(/-----END PRIVATE KEY-----/g, '')
    .replace(/\s+/g, '');
  const binary = atob(clean);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
}

async function getFcmAccessToken(serviceAccount: {
  client_email: string;
  private_key: string;
  token_uri?: string;
}): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = base64UrlEncode(
    JSON.stringify({
      iss: serviceAccount.client_email,
      scope: 'https://www.googleapis.com/auth/firebase.messaging',
      aud: serviceAccount.token_uri || 'https://oauth2.googleapis.com/token',
      iat: now,
      exp: now + 3600,
    })
  );

  const unsignedJwt = `${header}.${claim}`;
  const cryptoKey = await crypto.subtle.importKey(
    'pkcs8',
    pemToArrayBuffer(serviceAccount.private_key),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign']
  );

  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    cryptoKey,
    new TextEncoder().encode(unsignedJwt)
  );
  const assertion = `${unsignedJwt}.${base64UrlEncode(new Uint8Array(signature))}`;

  const tokenRes = await fetch(
    serviceAccount.token_uri || 'https://oauth2.googleapis.com/token',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
        assertion,
      }),
    }
  );

  const tokenJson = await tokenRes.json();
  if (!tokenRes.ok || !tokenJson?.access_token) {
    throw new Error(
      `OAuth2 FCM error (${tokenRes.status}): ${JSON.stringify(tokenJson)}`
    );
  }
  return tokenJson.access_token;
}

function parseOrderItemsCount(rawItems: unknown): number {
  let items = rawItems;
  if (typeof items === 'string') {
    try {
      items = JSON.parse(items);
    } catch {
      items = [];
    }
  }
  if (!Array.isArray(items)) return 0;
  return items.reduce((acc, it) => {
    if (!it || typeof it !== 'object') return acc + 1;
    const obj = it as Record<string, unknown>;
    const qty = Number(obj.qty ?? obj.quantity ?? 1);
    return acc + (Number.isFinite(qty) && qty > 0 ? qty : 1);
  }, 0);
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { status: 200 });
  }

  try {
    if (WEBHOOK_SECRET) {
      const provided = req.headers.get('x-webhook-secret') || '';
      if (provided !== WEBHOOK_SECRET) {
        return new Response(JSON.stringify({ ok: false, error: 'Unauthorized' }), {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        });
      }
    }

    if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
      throw new Error('Faltan SUPABASE_URL o SUPABASE_SERVICE_ROLE_KEY');
    }
    if (!FIREBASE_SERVICE_ACCOUNT_RAW) {
      return new Response(
        JSON.stringify({
          ok: false,
          skipped: true,
          reason: 'FIREBASE_SERVICE_ACCOUNT_JSON no configurado en Secrets',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    const payload = await req.json();
    const record = payload?.record || payload?.order || payload;
    const eventType = String(payload?.type || 'INSERT').toUpperCase();

    if (eventType !== 'INSERT' || !record?.space_id) {
      return new Response(
        JSON.stringify({ ok: true, skipped: true, eventType }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    const adminClient = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
      auth: { persistSession: false },
    });

    const [
      { data: tokenRows, error: tokenErr },
      { data: memberRows },
      { data: spaceRow },
    ] = await Promise.all([
      adminClient
        .from('vizo_device_tokens')
        .select('*')
        .eq('space_id', record.space_id),
      adminClient
        .from('vizo_space_members')
        .select('*')
        .eq('space_id', record.space_id),
      adminClient
        .from('vizo_spaces')
        .select('name')
        .eq('id', record.space_id)
        .maybeSingle(),
    ]);

    if (tokenErr) {
      throw new Error(tokenErr.message);
    }

    const mutedUserIds = new Set(
      (memberRows || [])
        .filter((m) => m && m.notifications_enabled === false && m.user_id)
        .map((m) => String(m.user_id))
    );

    const tokens = Array.from(
      new Set(
        (tokenRows || [])
          .filter((r) => {
            if (!r?.token) return false;
            if (r.notifications_enabled === false) return false;
            if (r.user_id && mutedUserIds.has(String(r.user_id))) return false;
            return true;
          })
          .map((r) => r.token)
      )
    );

    if (tokens.length === 0) {
      return new Response(
        JSON.stringify({ ok: true, sent: 0, reason: 'no_enabled_tokens' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }

    const serviceAccount = JSON.parse(FIREBASE_SERVICE_ACCOUNT_RAW);
    if (!serviceAccount?.project_id || !serviceAccount?.private_key || !serviceAccount?.client_email) {
      throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON inválido');
    }

    const accessToken = await getFcmAccessToken(serviceAccount);
    const totalItems = parseOrderItemsCount(record.items);
    const orderCode = String(record.order_code || 'Nuevo pedido');
    const customer = String(record.customer_name || 'Cliente');
    const spaceName = spaceRow?.name ? ` (${spaceRow.name})` : '';
    const title = `Nuevo pedido en VIZO${spaceName}`;
    const body =
      totalItems > 0
        ? `${orderCode} • ${customer} • ${totalItems} ${
            totalItems === 1 ? 'artículo' : 'artículos'
          }`
        : `${orderCode} • ${customer} • Nuevo pedido recibido`;

    const fcmEndpoint = `https://fcm.googleapis.com/v1/projects/${serviceAccount.project_id}/messages:send`;
    const staleTokens: string[] = [];

    const results = await Promise.allSettled(
      tokens.map(async (deviceToken) => {
        const res = await fetch(fcmEndpoint, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            message: {
              token: deviceToken,
              notification: {
                title,
                body,
              },
              android: {
                priority: 'HIGH',
                ttl: '3600s',
                notification: {
                  channel_id: 'vizo-pedidos',
                  icon: 'ic_stat_vizo',
                  color: '#10B981',
                  sound: 'default',
                  default_vibrate_timings: true,
                },
              },
              data: {
                tab: 'despacho',
                order_id: String(record.id || ''),
                space_id: String(record.space_id || ''),
                order_code: orderCode,
              },
            },
          }),
        });

        const resJson = await res.json().catch(() => ({}));
        if (!res.ok) {
          const errorCode =
            resJson?.error?.details?.[0]?.errorCode ||
            resJson?.error?.status ||
            '';
          if (errorCode === 'UNREGISTERED' || errorCode === 'INVALID_ARGUMENT') {
            staleTokens.push(deviceToken);
          }
          throw new Error(
            `FCM ${res.status} (${errorCode}): ${JSON.stringify(resJson)}`
          );
        }
        return resJson;
      })
    );

    if (staleTokens.length > 0) {
      await adminClient
        .from('vizo_device_tokens')
        .delete()
        .in('token', staleTokens);
    }

    const sentCount = results.filter((r) => r.status === 'fulfilled').length;
    const failedCount = results.length - sentCount;

    return new Response(
      JSON.stringify({
        ok: true,
        sent: sentCount,
        failed: failedCount,
        pruned: staleTokens.length,
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    );
  } catch (err) {
    console.error('[notify-new-order] Error:', err);
    return new Response(
      JSON.stringify({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      }),
      { status: 500, headers: { 'Content-Type': 'application/json' } }
    );
  }
});
