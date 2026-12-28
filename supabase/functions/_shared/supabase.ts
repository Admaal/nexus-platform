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

export interface AuthUserRecord {
  readonly id: string;
  readonly deleted_at?: string | null;
  readonly banned_until?: string | null;
}

export interface AuthErrorLike {
  readonly name?: string;
  readonly message?: string;
  readonly status?: unknown;
}

function isUnavailableAuthError(error: AuthErrorLike): boolean {
  if (error.name === "AuthRetryableFetchError" || error.name === "AuthUnknownError") return true;
  if (error.status === undefined || error.status === null || error.status === "") return true;
  const status = Number(error.status);
  return !Number.isFinite(status) || status === 0 || status === 429 || status >= 500;
}

function isUserActive(user: AuthUserRecord, nowMs: number): boolean {
  if (typeof user.deleted_at === "string" && user.deleted_at.trim() !== "") return false;
  if (typeof user.banned_until === "string" && user.banned_until.trim() !== "") {
    const untilMs = Date.parse(user.banned_until);
    if (!Number.isFinite(untilMs) || untilMs > nowMs) return false;
  }
  return true;
}

export async function verifyBearerUser(
  authorization: string | null,
  getUser: (jwt: string) => Promise<{ data: { user: AuthUserRecord | null } | null; error: AuthErrorLike | null }>,
  now: () => number = Date.now,
): Promise<VerifyUserResult> {
  const jwt = extractBearerToken(authorization);
  if (!jwt) return { ok: false, status: 401 };
  try {
    const { data, error } = await getUser(jwt);
    if (error && !data?.user) {
      if (isUnavailableAuthError(error)) {
        return { ok: false, status: 503, error: String(error.message ?? "auth_unavailable") };
      }
      return { ok: false, status: 401 };
    }
    const user = data?.user;
    if (!user?.id || !isUserActive(user, now())) return { ok: false, status: 401 };
    return { ok: true, userId: user.id, jwt };
  } catch (err) {
    return { ok: false, status: 503, error: err instanceof Error ? err.message : String(err) };
  }
}
