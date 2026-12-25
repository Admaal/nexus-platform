// Guardas de entorno compartidas entre Edge Functions: impiden modos fake o fallbacks localhost en producción.

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]", "host.docker.internal", "kong"]);

/** True solo cuando SUPABASE_URL apunta a un runtime local/Docker HTTP (nunca https:// ni dominios públicos). */
export function isLocalRuntime(supabaseUrl: string | undefined): boolean {
  const trimmed = supabaseUrl?.trim() ?? "";
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:") return false;
    const host = parsed.hostname.toLowerCase();
    return LOCAL_HOSTS.has(host) || !host.includes(".");
  } catch {
    return false;
  }
}

/** Los modos fake (AGENT_FAKE / PAYMENTS_FAKE) solo se permiten si la marca es 'true' en entorno local/CI. */
export function isFakeAllowed(flag: string | undefined, supabaseUrl: string | undefined): boolean {
  return flag?.trim() === "true" && isLocalRuntime(supabaseUrl);
}

/**
 * Valida una URL de configuración (STORE_URL / FLEET_TRACKING_URL):
 * - En producción exige `https:` y nunca cae a `localhost`.
 * - En entorno local permite `http:`/`https:` y el fallback opcional.
 */
export function requireHttpsOrLocalUrl(
  raw: string | undefined,
  supabaseUrl: string | undefined,
  localFallback?: string,
): string | null {
  const local = isLocalRuntime(supabaseUrl);
  const trimmed = raw?.trim().replace(/\/+$/, "") ?? "";
  if (trimmed) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === "https:" || (local && parsed.protocol === "http:")) {
        return trimmed;
      }
    } catch {
      // cae al fallback solo si es entorno local
    }
  }
  if (local && localFallback) {
    return localFallback.trim().replace(/\/+$/, "");
  }
  return null;
}
