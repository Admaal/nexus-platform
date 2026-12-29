import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { env } from "./env";
import type { LatLon } from "../types";

const REQUEST_TIMEOUT_MS = 10_000;

/** Envuelve fetch con un timeout máximo para que ninguna RPC/auth quede colgada indefinidamente. */
function createTimedFetch(timeoutMs = REQUEST_TIMEOUT_MS): typeof fetch {
  return (input: RequestInfo | URL, init?: RequestInit) => {
    const controller = new AbortController();
    const external = init?.signal;
    const onExternalAbort = () => controller.abort(external?.reason ?? new DOMException("Aborted", "AbortError"));
    if (external) {
      if (external.aborted) onExternalAbort();
      else external.addEventListener("abort", onExternalAbort, { once: true });
    }
    const timer = setTimeout(
      () => controller.abort(new DOMException("The operation timed out.", "TimeoutError")),
      timeoutMs,
    );
    return fetch(input, { ...init, signal: controller.signal }).finally(() => {
      clearTimeout(timer);
      external?.removeEventListener("abort", onExternalAbort);
    });
  };
}

const timedFetch = createTimedFetch();

// Lazy init: evita crear el cliente antes de que validateEnv() pueda validar.
let _supabase: SupabaseClient | null = null;
let _publicSupabase: SupabaseClient | null = null;

/** Cliente con persistencia de sesión (usado por la cola autenticada de /aprobaciones). */
export function getSupabase(): SupabaseClient {
  if (!_supabase) {
    _supabase = createClient(env.SUPABASE_URL ?? "", env.SUPABASE_ANON_KEY ?? "", {
      auth: { detectSessionInUrl: false },
      global: { fetch: timedFetch },
    });
  }
  return _supabase;
}

/** Cliente sin sesión persistida para rastreo público y Realtime anónimo. */
export function getPublicSupabase(): SupabaseClient {
  if (!_publicSupabase) {
    _publicSupabase = createClient(env.SUPABASE_URL ?? "", env.SUPABASE_ANON_KEY ?? "", {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: { fetch: timedFetch },
    });
  }
  return _publicSupabase;
}

export const STARTING_POINT: LatLon = [39.8641, -4.0226]; // Toledo
