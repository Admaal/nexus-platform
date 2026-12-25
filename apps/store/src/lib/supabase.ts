import { createClient } from "@supabase/supabase-js";

export interface StoreEnv {
  readonly VITE_SUPABASE_URL?: string | undefined;
  readonly VITE_SUPABASE_ANON_KEY?: string | undefined;
}

export function validateEnv(env: StoreEnv): { url: string; anonKey: string; origin: string } {
  const url = env.VITE_SUPABASE_URL?.trim() ?? "";
  const anonKey = env.VITE_SUPABASE_ANON_KEY?.trim() ?? "";
  if (!url || !anonKey) {
    throw new Error("Faltan VITE_SUPABASE_URL o VITE_SUPABASE_ANON_KEY.");
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("VITE_SUPABASE_URL no es una URL válida.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("VITE_SUPABASE_URL debe usar protocolo http: o https:.");
  }
  return { url, anonKey, origin: parsed.origin };
}

const rawUrl = import.meta.env.VITE_SUPABASE_URL ?? "";
const rawAnonKey = import.meta.env.VITE_SUPABASE_ANON_KEY ?? "";

if (import.meta.env.MODE !== "test") {
  validateEnv({ VITE_SUPABASE_URL: rawUrl, VITE_SUPABASE_ANON_KEY: rawAnonKey });
}

export const SUPABASE_ORIGIN: string | null = (() => {
  try {
    return new URL(rawUrl).origin;
  } catch {
    return null;
  }
})();

export const supabase = createClient(rawUrl, rawAnonKey);
