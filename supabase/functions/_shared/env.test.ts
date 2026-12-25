import { describe, expect, it } from "vitest";
import { isFakeAllowed, isLocalRuntime, requireHttpsOrLocalUrl } from "./env.ts";

describe("_shared/env", () => {
  it("isLocalRuntime solo acepta URLs http locales o de contenedor local (nunca https ni *.supabase.co)", () => {
    expect(isLocalRuntime("http://127.0.0.1:54321")).toBe(true);
    expect(isLocalRuntime("http://localhost:54321")).toBe(true);
    expect(isLocalRuntime("http://[::1]:54321")).toBe(true);
    expect(isLocalRuntime("http://kong:8000")).toBe(true);
    expect(isLocalRuntime("http://host.docker.internal:54321")).toBe(true);

    expect(isLocalRuntime("https://yiarfffsaciuodbplxus.supabase.co")).toBe(false);
    expect(isLocalRuntime("https://localhost:54321")).toBe(false);
    expect(isLocalRuntime("http://api.example.com")).toBe(false);
    expect(isLocalRuntime("")).toBe(false);
    expect(isLocalRuntime("no-es-url")).toBe(false);
  });

  it("isFakeAllowed exige marca 'true' Y entorno local (bloquea fake en producción)", () => {
    expect(isFakeAllowed("true", "http://127.0.0.1:54321")).toBe(true);
    expect(isFakeAllowed("true", "http://kong:8000")).toBe(true);
    expect(isFakeAllowed("false", "http://127.0.0.1:54321")).toBe(false);
    expect(isFakeAllowed("true", "https://prod.supabase.co")).toBe(false);
    expect(isFakeAllowed("true", "")).toBe(false);
  });

  it("requireHttpsOrLocalUrl valida protocolo y evita fallback a localhost en producción", () => {
    expect(requireHttpsOrLocalUrl("https://tienda.example.com/", "https://prod.supabase.co")).toBe("https://tienda.example.com");
    expect(requireHttpsOrLocalUrl("javascript:alert(1)", "http://127.0.0.1:54321", "http://localhost:5173")).toBe("http://localhost:5173");
    expect(requireHttpsOrLocalUrl(undefined, "http://127.0.0.1:54321", "http://localhost:5173")).toBe("http://localhost:5173");
    expect(requireHttpsOrLocalUrl(undefined, "https://prod.supabase.co", "http://localhost:5173")).toBeNull();
    expect(requireHttpsOrLocalUrl("http://tienda.example.com", "https://prod.supabase.co")).toBeNull();
  });
});
