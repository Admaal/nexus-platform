// Factorías de cliente Supabase sin sesión persistida en memoria y verificación estricta de JWT Bearer.

import { createClient, type SupabaseClient } from "@supabase/supabase-js";

const STATELESS_AUTH = {
  persistSession: false,
  autoRefreshToken: false,
  detectSessionInUrl: false,
} as const;

export function createAdminClient(
  supabaseUrl: string,
  serviceRoleKey: string,
  fetchImpl: typeof fetch,
): SupabaseClient {
  return createClient(supabaseUrl, serviceRoleKey, {
    auth: STATELESS_AUTH,
    global: { fetch: fetchImpl },
  });
}

export function createUserClient(
  supabaseUrl: string,
  anonKey: string,
  authorization: string,
  fetchImpl: typeof fetch,
): SupabaseClient {
  return createClient(supabaseUrl, anonKey, {
    auth: STATELESS_AUTH,
    global: { headers: { Authorization: authorization }, fetch: fetchImpl },
  });
}

export function extractBearerToken(authorization: string | null): string | null {
  if (!authorization) return null;
  const match = authorization.trim().match(/^Bearer\s+(\S+)$/i);
  return match?.[1] ?? null;
}

export type VerifyUserResult =
  | { readonly ok: true; readonly userId: string; readonly jwt: string }
  | { readonly ok: false; readonly status: 401 }
  | { readonly ok: false; readonly status: 503; readonly error: string };

export async function verifyBearerUser(
  authorization: string | null,
  getUser: (jwt: string) => Promise<{ data: { user: { id: string } | null } | null; error: { message?: string; status?: unknown } | null }>,
): Promise<VerifyUserResult> {
  const jwt = extractBearerToken(authorization);
  if (!jwt) return { ok: false, status: 401 };
  try {
    const { data, error } = await getUser(jwt);
    if (error && !data?.user) {
      const status = Number(error.status);
      if (Number.isFinite(status) && status >= 500) {
        return { ok: false, status: 503, error: String(error.message ?? "auth_unavailable") };
      }
      return { ok: false, status: 401 };
    }
    const userId = data?.user?.id;
    if (!userId) return { ok: false, status: 401 };
    return { ok: true, userId, jwt };
  } catch (err) {
    return { ok: false, status: 503, error: err instanceof Error ? err.message : String(err) };
  }
}
