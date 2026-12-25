import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { env } from "./env";
import type { LatLon } from "../types";

// Lazy init: evita crear el cliente antes de que validateEnv() pueda validar.
let _supabase: SupabaseClient | null = null;
let _publicSupabase: SupabaseClient | null = null;

/** Cliente con persistencia de sesión (usado por la cola autenticada de /aprobaciones). */
export function getSupabase(): SupabaseClient {
  if (!_supabase) {
    _supabase = createClient(env.SUPABASE_URL ?? "", env.SUPABASE_ANON_KEY ?? "");
  }
  return _supabase;
}

/** Cliente sin sesión persistida para rastreo público y Realtime anónimo. */
export function getPublicSupabase(): SupabaseClient {
  if (!_publicSupabase) {
    _publicSupabase = createClient(env.SUPABASE_URL ?? "", env.SUPABASE_ANON_KEY ?? "", {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    });
  }
  return _publicSupabase;
}

export const STARTING_POINT: LatLon = [39.8641, -4.0226]; // Toledo
